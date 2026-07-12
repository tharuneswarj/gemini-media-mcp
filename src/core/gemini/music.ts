/**
 * gemini-media-mcp — music generation via Lyria 3.
 *
 * DOC-CHECK (2026-07-12, Task 12 Step 1): ai.google.dev/gemini-api/docs/music-generation (the plan's
 * cited /docs/music 404s — the live path is /docs/music-generation) confirms Lyria 3 runs through the
 * INTERACTIONS API exactly as already assumed: `client.interactions.create(model=..., input=prompt,
 * response_format={"type":"audio"})`, output read from `interaction.output_audio.data` (base64) — which
 * is exactly what createInteraction()/normalize() already produce as `media[0]`. Model ids match
 * constants.ts verbatim: `lyria-3-clip-preview` (always a 30s clip) and `lyria-3-pro-preview`
 * (full-length, ~2min). Default output is MP3, 44.1kHz stereo (Pro can request WAV via
 * response_format) — so the audio/mpeg fallback mime below is correct as-is; no PCM wrapping needed
 * (unlike TTS). Music generation is single-turn only (no session/refine support upstream).
 */
import type { Deps, MediaBlob } from "../../types.js";
import { createInteraction, downloadFromUri } from "./interactions.js";

export interface MusicResult {
  success: boolean;
  bytes?: Buffer;
  mimeType?: string;
  text?: string;
  errorMessage?: string;
}

/** Lyria 3 via the interactions wrapper (doc-check in Task 12 Step 1 confirms the surface). */
export async function generateMusic(deps: Deps, prompt: string, modelId: string): Promise<MusicResult> {
  const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
    model: modelId,
    input: prompt,
    responseFormat: { type: "audio" },
  });
  const inline: MediaBlob | undefined = ix.media[0];
  if (inline) {
    return { success: true, bytes: Buffer.from(inline.base64Data, "base64"), mimeType: inline.mimeType || "audio/mpeg", text: ix.text };
  }
  if (ix.fileUris[0]) {
    return { success: true, bytes: await downloadFromUri(deps.config.apiKey, ix.fileUris[0]), mimeType: "audio/mpeg", text: ix.text };
  }
  return { success: false, errorMessage: ix.text ?? `Lyria returned no audio (status: ${ix.status ?? "unknown"}).` };
}
