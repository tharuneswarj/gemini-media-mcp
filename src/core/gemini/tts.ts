/**
 * gemini-media-mcp — text-to-speech via Gemini TTS.
 *
 * DOC-CHECK (2026-07-12, Task 12 Step 1): ai.google.dev/gemini-api/docs/speech-generation documents
 * `gemini-3.1-flash-tts-preview` through the INTERACTIONS API (`client.interactions.create`), not the
 * classic `generateContent` + `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName` shape the plan
 * drafted. The confirmed request shape is:
 *   client.interactions.create(model, input=text, response_format={"type":"audio"},
 *     generation_config={"speech_config": [{"voice": "Kore"}]})
 * (multi-speaker adds {"speaker": name, "voice": name} pairs — not used here, single voiceover only).
 * This is corroborated by the installed SDK's own .d.ts (@google/genai 2.11.0):
 * `GenerationConfig_2.speech_config?: Array<SpeechConfig_2>` where
 * `SpeechConfig_2 = { language?, speaker?, voice? }` lives on `CreateModelInteraction` — the same
 * snake_case interaction body createInteraction() already sends for image/video/music. So tts.ts
 * routes through createInteraction() below instead of `ai.models.generateContent`.
 * Output: docs + SDK confirm the default is raw PCM (24kHz, mono, 16-bit) needing a WAV wrapper —
 * wavFromPcm() below, TDD'd in tests/wav.test.ts.
 * Voices (30 total, per docs): Zephyr, Puck, Charon, Kore, Fenrir, Leda, Orus, Aoede, Callirrhoe,
 * Autonoe, Enceladus, Iapetus, Umbriel, Algieba, Despina, Erinome, Algenib, Rasalgethi, Laomedeia,
 * Achernar, Alnilam, Schedar, Gacrux, Pulcherrima, Achird, Zubenelgenubi, Vindemiatrix, Sadachbia,
 * Sadaltager, Sulafat.
 */
import type { Deps, ClassifiedError } from "../../types.js";
import { TTS_MODEL_ID } from "../../constants.js";
import { classifyGeminiError } from "../errors.js";
import { createInteraction } from "./interactions.js";

/** Wrap raw PCM bytes in a 44-byte canonical RIFF/WAVE header. */
export function wavFromPcm(pcm: Buffer, sampleRate = 24000, channels = 1, bitDepth = 16): Buffer {
  const byteRate = (sampleRate * channels * bitDepth) / 8;
  const blockAlign = (channels * bitDepth) / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);           // fmt chunk size
  header.writeUInt16LE(1, 20);            // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export interface TtsResult {
  success: boolean;
  bytes?: Buffer;      // ready-to-save audio (wav-wrapped if the API returned raw PCM)
  mimeType?: string;
  error?: ClassifiedError;
}

export async function generateSpeech(deps: Deps, text: string, voice: string): Promise<TtsResult> {
  try {
    const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
      model: TTS_MODEL_ID,
      input: text,
      responseFormat: { type: "audio" },
      generationConfig: { speech_config: [{ voice }] },
    });
    const inline = ix.media[0];
    if (!inline) {
      return {
        success: false,
        error: {
          kind: "unknown",
          message: ix.text ?? `TTS returned no audio (status: ${ix.status ?? "unknown"}).`,
          guidance: "Shorten the text or try a different voice.",
        },
      };
    }
    const raw = Buffer.from(inline.base64Data, "base64");
    const mime = inline.mimeType ?? "";
    if (mime.includes("wav") || mime.includes("mpeg") || mime.includes("mp3")) {
      return { success: true, bytes: raw, mimeType: mime.includes("wav") ? "audio/wav" : "audio/mpeg" };
    }
    // Default Gemini TTS output: raw PCM (e.g. audio/l16;rate=24000) → wrap as WAV.
    const rateMatch = mime.match(/rate=(\d+)/);
    return { success: true, bytes: wavFromPcm(raw, rateMatch ? Number(rateMatch[1]) : 24000), mimeType: "audio/wav" };
  } catch (err) {
    return { success: false, error: classifyGeminiError(err) };
  }
}
