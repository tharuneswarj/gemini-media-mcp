/**
 * gemini-media-mcp — video tools: generate and conversational edit, both on Gemini Omni.
 *
 * Video is ALWAYS async (SPEC §3.3): tools validate → cost-gate → register job → launch a
 * background runner → return the job id immediately. Runners live here (tool-layer
 * orchestration, same layer that owns the image background continuation in shared.ts).
 * No unit tests for the API glue: the smoke script's "video-omni" section verifies it live.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord, MediaBlob, Sidecar } from "../types.js";
import { OMNI_DEFAULT_SECONDS, VIDEO_ASPECT_RATIOS, VIDEO_MAX_REFERENCE_IMAGES, VIDEO_MODELS, resolveModel } from "../constants.js";
import type { VideoResolution } from "../constants.js";
import { applyBrand } from "../config.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { classifyGeminiError, isRetryable } from "../core/errors.js";
import { uploadFileAndWait } from "../core/gemini/files.js";
import { downloadFromUri } from "../core/gemini/interactions.js";
import { generateOmniVideo } from "../core/gemini/video-omni.js";
import { enhancePrompt } from "../core/gemini/prompt-enhancer.js";
import { errorResult, jsonBlock, type ToolResult } from "./shared.js";

const OMNI_ID = VIDEO_MODELS.omni.id;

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

/** Omni jobs have no remote reference to resume from, so a restart fails them honestly.
 *  "video-veo" jobs can only come from a v2.0 ledger; Google shut Veo down on 2026-10-22. */
export function failOrphanedVideoJobs(deps: Deps): void {
  for (const job of deps.registry.incomplete()) {
    if (job.kind !== "video-veo" && job.kind !== "video-omni") continue;
    const message = job.kind === "video-veo"
      ? "Google shut down the Veo models on 2026-10-22, so this job can no longer finish."
      : "Server restarted while this video was generating.";
    void deps.registry.update(job.id, {
      state: "failed",
      error: { kind: "unknown", message, guidance: "Re-run the generation with model 'omni'." },
    }).catch((e) => console.error(`[background] ${job.id} mark-failed update failed: ${e}`));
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
    title: "Generate Video (Omni)",
    description: `Text-to-video and image-to-video with Gemini Omni 1.2, native audio included. Returns a job_id immediately; the mp4 saves in the background.

COST/SEC: 360p $0.023 | 720p $0.07 (default) | 1080p $0.104 | 4k $0.209. 1080p and 4k are upscaled. Default length ${OMNI_DEFAULT_SECONDS}s.
Use first_frame for image-to-video OR reference_paths for character/product consistency, not both.
Longer sequences: feed clip N's final frame as clip N+1's first_frame.
Generations return a session (visible via gemini_get_job) usable with gemini_edit_video.
9:16 for reels/stories, 16:9 for landscape. Prompt with subject+action, camera movement, lighting, mood, audio cues (or enhance_prompt:true). Put anything to avoid in the prompt itself.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(4000),
      model: z.string().optional().describe("omni (default and only video model; Google shut down Veo in October 2026)."),
      first_frame: z.string().optional().describe("Image path used as the first frame (image-to-video)."),
      reference_paths: z.array(z.string()).max(VIDEO_MAX_REFERENCE_IMAGES).optional().describe("Up to 3 reference images, addressed as <IMAGE_REF_0>… in the prompt."),
      aspect_ratio: z.enum(VIDEO_ASPECT_RATIOS).optional(),
      resolution: z.enum(["360p", "720p", "1080p", "4k"]).optional().describe("Default 720p."),
      duration_seconds: z.number().int().min(3).max(15).optional().describe(`3-15s, default ${OMNI_DEFAULT_SECONDS}.`),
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
    // A kit's default_model is an image model, so only the explicit param picks the video model.
    const merged = applyBrand({ prompt: params.prompt, aspect_ratio: params.aspect_ratio }, kit);
    const model = resolveModel(params.model, "video");
    if (model !== OMNI_ID) {
      return errorResult(`'${params.model}' is not an available video model.`, "Use 'omni', or leave model out. Google shut down the Veo models on 2026-10-22.");
    }

    // Brand kits may carry IMAGE aspect ratios (e.g. 4:5) as their default; video supports only
    // 16:9/9:16. An explicit param is already enum-validated, so only a kit default can be invalid
    // here — drop it with a warning rather than failing the whole call over a kit field.
    let aspectRatio = merged.aspect_ratio;
    if (aspectRatio && !(VIDEO_ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
      console.error(`[video] brand '${params.brand}': default_aspect_ratio '${aspectRatio}' is not a video aspect ratio (${VIDEO_ASPECT_RATIOS.join(", ")}) — ignoring it for this call`);
      aspectRatio = undefined;
    }
    if (params.first_frame && params.reference_paths?.length) {
      return errorResult("Omni takes first_frame OR reference_paths, not both.", "Use first_frame for image-to-video, or reference_paths for reference-to-video (address them as <IMAGE_REF_0>… in the prompt).");
    }

    const resolution = params.resolution ?? "720p";
    const durationSeconds = params.duration_seconds ?? OMNI_DEFAULT_SECONDS;
    const est = estimateCost({ kind: "video", model, resolution, durationSeconds });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    // Load local image inputs
    const images: MediaBlob[] = [];
    for (const p of params.first_frame ? [params.first_frame] : params.reference_paths ?? []) {
      const img = await deps.storage.readFileAsBase64(p);
      if (!img) return errorResult(`Could not read image: '${p}'`);
      images.push({ base64Data: img.base64Data, mimeType: img.mimeType });
    }

    let prompt = merged.prompt;
    if (params.enhance_prompt) prompt = (await enhancePrompt(deps, prompt, "video")).prompt;

    const job = await deps.registry.create({
      kind: "video-omni", model, prompt, estimatedCost: est,
      meta: {
        prefix: params.prefix ?? "video", outputDir: params.output_dir,
        params: {
          aspect_ratio: aspectRatio, resolution, duration_seconds: durationSeconds,
          first_frame: params.first_frame, reference_paths: params.reference_paths, brand: params.brand,
        },
      },
    });
    const task = params.first_frame ? "image_to_video" : images.length ? "reference_to_video" : "text_to_video";
    runOmniJob(deps, job, () => generateOmniVideo(deps, { prompt, task, images, aspectRatio, resolution, durationSeconds }));
    return generatingResponse(deps, job.id, est, { model });
  });

  // ── gemini_edit_video ─────────────────────────────────────────────────────
  server.registerTool("gemini_edit_video", {
    title: "Edit Video conversationally (Omni)",
    description: `Edit a video with a text instruction via Gemini Omni — change elements, restyle, adjust audio — preserving unedited content.
Start: video_path (a local mp4 ≤10s; >3s works best) + instruction → returns session_id.
Continue: session_id + next instruction (no re-upload). Sessions live ~48h server-side — an older session_id returns "expired"; start fresh with video_path. ~$0.70/edit (10s at $0.07/s). Input uploads via the Files API (up to 120s to process); source videos ≤3s are rejected upstream. Uploading large videos can take a while — keep inputs ≤10s / small files.`,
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
