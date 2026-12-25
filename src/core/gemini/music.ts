/**
 * media-mcp — music generation via Lyria 3.
 *
 * DOC-CHECK (2026-07-12, Task 12 Step 1): ai.google.dev/gemini-api/docs/music-generation (the plan's
 * cited /docs/music 404s — the live path is /docs/music-generation) confirms Lyria 3 runs through the
 * INTERACTIONS API exactly as already assumed: `client.interactions.create(model=..., input=prompt,
 * response_format={"type":"audio"})`, output read from `interaction.output_audio.data` (base64) — which
 * is exactly what createInteraction()/normalize() already produce as `media[0]`. Model ids match
 * constants.ts verbatim: `lyria-3-clip-preview` (always a 30s clip) and `lyria-3-pro-preview`
 * (full-length, ~2min). Default output is MP3, 44.1kHz stereo (Pro can request WAV via
 * response_format) — the bytes are a complete container either way, so no PCM wrapping is needed
 * (unlike TTS); mime is decided by sniffing the RIFF magic, not by trusting the response's
 * mime_type. Music generation is single-turn only (no session/refine support upstream).
 */
import { INTERRUPTED } from "../errors.js";
import type { Deps, MediaBlob } from "../../types.js";
import { createInteraction, downloadFromUri } from "./interactions.js";

export interface MusicResult {
  success: boolean;
  bytes?: Buffer;
  mimeType?: string;
  text?: string;
  errorMessage?: string;
}

/** Bytes decide, not mime: normalize() defaults output_audio's mime to "audio/wav" when the
 *  API omits mime_type, but Lyria's default output is MP3 — sniff the RIFF magic instead. */
function musicMime(bytes: Buffer): string {
  const isWav = bytes.length >= 4 && bytes.toString("ascii", 0, 4) === "RIFF";
  return isWav ? "audio/wav" : "audio/mpeg";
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
    const bytes = Buffer.from(inline.base64Data, "base64");
    return { success: true, bytes, mimeType: musicMime(bytes), text: ix.text };
  }
  if (ix.fileUris[0]) {
    // Retried on its own: failing here would make the caller generate, and pay for, a second song.
    const uri = ix.fileUris[0];
    const download = () => downloadFromUri(deps.config.apiKey, uri);
    const bytes = await download().catch(download).catch((err: unknown) => {
      throw new Error(`${INTERRUPTED}: the song was made but could not be downloaded from ${uri}`, { cause: err });
    });
    return { success: true, bytes, mimeType: musicMime(bytes), text: ix.text };
  }
  return { success: false, errorMessage: ix.text ?? `Lyria returned no audio (status: ${ix.status ?? "unknown"}).` };
}
