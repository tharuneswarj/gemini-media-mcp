/**
 * gemini-media-mcp — video tools: generate (Omni/Veo), extend (Veo), edit (Omni conversational).
 *
 * Video is ALWAYS async (SPEC §3.3): tools validate → cost-gate → register job → launch a
 * background runner → return the job id immediately. Runners live here (tool-layer
 * orchestration, same layer that owns the image background continuation in shared.ts).
 * No unit tests for the API glue — smoke ("video-omni" section) + interactive E2E verify it;
 * tests/video-resume.test.ts locks the GenerateVideosOperation prototype contract resume relies on.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
// Value import (not `import type`): resumeVideoJobs constructs real GenerateVideosOperation instances.
import { GenerateVideosOperation } from "@google/genai";
import type { Deps, JobRecord, MediaBlob, Sidecar } from "../types.js";
import { VEO_DURATIONS, VEO_MAX_REFERENCE_IMAGES, VEO_POLL_DEADLINE_MS, VEO_POLL_INTERVAL_MS, VIDEO_ASPECT_RATIOS, VIDEO_MODELS, resolveModel } from "../constants.js";
import type { VideoResolution } from "../constants.js";
import { applyBrand } from "../config.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { classifyGeminiError, isRetryable } from "../core/errors.js";
import { uploadFileAndWait } from "../core/gemini/files.js";
import { downloadFromUri } from "../core/gemini/interactions.js";
import { generateOmniVideo } from "../core/gemini/video-omni.js";
import { getVeoOperation, startVeoGeneration, type VeoParams } from "../core/gemini/video-veo.js";
import { enhancePrompt } from "../core/gemini/prompt-enhancer.js";
import { errorResult, jsonBlock, type ToolResult } from "./shared.js";

const OMNI_ID = VIDEO_MODELS.omni.id;
// Explicit Set<string>: VIDEO_MODELS is `as const`, so a bare `new Set([...ids])` would infer a
// literal-union element type — then `.has(model)` on a plain `string` (resolveModel's return) fails to typecheck.
const VEO_API_MODELS = new Set<string>([VIDEO_MODELS.veo.id, VIDEO_MODELS["veo-fast"].id, VIDEO_MODELS["veo-lite"].id]);

/** Throwing retry helper for non-GenResult async work (start/poll/download).
 *  NOTE: attempts reset per phase — each start/poll/download call gets its own retryMaxAttempts budget.
 *  Exported so other background runners (tools/audio.ts's music job) can reuse the same
 *  classify-and-retry-with-backoff pattern instead of duplicating it. */
export async function retrying<T>(deps: Deps, jobId: string, fn: () => Promise<T>): Promise<T> {
  const delays = [5_000, 15_000, 45_000];
  let lastErr: unknown;
  for (let attempt = 0; attempt < Math.max(1, deps.config.retryMaxAttempts); attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(classifyGeminiError(err).kind) || attempt === deps.config.retryMaxAttempts - 1) throw err;
      await deps.registry.update(jobId, { state: "retrying", attempts: attempt + 2 });
      await new Promise((r) => setTimeout(r, delays[Math.min(attempt, delays.length - 1)]));
    }
  }
  throw lastErr;
}

async function saveVideoOutput(
  deps: Deps, job: JobRecord, bytes: Buffer,
  extra: { remoteVideoUri?: string; interactionId?: string; sessionId?: string }
): Promise<{ filePath: string; sidecar: Sidecar }> {
  const meta = (job.meta ?? {}) as { prefix?: string; outputDir?: string; params?: Record<string, unknown> };
  const saved = await deps.storage.saveMedia({
    bytes, mimeType: "video/mp4", kind: "video",
    prefix: meta.prefix ?? "video", outputDir: meta.outputDir,
  });
  const sidecar: Sidecar = {
    prompt: job.prompt, model: job.model,
    params: { ...(meta.params ?? {}), remote_video: extra.remoteVideoUri, interaction_id: extra.interactionId },
    estimated_cost: job.estimatedCost, created: new Date().toISOString(),
    job_id: job.id, session_id: extra.sessionId,
  };
  await deps.storage.writeSidecar(saved.filePath, sidecar);
  await deps.registry.update(job.id, { state: "complete", outputs: [saved.filePath] });
  console.error(`[background] ${job.id} video saved: ${saved.filename}`);
  // Returned so callers that mint a session AFTER saving (runOmniJob) can rewrite the sidecar with the session id.
  return { filePath: saved.filePath, sidecar };
}

