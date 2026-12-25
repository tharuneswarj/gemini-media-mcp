/**
 * media-mcp — audio tools: music generation (Lyria 3, background job) + speech (TTS, synchronous).
 * See src/core/gemini/music.ts and src/core/gemini/tts.ts for the DOC-CHECK notes behind each surface.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps } from "../types.js";
import { TTS_MODEL_ID, resolveModel } from "../constants.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { classifyGeminiError } from "../core/errors.js";
import { generateMusic } from "../core/gemini/music.js";
import { generateSpeech } from "../core/gemini/tts.js";
import { errorResult, jsonBlock } from "./shared.js";
import { retrying } from "./video.js";
import { CARD_META } from "./card.js";

export function registerAudioTools(server: McpServer, deps: Deps): void {
  // ── media_generate_music ────────────────────────────────────────────────
  server.registerTool("media_generate_music", {
    _meta: CARD_META,
    title: "Generate Music (Lyria)",
    description: `Generate music from a text prompt. 'lyria-clip' (default): always a 30s clip, $0.04 — reel/short background music. 'lyria-4': full-length songs, $0.10. 'lyria-pro': previous generation full-length songs, $0.08. 44.1kHz stereo output.
Prompt with genre, mood, tempo, instrumentation — e.g. "warm lo-fi hip hop, 80 BPM, vinyl crackle, mellow Rhodes chords, soft rain ambience". Single-turn only (no iterative refinement). Runs as a background job; poll media_get_job.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(2000),
      model: z.string().optional().describe("lyria-clip (default) | lyria-4 | lyria-pro"),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional().describe("Set true to approve calls whose estimate exceeds the confirmation threshold."),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const model = resolveModel(params.model, "music");
    const est = estimateCost({ kind: "music", model });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const job = await deps.registry.create({
      kind: "music", model, prompt: params.prompt, estimatedCost: est,
      meta: { prefix: params.prefix ?? "music", outputDir: params.output_dir },
    });
    void (async () => {
      try {
        await deps.registry.update(job.id, { state: "running" });
        // Single-turn Lyria call, no built-in retry of its own — wrap it in the same
        // classify-and-retry-with-backoff pattern the video runners use (tools/video.ts's
        // `retrying`) so a transient overload/quota/network failure gets retried instead of
        // failing the job outright. generateMusic reports failure via its return value
        // (not a throw) on "no audio returned", so re-throw here to give `retrying` an error
        // it can classify.
        const r = await retrying(deps, job.id, async () => {
          const res = await generateMusic(deps, params.prompt, model);
          if (!res.success || !res.bytes) throw new Error(res.errorMessage ?? "No audio returned.");
          return { bytes: res.bytes, mimeType: res.mimeType, text: res.text };
        });
        const saved = await deps.storage.saveMedia({ bytes: r.bytes, mimeType: r.mimeType ?? "audio/mpeg", kind: "audio", prefix: params.prefix ?? "music", outputDir: params.output_dir });
        await deps.storage.writeSidecar(saved.filePath, { prompt: params.prompt, model, params: {}, estimated_cost: est, created: new Date().toISOString(), job_id: job.id });
        await deps.registry.update(job.id, { state: "complete", outputs: [saved.filePath] });
        console.error(`[background] ${job.id} music saved: ${saved.filename}`);
      } catch (err) {
        const classified = classifyGeminiError(err);
        await deps.registry.update(job.id, { state: "failed", error: classified });
        console.error(`[background] ${job.id} failed: ${classified.message}`);
      }
    })().catch((e) => console.error(`[background] ${job.id} runner crashed: ${e}`));
    return { content: [jsonBlock({ status: "generating", job_id: job.id, estimated_cost: est, estimated_cost_display: formatCost(est, deps.config), tip: "Poll media_get_job." })] };
  });

  // ── media_generate_speech ───────────────────────────────────────────────
  server.registerTool("media_generate_speech", {
    _meta: CARD_META,
    title: "Generate Speech (TTS)",
    description: `Text-to-speech voiceover via ${TTS_MODEL_ID}. Saves a .wav. The text is read verbatim, so put delivery in style (e.g. "warm, conversational"), not in the text. Momentary sounds go inline in angle brackets: <laugh>, <sigh>, <short pause>. Voices: Zephyr, Puck, Charon, Kore (default, firm), Fenrir (excitable), Leda (youthful), Orus, Aoede (breezy), Callirrhoe, Autonoe, Enceladus, Iapetus, Umbriel, Algieba, Despina, Erinome, Algenib, Rasalgethi, Laomedeia, Achernar, Alnilam, Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix, Sadachbia, Sadaltager, Sulafat. Cost ≈ $0.02-0.05 per few hundred words (estimate returned). Synchronous — returns the saved file directly.`,
    inputSchema: z.object({
      text: z.string().min(1).max(2000).describe("What to say, verbatim. Longer texts: split into multiple calls — cap revisited once live latency is measured."),
      style: z.string().max(500).optional().describe("How to say it, e.g. 'warm, conversational' or 'whispering'."),
      voice: z.string().optional().describe("Prebuilt voice name (default Kore)."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional().describe("Set true to approve calls whose estimate exceeds the confirmation threshold."),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const voice = params.voice ?? "Kore";
    const est = estimateCost({ kind: "tts", textChars: params.text.length });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const job = await deps.registry.create({ kind: "speech", model: TTS_MODEL_ID, prompt: params.text, estimatedCost: est, meta: { params: { voice, style: params.style } } });
    const r = await generateSpeech(deps, params.text, voice, params.style);
    if (!r.success || !r.bytes) {
      await deps.registry.update(job.id, { state: "failed", error: r.error });
      return errorResult(r.error?.message ?? "TTS failed.", r.error?.guidance);
    }
    const saved = await deps.storage.saveMedia({ bytes: r.bytes, mimeType: r.mimeType ?? "audio/wav", kind: "audio", prefix: params.prefix ?? "speech", outputDir: params.output_dir });
    await deps.storage.writeSidecar(saved.filePath, { prompt: params.text.slice(0, 500), model: TTS_MODEL_ID, params: { voice, style: params.style }, estimated_cost: est, created: new Date().toISOString(), job_id: job.id });
    await deps.registry.update(job.id, { state: "complete", outputs: [saved.filePath] });
    return { content: [jsonBlock({ status: "complete", job_id: job.id, files: [{ filename: saved.filename, filePath: saved.filePath, url: saved.url }], voice, estimated_cost: est, estimated_cost_display: formatCost(est, deps.config) })] };
  });
}
