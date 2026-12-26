/**
 * media-mcp — audio tools: music generation (Lyria 3, background job) + speech (TTS, synchronous).
 * See src/core/gemini/music.ts and src/core/gemini/tts.ts for the DOC-CHECK notes behind each surface.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps } from "../types.js";
import { TTS_MODEL_ID, resolveModel } from "../constants.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { JobError } from "../core/errors.js";
import { generateMusic } from "../core/gemini/music.js";
import { generateSpeech } from "../core/gemini/tts.js";
import { answerWithJob, errorResult, jsonBlock, startJob } from "./shared.js";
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
    await startJob(deps, job, async () => {
      // generateMusic reports "no audio returned" in its result, so throw to let `retrying` classify it.
      const r = await retrying(deps, job.id, async () => {
        const res = await generateMusic(deps, params.prompt, model);
        if (!res.success || !res.bytes) throw new Error(res.errorMessage ?? "No audio returned.");
        return { bytes: res.bytes, mimeType: res.mimeType };
      });
      const saved = await deps.storage.saveMedia({ bytes: r.bytes, mimeType: r.mimeType ?? "audio/mpeg", kind: "audio", prefix: params.prefix ?? "music", outputDir: params.output_dir });
      await deps.storage.writeSidecar(saved.filePath, { prompt: params.prompt, model, params: {}, estimated_cost: est, created: new Date().toISOString(), job_id: job.id });
      return { outputs: [saved.filePath] };
    });
    return { content: [jsonBlock({ status: "generating", job_id: job.id, estimated_cost: est, estimated_cost_display: formatCost(est, deps.config), tip: "Poll media_get_job." })] };
  });

  // ── media_generate_speech ───────────────────────────────────────────────
  server.registerTool("media_generate_speech", {
    _meta: CARD_META,
    title: "Generate Speech (TTS)",
    description: `Text-to-speech voiceover via ${TTS_MODEL_ID}. Saves a .wav. The text is read verbatim, so put delivery in style (e.g. "warm, conversational"), not in the text. Momentary sounds go inline in angle brackets: <laugh>, <sigh>, <short pause>. Voices: Zephyr, Puck, Charon, Kore (default, firm), Fenrir (excitable), Leda (youthful), Orus, Aoede (breezy), Callirrhoe, Autonoe, Enceladus, Iapetus, Umbriel, Algieba, Despina, Erinome, Algenib, Rasalgethi, Laomedeia, Achernar, Alnilam, Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix, Sadachbia, Sadaltager, Sulafat. Cost ≈ $0.02-0.05 per few hundred words (estimate returned). Returns the saved file directly, or a job_id if it takes over ~50s.`,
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
    await startJob(deps, job, async () => {
      const r = await generateSpeech(deps, params.text, voice, params.style);
      if (!r.success || !r.bytes) throw r.error ? new JobError(r.error) : new Error("TTS failed.");
      const saved = await deps.storage.saveMedia({ bytes: r.bytes, mimeType: r.mimeType ?? "audio/wav", kind: "audio", prefix: params.prefix ?? "speech", outputDir: params.output_dir });
      await deps.storage.writeSidecar(saved.filePath, { prompt: params.text.slice(0, 500), model: TTS_MODEL_ID, params: { voice, style: params.style }, estimated_cost: est, created: new Date().toISOString(), job_id: job.id });
      return { outputs: [saved.filePath] };
    });
    return answerWithJob(deps, job.id, { extra: { voice } });
  });
}