async function failJob(deps: Deps, jobId: string, err: unknown): Promise<void> {
  const classified = classifyGeminiError(err);
  await deps.registry.update(jobId, { state: "failed", error: classified });
  console.error(`[background] ${jobId} failed: ${classified.message}`);
}

/** Background runner: Veo LRO → poll → download → save. Also used by resume (pass a rebuilt {name} operation). */
export function runVeoJob(deps: Deps, job: JobRecord, start: () => Promise<{ name: string; operation: GenerateVideosOperation }>): void {
  void (async () => {
    try {
      await deps.registry.update(job.id, { state: "running" });
      const { name, operation } = await retrying(deps, job.id, start);
      if (name) await deps.registry.update(job.id, { remoteRef: name });
      let op: GenerateVideosOperation = operation;
      // Veo generation: 11s to ~6min (SPEC §2.2). Wording below deliberately avoids
      // "timeout"/"deadline" — those words would make classifyGeminiError mislabel this
      // permanent give-up as a retryable network/overload error.
      const deadline = Date.now() + VEO_POLL_DEADLINE_MS;
      for (;;) {
        if (Date.now() > deadline) {
          throw new Error(`Veo operation ${name} still not done after 15 minutes — giving up on this poller. The operation may still complete upstream within Google's ~48h retention, but this job is closed; re-run the generation if needed.`);
        }
        await new Promise((r) => setTimeout(r, VEO_POLL_INTERVAL_MS));
        const status = await retrying(deps, job.id, () => getVeoOperation(deps.ai, op));
        op = status.operation;
        if (!status.done) continue;
        if (status.error || !status.video) throw new Error(status.error ?? "No video in finished operation.");
        const uri = status.video.uri;
        if (!uri) throw new Error("Finished operation has no downloadable uri.");
        const bytes = await retrying(deps, job.id, () => downloadFromUri(deps.config.apiKey, uri));
        await saveVideoOutput(deps, job, bytes, { remoteVideoUri: uri });
        return;
      }
    } catch (err) {
      await failJob(deps, job.id, err);
    }
  })().catch((e) => console.error(`[background] ${job.id} runner crashed: ${e}`));
}

/** Background runner: Omni interaction → (inline | uri download) → save (+ session for edits). */
export function runOmniJob(
  deps: Deps, job: JobRecord,
  make: () => Promise<{ interactionId: string; media: MediaBlob[]; fileUris: string[]; text?: string }>,
  sessionSeed?: { existingSessionId?: string }
): void {
  void (async () => {
    try {
      await deps.registry.update(job.id, { state: "running" });
      const result = await retrying(deps, job.id, make);
      let bytes: Buffer;
      if (result.media[0]) {
        bytes = Buffer.from(result.media[0].base64Data, "base64");
      } else if (result.fileUris[0]) {
        bytes = await retrying(deps, job.id, () => downloadFromUri(deps.config.apiKey, result.fileUris[0]));
      } else {
        throw new Error(result.text ?? "Omni returned no video (possibly filtered).");
      }
      let sessionId = sessionSeed?.existingSessionId;
      const { filePath: savedPath, sidecar } = await saveVideoOutput(deps, job, bytes, {
        interactionId: result.interactionId, sessionId,
      });
      if (result.interactionId) {
        if (sessionId && deps.sessions.get(sessionId)) {
          await deps.sessions.update(sessionId, { lastInteractionId: result.interactionId, lastOutputPath: savedPath });
        } else {
          sessionId = (await deps.sessions.create({
            model: OMNI_ID, mediaKind: "video",
            lastInteractionId: result.interactionId, lastOutputPath: savedPath,
          })).sessionId;
          // Re-read live meta: `job` was captured at launch and may be stale by now.
          await deps.registry.update(job.id, { meta: { ...deps.registry.get(job.id)?.meta, sessionId } });
          // The sidecar was written before this session existed — rewrite it so the file on disk
          // carries the session id too (gemini_list_media/sidecar readers see it, not just the job).
          await deps.storage.writeSidecar(savedPath, { ...sidecar, session_id: sessionId });
        }
      }
    } catch (err) {
      await failJob(deps, job.id, err);
    }
  })().catch((e) => console.error(`[background] ${job.id} runner crashed: ${e}`));
}

