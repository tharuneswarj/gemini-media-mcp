/**
 * gemini-media-mcp — Omni video core: the Interactions API used for text/image/reference-to-video
 * generation and conversational video editing (Gemini Omni Flash).
 *
 * `generation_config.video_config.task` and `response_format` (type "video") both go through
 * createInteraction()'s single snake_case body — confirmed against the installed @google/genai
 * 2.11.0 .d.ts's `CreateModelInteraction`/`GenerationConfig_2`/`VideoResponseFormat_2` types
 * (dist/node/node.d.ts):
 *   - `VideoConfig.task` is typed exactly `"text_to_video" | "image_to_video" |
 *     "reference_to_video" | "edit" | (string & {})` — matches OmniTask below 1:1.
 *   - `VideoResponseFormat_2.duration` is typed as a plain `string` (no numeric field exists),
 *     consistent with Google's protobuf Duration JSON convention (`"<seconds>s"`, e.g. `"8s"`).
 *     This is NOT independently confirmed live (the smoke test doesn't exercise a specific
 *     duration) — treat `durationSeconds` as a best-effort hint; if upstream ignores or rejects
 *     it, drop the field and let Omni auto-choose.
 *   - Live 400 confirmed by smoke test: the Interactions API rejects `previous_interaction_id`
 *     together with `generation_config.video_config.task` ("previous_interaction_id is not
 *     allowed when video task is set"). On a session continuation, `generationConfig` is
 *     omitted entirely — the prior interaction already implies the edit task.
 */
import type { Deps, MediaBlob } from "../../types.js";
import { VIDEO_MODELS } from "../../constants.js";
import { createInteraction, type InteractionInputPart } from "./interactions.js";

export type OmniTask = "text_to_video" | "image_to_video" | "reference_to_video" | "edit";

export interface OmniParams {
  prompt: string;
  task: OmniTask;
  images?: MediaBlob[];        // first frame (image_to_video) or refs (reference_to_video; address as <IMAGE_REF_0>… in prompt)
  inputVideoUri?: string;      // Files API uri of the video to edit
  previousInteractionId?: string; // conversational video editing chain
  aspectRatio?: string;        // "16:9" | "9:16"
  durationSeconds?: number;    // 3-15s
  resolution?: string;         // "360p" | "720p" | "1080p" | "4k" (upstream default 720p)
}

export interface OmniResult {
  interactionId: string;
  media: MediaBlob[];   // inline (≤4MB clips)
  fileUris: string[];   // uri-delivered larger clips
  text?: string;
}

export async function generateOmniVideo(deps: Deps, p: OmniParams): Promise<OmniResult> {
  const input: InteractionInputPart[] = [];
  for (const img of p.images ?? []) input.push({ type: "image", mimeType: img.mimeType, data: img.base64Data });
  if (p.inputVideoUri) input.push({ type: "video", mimeType: "video/mp4", uri: p.inputVideoUri });
  input.push({ type: "text", text: p.prompt });

  const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
    model: VIDEO_MODELS.omni.id,
    input,
    previousInteractionId: p.previousInteractionId,
    // The Interactions API rejects previous_interaction_id + video_config.task together; a continuation infers the edit task from the prior interaction.
    generationConfig: p.previousInteractionId ? undefined : { video_config: { task: p.task } },
    responseFormat: {
      type: "video",
      delivery: "uri",
      ...(p.aspectRatio ? { aspect_ratio: p.aspectRatio } : {}),
      ...(p.resolution ? { resolution: p.resolution } : {}),
      ...(p.durationSeconds ? { duration: `${p.durationSeconds}s` } : {}),
    },
  });
  return { interactionId: ix.id, media: ix.media, fileUris: ix.fileUris, text: ix.text };
}
