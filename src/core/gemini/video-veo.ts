/**
 * gemini-media-mcp — Veo core: long-running video generation via the
 * `ai.models.generateVideos` / `ai.operations.getVideosOperation` operation surface
 * (distinct from the Interactions API used by Omni — see video-omni.ts).
 *
 * Types are the REAL @google/genai ones (confirmed against the installed 2.11.0 .d.ts,
 * dist/node/node.d.ts — the file Node module resolution actually picks up):
 *   - GenerateVideosParameters: { model, prompt?, image?, video?, source?, config? }
 *     `image` is the first-frame/image-to-video input; `video` (a `Video` — { uri?,
 *     videoBytes?, mimeType? }) is the extension input. There is no separate "firstFrame"
 *     config field — first-frame lives at the top level as `image`.
 *   - GenerateVideosConfig: aspectRatio/resolution/durationSeconds/negativePrompt/lastFrame/
 *     referenceImages are all plain camelCase fields — no casing surprises here (unlike the
 *     Interactions API).
 *   - VideoGenerationReferenceImage.referenceType is the real enum VideoGenerationReferenceType
 *     ("ASSET" | "STYLE", uppercase) — NOT the lowercase "asset" string a first draft of this
 *     file assumed.
 *   - GenerateVideosOperation is a RUNTIME-exported class (implements
 *     Operation<GenerateVideosResponse>) whose prototype carries `_fromAPIResponse` — and the
 *     SDK's getVideosOperation unconditionally CALLS that method on whatever operation object
 *     it is handed (verified in 2.11.0 dist/node/index.mjs). So resume-after-restart must
 *     rebuild a REAL instance (`Object.assign(new GenerateVideosOperation(), { name })`), never
 *     a plain `{ name }` literal (that would TypeError on the first poll). The reconstruction
 *     lives at the resume call site in tools/video.ts; tests/video-resume.test.ts locks the
 *     prototype contract this depends on.
 */
import type { GoogleGenAI } from "@google/genai";
import { VideoGenerationReferenceType } from "@google/genai";
import type {
  GenerateVideosConfig,
  GenerateVideosOperation,
  GenerateVideosParameters,
  Image,
  Video,
  VideoGenerationReferenceImage,
} from "@google/genai";
import type { MediaBlob } from "../../types.js";

export interface VeoParams {
  model: string;
  prompt: string;
  firstFrame?: MediaBlob;
  lastFrame?: MediaBlob;
  referenceImages?: MediaBlob[]; // max 3, asset type (SPEC §2.2)
  extendVideoUri?: string;       // remote uri of a prior Veo-generated video
  negativePrompt?: string;
  aspectRatio?: string;   // "16:9" | "9:16"
  resolution?: string;    // "720p" | "1080p" | "4k"
  durationSeconds?: number; // 4 | 6 | 8
}

function toImage(blob: MediaBlob): Image {
  return { imageBytes: blob.base64Data, mimeType: blob.mimeType };
}

/** Start a Veo long-running generation. Returns the operation (poll with getVeoOperation). */
export async function startVeoGeneration(
  ai: GoogleGenAI,
  p: VeoParams
): Promise<{ name: string; operation: GenerateVideosOperation }> {
  const config: GenerateVideosConfig = {
    ...(p.aspectRatio ? { aspectRatio: p.aspectRatio } : {}),
    ...(p.resolution ? { resolution: p.resolution } : {}),
    ...(p.durationSeconds ? { durationSeconds: p.durationSeconds } : {}),
    ...(p.negativePrompt ? { negativePrompt: p.negativePrompt } : {}),
    ...(p.lastFrame ? { lastFrame: toImage(p.lastFrame) } : {}),
    ...(p.referenceImages?.length
      ? {
          referenceImages: p.referenceImages.map(
            (r): VideoGenerationReferenceImage => ({ image: toImage(r), referenceType: VideoGenerationReferenceType.ASSET })
          ),
        }
      : {}),
  };
  const params: GenerateVideosParameters = {
    model: p.model,
    prompt: p.prompt,
    ...(p.firstFrame ? { image: toImage(p.firstFrame) } : {}),
    ...(p.extendVideoUri ? { video: { uri: p.extendVideoUri } as Video } : {}),
    ...(Object.keys(config).length ? { config } : {}),
  };
  const operation = await ai.models.generateVideos(params);
  return { name: operation.name ?? "", operation };
}

export interface VeoOperationStatus {
  done: boolean;
  operation: GenerateVideosOperation;
  /** Set when done && success. */
  video?: { uri?: string };
  error?: string;
}

/** One poll step. `operation` is the object from startVeoGeneration — or a rebuilt `{ name }` handle when resuming. */
export async function getVeoOperation(ai: GoogleGenAI, operation: GenerateVideosOperation): Promise<VeoOperationStatus> {
  const fresh = await ai.operations.getVideosOperation({ operation });
  const done = fresh.done === true;
  if (!done) return { done, operation: fresh };
  if (fresh.error) {
    const message = typeof fresh.error.message === "string" ? fresh.error.message : JSON.stringify(fresh.error);
    return { done, operation: fresh, error: message };
  }
  const video = fresh.response?.generatedVideos?.[0]?.video;
  if (!video?.uri) return { done, operation: fresh, error: "Operation finished but returned no video (possibly filtered)." };
  return { done, operation: fresh, video: { uri: video.uri } };
}