/** Startup resume: re-attach pollers to Veo jobs (operation name survives); Omni jobs cannot resume. */
export function resumeVideoJobs(deps: Deps): void {
  for (const job of deps.registry.incomplete()) {
    if (job.kind === "video-veo" && job.remoteRef) {
      console.error(`[resume] re-attaching Veo poller for ${job.id} (${job.remoteRef})`);
      const remoteRef = job.remoteRef;
      runVeoJob(deps, job, async () => ({
        name: remoteRef,
        // Only the operation `name` survives a restart. getVideosOperation CALLS
        // `operation._fromAPIResponse(...)` on the object it's handed (verified in
        // @google/genai 2.11.0 dist/node/index.mjs), so the rebuilt handle must be a REAL
        // GenerateVideosOperation instance with its prototype intact — a plain `{ name }`
        // literal would TypeError on the first poll. tests/video-resume.test.ts locks this.
        operation: Object.assign(new GenerateVideosOperation(), { name: remoteRef }),
      }));
    } else if (job.kind === "video-veo" || job.kind === "video-omni") {
      void deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted before the video job got a resumable reference.", guidance: "Re-run the generation." },
      }).catch((e) => console.error(`[background] ${job.id} resume-mark-failed update failed: ${e}`));
    }
  }
}

const generatingResponse = (deps: Deps, jobId: string, est: number, extra?: Record<string, unknown>): ToolResult => ({
  content: [jsonBlock({
    status: "generating",
    job_id: jobId,
    estimated_cost: est,
    estimated_cost_display: formatCost(est, deps.config),
    expected_time: "11s to ~6min depending on load",
    tip: "Poll gemini_get_job with this job_id. The mp4 saves to the videos/ folder automatically.",
    ...extra,
  })],
});

export function registerVideoTools(server: McpServer, deps: Deps): void {
  // ── gemini_generate_video ─────────────────────────────────────────────────
  server.registerTool("gemini_generate_video", {
    title: "Generate Video (Omni / Veo)",
    description: `Text-to-video and image-to-video. Returns a job_id immediately; the mp4 saves in the background (11s-6min). Native audio on all models.

MODELS & COST/SEC: omni (default, ~$0.10/s 720p, 3-10s clips, fastest+cheapest) | veo-lite ($0.05/s 720p) | veo-fast ($0.10-0.30/s, up to 4K) | veo ($0.40-0.60/s, highest quality).
VEO-ONLY FEATURES: reference_paths (≤3 asset refs for character/product consistency), negative_prompt, resolution 1080p/4k. Combining first_frame with reference_paths on Veo may fail upstream (the API marks them mutually exclusive).
last_frame (first→last interpolation) routes to the full 'veo' model, but Gemini's API currently returns "use case not supported" on ALL models — interpolation is upstream-unavailable right now. Use first_frame alone for image-to-video, which works everywhere.
DURATION: veo takes an exact duration_seconds of 4|6|8 (1080p/4k require 8, default 8 if unset). omni accepts an optional 3-10s duration_seconds as a best-effort hint (upstream adherence unconfirmed) or auto-chooses within 3-10s if omitted.
Longer sequences: generate clips and chain via gemini_extend_video (Veo) or feed clip N's final frame as clip N+1's first_frame.
Omni generations return a session (visible via gemini_get_job) usable with gemini_edit_video.
9:16 for reels/stories, 16:9 for landscape. Prompt with subject+action, camera movement, lighting, mood, audio cues (or enhance_prompt:true).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(4000),
      model: z.string().optional().describe("omni (default) | veo | veo-fast | veo-lite | raw ID."),
      first_frame: z.string().optional().describe("Image path used as the first frame (image-to-video)."),
      last_frame: z.string().optional().describe("First→last interpolation — routed to the full 'veo' model, but currently unavailable upstream on any model (Gemini returns use-case-unsupported). Use first_frame alone for image-to-video, which works."),
      reference_paths: z.array(z.string()).max(VEO_MAX_REFERENCE_IMAGES).optional().describe("Veo: up to 3 reference images (character/product consistency). Omni: refs addressed as <IMAGE_REF_0>… in the prompt."),
      negative_prompt: z.string().optional().describe("Veo only. For omni, put negatives in the prompt itself."),
      aspect_ratio: z.enum(VIDEO_ASPECT_RATIOS).optional(),
      resolution: z.enum(["720p", "1080p", "4k"]).optional().describe("Veo only (omni is 720p). 1080p/4k need duration_seconds 8; veo-lite has no 4k."),
      duration_seconds: z.number().int().min(3).max(10).optional().describe("Veo: exact 4|6|8 (1080p/4k require 8). Omni: optional 3-10s hint — model may still choose within that range; upstream adherence unconfirmed."),
      enhance_prompt: z.boolean().optional(),
      brand: z.string().optional().describe("Brand kit — merges style prefix + defaults."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const kit = params.brand ? deps.brands[params.brand] : undefined;
    if (params.brand && !kit) return errorResult(`Unknown brand kit '${params.brand}'.`);
    const merged = applyBrand({ prompt: params.prompt, model: params.model, aspect_ratio: params.aspect_ratio }, kit);
    const model = resolveModel(merged.model, "video");
    const isVeo = VEO_API_MODELS.has(model);
    const isOmni = model === OMNI_ID;
    if (!isVeo && !isOmni) return errorResult(`'${model}' is not a known video model.`, "Use omni, veo, veo-fast, veo-lite, or a valid raw video model ID.");

    // Brand kits may carry IMAGE aspect ratios (e.g. 4:5) as their default; video supports only
    // 16:9/9:16. An explicit param is already enum-validated, so only a kit default can be invalid
    // here — drop it with a warning rather than failing the whole call over a kit field.
    let aspectRatio = merged.aspect_ratio;
    if (aspectRatio && !(VIDEO_ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
      console.error(`[video] brand '${params.brand}': default_aspect_ratio '${aspectRatio}' is not a video aspect ratio (${VIDEO_ASPECT_RATIOS.join(", ")}) — ignoring it for this call`);
      aspectRatio = undefined;
    }

    // Feature validation
    if (!isVeo && (params.last_frame || params.negative_prompt || (params.resolution && params.resolution !== "720p"))) {
      return errorResult("last_frame / negative_prompt / 1080p/4k are Veo-only features.", "Set model to 'veo', 'veo-fast', or 'veo-lite' — or drop those params for omni.");
    }
    if (params.last_frame && !params.first_frame) {
      return errorResult("last_frame requires first_frame — Veo interpolates from the first frame to the last.", "Provide first_frame as well, or drop last_frame.");
    }
    if (params.last_frame && model !== VIDEO_MODELS.veo.id) {
      return errorResult("first→last frame interpolation is only supported on model 'veo' (not veo-fast/veo-lite).", "Set model: 'veo', or drop last_frame for an image-to-video clip.");
    }
    if (isOmni && params.first_frame && params.reference_paths?.length) {
      return errorResult("Omni takes first_frame OR reference_paths, not both.", "Use first_frame for image-to-video, or reference_paths for reference-to-video (address them as <IMAGE_REF_0>… in the prompt) — or switch to a veo model.");
    }
    if (model === VIDEO_MODELS["veo-lite"].id && params.resolution === "4k") {
      return errorResult("veo-lite has no 4k.", "Use veo or veo-fast for 4k.");
    }
    if (isVeo && params.duration_seconds !== undefined && !(VEO_DURATIONS as readonly number[]).includes(params.duration_seconds)) {
      return errorResult(`Veo duration_seconds must be one of ${VEO_DURATIONS.join(", ")}.`, "Use 4, 6, or 8 — or drop duration_seconds to default to 8.");
    }
    const veoDuration = params.duration_seconds ?? 8;
    if (isVeo && (params.resolution === "1080p" || params.resolution === "4k") && veoDuration !== 8) {
      return errorResult("1080p/4k require duration_seconds: 8.");
    }

    const est = estimateCost({
      kind: "video", model,
      resolution: (params.resolution ?? "720p") as VideoResolution,
      // Veo: the resolved concrete duration. Omni: the requested hint if any, else undefined
      // (estimateCost assumes OMNI_ASSUMED_SECONDS worst-case when duration is unknown).
      durationSeconds: isVeo ? veoDuration : params.duration_seconds,
    });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let prompt = merged.prompt;
    if (params.enhance_prompt) prompt = (await enhancePrompt(deps, prompt, "video")).prompt;

    // Load local image inputs
    const readBlob = async (p: string | undefined): Promise<MediaBlob | undefined | string> => {
      if (!p) return undefined;
      const img = await deps.storage.readFileAsBase64(p);
      return img ? { base64Data: img.base64Data, mimeType: img.mimeType } : `Could not read image: '${p}'`;
    };
    const first = await readBlob(params.first_frame);
    if (typeof first === "string") return errorResult(first);
    const last = await readBlob(params.last_frame);
    if (typeof last === "string") return errorResult(last);
    const refs: MediaBlob[] = [];
    for (const p of params.reference_paths ?? []) {
      const b = await readBlob(p);
      if (typeof b === "string") return errorResult(b);
      if (b) refs.push(b);
    }

    const jobParams = {
      aspect_ratio: aspectRatio, resolution: params.resolution,
      duration_seconds: isVeo ? veoDuration : params.duration_seconds,
      first_frame: params.first_frame, last_frame: params.last_frame, reference_paths: params.reference_paths, brand: params.brand,
    };
    const job = await deps.registry.create({
      kind: isVeo ? "video-veo" : "video-omni", model, prompt, estimatedCost: est,
      meta: { prefix: params.prefix ?? "video", outputDir: params.output_dir, params: jobParams },
    });

    if (isVeo) {
      const veoParams: VeoParams = {
        model, prompt, firstFrame: first, lastFrame: last,
        referenceImages: refs.length ? refs : undefined,
        negativePrompt: params.negative_prompt, aspectRatio,
        resolution: params.resolution, durationSeconds: veoDuration,
      };
      runVeoJob(deps, job, () => startVeoGeneration(deps.ai, veoParams));
    } else {
      const task = first ? "image_to_video" : refs.length ? "reference_to_video" : "text_to_video";
      runOmniJob(deps, job, () => generateOmniVideo(deps, {
        prompt, task, images: first ? [first] : refs, aspectRatio,
        durationSeconds: params.duration_seconds,
      }));
    }
    return generatingResponse(deps, job.id, est, { model });
  });

  // ── gemini_extend_video ───────────────────────────────────────────────────
  server.registerTool("gemini_extend_video", {
    title: "Extend Video (Veo)",
    description: `Extend a Veo-GENERATED video by 7 seconds per call (up to 20 extensions, ~148s total, 720p only). The input must be a video this server generated with a veo model within the last 2 days (Google retains the remote copy 48h) — provenance is read from the video's sidecar. Source must be 16:9 (extension is 16:9-only). Cost: 7s at the model's per-second rate (veo: $2.80 → needs confirm_cost).`,
    inputSchema: z.object({
      video_path: z.string().describe("Path to a Veo-generated mp4 from this server (sidecar required)."),
      prompt: z.string().min(1).max(2000).describe("What happens in the next 7 seconds."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const sidecar = await deps.storage.readSidecar(params.video_path);
    if (!sidecar) return errorResult("No sidecar found next to that video.", "Only videos generated by this server can be extended (the sidecar carries the remote reference).");
    const srcParams = sidecar.params as { remote_video?: string; resolution?: string; aspect_ratio?: string };
    const remoteUri = srcParams.remote_video;
    const model = sidecar.model;
    if (!remoteUri || !VEO_API_MODELS.has(model) || model === VIDEO_MODELS["veo-lite"].id) {
      return errorResult("This video can't be extended.", "Extension needs a veo/veo-fast-generated video with a remote reference (veo-lite and omni don't support extension). Note: remote copies expire after ~2 days.");
    }
    // Google retains the remote copy ~48h; past that the extend call would just fail upstream.
    if (Date.now() - Date.parse(sidecar.created) > 48 * 3_600_000) {
      return errorResult("The remote copy of this video has likely expired (generated over ~2 days ago; Google retains it 48h).", "Re-generate the base video with a veo model, then extend it within 2 days.");
    }
    if (srcParams.resolution === "1080p" || srcParams.resolution === "4k") {
      return errorResult(`Extension is 720p-only; this video was generated at ${srcParams.resolution}.`, "Generate the base video at 720p (the default) to use extension.");
    }
    if (srcParams.aspect_ratio && srcParams.aspect_ratio !== "16:9") {
      return errorResult(`Veo extension only accepts a 16:9 source; this clip is ${srcParams.aspect_ratio}.`, "Generate the base video at 16:9 (aspect_ratio: \"16:9\") to extend it.");
    }
    const est = estimateCost({ kind: "video", model, resolution: "720p", durationSeconds: 7 });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const job = await deps.registry.create({
      kind: "video-veo", model, prompt: params.prompt, estimatedCost: est,
      meta: { prefix: params.prefix ?? "extended", outputDir: params.output_dir, params: { extends: params.video_path } },
    });
    runVeoJob(deps, job, () => startVeoGeneration(deps.ai, { model, prompt: params.prompt, extendVideoUri: remoteUri, resolution: "720p" }));
    return generatingResponse(deps, job.id, est);
  });

  // ── gemini_edit_video ─────────────────────────────────────────────────────
  server.registerTool("gemini_edit_video", {
    title: "Edit Video conversationally (Omni)",
    description: `Edit a video with a text instruction via Gemini Omni — change elements, restyle, adjust audio — preserving unedited content.
Start: video_path (a local mp4 ≤10s; >3s works best) + instruction → returns session_id.
Continue: session_id + next instruction (no re-upload). Sessions live ~48h server-side — an older session_id returns "expired"; start fresh with video_path. ~$1.00/edit (10s at $0.10/s). Input uploads via the Files API (up to 120s to process); source videos ≤3s are rejected upstream. Uploading large videos can take a while — keep inputs ≤10s / small files.`,
    inputSchema: z.object({
      instruction: z.string().min(1).max(2000),
      video_path: z.string().optional().describe("Start a session: local mp4 to edit (4-10s)."),
      session_id: z.string().optional().describe("Continue an existing video-edit session."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    if (!params.video_path && !params.session_id) return errorResult("Provide video_path (start) or session_id (continue).");
    const est = estimateCost({ kind: "video", model: OMNI_ID, resolution: "720p" });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let previousInteractionId: string | undefined;
    let inputVideoUri: string | undefined;
    if (params.session_id) {
      // A second edit while one is in flight would chain off a stale interaction id and
      // fork the session — the runner updates lastInteractionId only when the edit lands.
      const busy = deps.registry.incomplete().some((j) =>
        j.kind === "video-omni" && (j.meta?.params as { session?: string } | undefined)?.session === params.session_id
      );
      if (busy) return errorResult("A previous edit on this session is still running.", "Poll gemini_get_job for the running job, then retry this edit.");
      const session = deps.sessions.get(params.session_id);
      if (!session) return errorResult(`Unknown session '${params.session_id}'.`, "Use the session_id returned by a previous edit, or pass video_path to start fresh.");
      previousInteractionId = session.lastInteractionId;
    } else {
      try {
        // Default 120_000ms timeout — large local videos can legitimately take a while to
        // reach ACTIVE; the tool description above sets that expectation.
        // TODO: move this upload inside the background job in a later pass — it currently
        // blocks the interactive response for the whole upload+processing wait.
        inputVideoUri = (await uploadFileAndWait(deps.ai, params.video_path as string, "video/mp4")).uri;
      } catch (err) {
        return errorResult(`Video upload failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const job = await deps.registry.create({
      kind: "video-omni", model: OMNI_ID, prompt: params.instruction, estimatedCost: est,
      meta: { prefix: params.prefix ?? "video-edit", outputDir: params.output_dir, params: { source: params.video_path, session: params.session_id } },
    });
    runOmniJob(deps, job, () => generateOmniVideo(deps, {
      prompt: params.instruction, task: "edit", inputVideoUri, previousInteractionId,
    }), { existingSessionId: params.session_id });
    return generatingResponse(deps, job.id, est, { note: "The response of gemini_get_job will include the session_id for follow-up edits." });
  });
}
