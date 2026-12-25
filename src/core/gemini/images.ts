/**
 * media-mcp — image core: generate / edit / references / refine.
 *
 * Two call paths:
 *  - generateImageContent(): the plain generateContent path (generate, edit, references,
 *    video-to-image) — images/video follow the prompt text as inline parts (v1-proven layout).
 *  - refineImage(): the Interactions API path for multi-turn refinement, chaining
 *    previous_interaction_id so images don't need to be re-sent.
 *
 * Wire-format notes (confirmed against the installed @google/genai 2.11.0 .d.ts):
 *  - Interactions API `response_format.image_size` (snake_case, REST/SDK both) accepts
 *    "512" | "1K" | "2K" | "4K" — NOT our internal "512px" label.
 *  - generateContent's `GenerateContentConfig.imageConfig` is the exported `ImageConfig`
 *    interface: camelCase `aspectRatio?: string` and `imageSize?: string` (plain strings,
 *    not literal unions — docs say "1K"|"2K"|"4K" but "512" round-trips fine as a string).
 *    Both wire mappings funnel through the single toWireSize() helper below.
 *  - generateContent's `GenerateContentConfig.thinkingConfig` IS typed: `ThinkingConfig.
 *    thinkingLevel` is the real runtime enum `ThinkingLevel` with UPPERCASE string values
 *    ("MINIMAL", "LOW", "MEDIUM", "HIGH") — confirmed present at runtime in
 *    dist/index.mjs, not just the .d.ts. This differs from the Interactions API's own
 *    (separate, namespaced) thinking_level type, which is lowercase ("minimal" | "high").
 *    Our public ImageCallOptions.thinkingLevel stays lowercase for internal consistency;
 *    toThinkingLevelEnum() below is the one place that maps it to the real enum member.
 */
import { ThinkingLevel } from "@google/genai";
import type { GenerateContentConfig } from "@google/genai";
import type { ClassifiedError, Deps, GenResult, MediaBlob } from "../../types.js";
import { classifyGeminiError } from "../errors.js";
import { createInteraction } from "./interactions.js";

export interface ImageCallOptions {
  model: string; // resolved model ID
  aspectRatio?: string;
  resolution?: string; // internal: "512px" | "1K" | "2K" | "4K"
  thinkingLevel?: "minimal" | "high";
  background?: "transparent"; // RGBA PNG, gemini-nano-banana-3 only
}

/** `role` marks a hard-mask pair: white mask pixels may change, black ones stay untouched. */
export type ImageInput = MediaBlob & { role?: "base_image" | "mask" };

/** Internal resolution label → API wire value. Interactions image_size and generateContent's
 *  imageConfig.imageSize both use "512" (no px) — this is the single mapping point for both.
 *  Exported so batch.ts (same imageConfig wire shape) can reuse it instead of duplicating. */
export function toWireSize(resolution: string | undefined): string | undefined {
  if (!resolution) return undefined;
  return resolution === "512px" ? "512" : resolution;
}

/** Internal thinkingLevel label → the real @google/genai ThinkingLevel enum (uppercase wire values). */
function toThinkingLevelEnum(level: "minimal" | "high"): ThinkingLevel {
  return level === "minimal" ? ThinkingLevel.MINIMAL : ThinkingLevel.HIGH;
}

function buildConfig(opts: ImageCallOptions): GenerateContentConfig {
  const config: GenerateContentConfig = { responseModalities: ["TEXT", "IMAGE"] };
  if (opts.aspectRatio || opts.resolution) {
    config.imageConfig = {
      ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
      ...(opts.resolution ? { imageSize: toWireSize(opts.resolution) } : {}),
    };
  }
  if (opts.thinkingLevel) {
    config.thinkingConfig = { thinkingLevel: toThinkingLevelEnum(opts.thinkingLevel) };
  }
  return config;
}

/** finishReason values that genuinely mean "filtered", vs. e.g. MAX_TOKENS (thinking ate the budget). */
const SAFETY_FINISH_REASONS = new Set(["SAFETY", "RECITATION", "PROHIBITED_CONTENT"]);

function extractResult(response: unknown, model: string, prompt: string): GenResult {
  const media: MediaBlob[] = [];
  let textResponse: string | undefined;
  const candidates = (response as {
    candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> }; finishReason?: unknown }>;
  }).candidates;
  for (const part of candidates?.[0]?.content?.parts ?? []) {
    if (typeof part.text === "string") textResponse = (textResponse ?? "") + part.text;
    const inline = part.inlineData as { data?: string; mimeType?: string } | undefined;
    if (inline?.data) media.push({ base64Data: inline.data, mimeType: inline.mimeType ?? "image/png" });
  }
  if (media.length === 0) {
    // Classify the empty result by the actual finish signal — not every empty response is a
    // safety block (MAX_TOKENS from thinking is the classic false positive).
    const finishReason = String(candidates?.[0]?.finishReason ?? "");
    const blockReason = String(
      (response as { promptFeedback?: { blockReason?: unknown } }).promptFeedback?.blockReason ?? ""
    );
    const isSafety = SAFETY_FINISH_REASONS.has(finishReason) || blockReason !== "";
    if (isSafety) {
      const reason = blockReason ? `blockReason: ${blockReason}` : `finishReason: ${finishReason}`;
      return {
        success: false, model, prompt, media, textResponse,
        error: {
          kind: "safety",
          message: `${textResponse || "No image returned by the model."} (${reason})`,
          guidance: "The prompt or an input may have been filtered. Rephrase and retry.",
        },
      };
    }
    return {
      success: false, model, prompt, media, textResponse,
      error: {
        kind: "unknown",
        message: `The model returned no image (finishReason: ${finishReason || "none"}).${textResponse ? ` ${textResponse}` : ""}`,
        guidance: "If finishReason is MAX_TOKENS, try thinking_level: 'minimal' or a shorter prompt; otherwise retry.",
      },
    };
  }
  return { success: true, model, prompt, media, textResponse };
}

/**
 * Single entry point for generate / edit / references / video-to-image via generateContent.
 * `images` follow the prompt text as inline parts (v1-proven layout).
 */
export async function generateImageContent(
  deps: Deps,
  input: { prompt: string; images?: ImageInput[]; videoFileUri?: string },
  opts: ImageCallOptions
): Promise<GenResult> {
  // Transparency and masks exist only on the Interactions API.
  if (opts.background || input.images?.some((i) => i.role)) return interactImage(deps, input, opts);
  try {
    const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];
    for (const img of input.images ?? []) {
      parts.push({ inlineData: { data: img.base64Data, mimeType: img.mimeType } });
    }
    if (input.videoFileUri) {
      parts.push({ fileData: { fileUri: input.videoFileUri, mimeType: "video/mp4" } });
    }
    const response = await deps.ai.models.generateContent({
      model: opts.model,
      contents: [{ role: "user", parts }],
      config: buildConfig(opts),
    });
    return extractResult(response, opts.model, input.prompt);
  } catch (err) {
    return { success: false, model: opts.model, prompt: input.prompt, media: [], error: classifyGeminiError(err) };
  }
}

async function interactImage(deps: Deps, input: { prompt: string; images?: ImageInput[]; videoFileUri?: string }, opts: ImageCallOptions): Promise<GenResult> {
  try {
    const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
      model: opts.model,
      input: [
        ...(input.images ?? []).map((img) => ({
          type: "image" as const, mimeType: img.mimeType, data: img.base64Data,
          ...(img.role ? { annotations: [{ type: "image_metadata", reference_type: img.role }] } : {}),
        })),
        ...(input.videoFileUri ? [{ type: "video" as const, mimeType: "video/mp4", uri: input.videoFileUri }] : []),
        { type: "text" as const, text: input.prompt },
      ],
      responseFormat: imageResponseFormat(opts),
      generationConfig: opts.thinkingLevel ? { thinking_level: opts.thinkingLevel } : undefined,
    });
    return interactionToGenResult(ix, opts.model, input.prompt);
  } catch (err) {
    return { success: false, model: opts.model, prompt: input.prompt, media: [], error: classifyGeminiError(err) };
  }
}

function imageResponseFormat(opts: Pick<ImageCallOptions, "aspectRatio" | "resolution" | "background">): Record<string, unknown> {
  return {
    type: "image",
    ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
    ...(opts.resolution ? { image_size: toWireSize(opts.resolution) } : {}),
    ...(opts.background ? { background: opts.background, mime_type: "image/png" } : {}),
  };
}

/** Convert an InteractionResult into a GenResult, treating failed statuses and empty media as errors. */
function interactionToGenResult(
  ix: { id: string; status?: string; text?: string; media: MediaBlob[] },
  model: string,
  prompt: string,
  note?: string
): GenResult {
  const failedStatus = ix.status && ["failed", "cancelled", "budget_exceeded", "incomplete"].includes(ix.status);
  const success = ix.media.length > 0 && !failedStatus;
  let error: ClassifiedError | undefined;
  if (!success) {
    // A failed status or empty media is NOT automatically a safety block (budget_exceeded
    // isn't one, for instance). Default to "unknown", but run the message through the
    // central classifier so safety/quota markers in the text still classify correctly.
    const message = failedStatus
      ? `Interaction status: ${ix.status}.${ix.text ? ` ${ix.text}` : ""}`
      : (ix.text ?? "No image returned.");
    const classified = classifyGeminiError(new Error(message));
    error = {
      kind: classified.kind,
      message,
      guidance: classified.kind === "unknown"
        ? (failedStatus
            ? `The interaction ended with status '${ix.status}' — check the status and retry or rephrase.`
            : "The model returned no image. Rephrase the instruction and retry.")
        : classified.guidance,
    };
  }
  return {
    success, model, prompt, media: ix.media,
    textResponse: note ? `${note}${ix.text ? ` ${ix.text}` : ""}` : ix.text,
    interactionId: ix.id,
    error,
  };
}

/**
 * Multi-turn refinement via the Interactions API.
 * - sessionId → chain previous_interaction_id (no image re-send). Expired upstream → automatic
 *   fresh restart from the session's last output file (startedFresh: true).
 * - imagePath → start a new session from any local image.
 * Session store WRITES happen in the tool layer (which knows the saved output path);
 * this function only READS sessions.
 */
export async function refineImage(
  deps: Deps,
  args: { sessionId?: string; imagePath?: string; instruction: string; aspectRatio?: string; resolution?: string; background?: "transparent"; model: string }
): Promise<{ result: GenResult; interactionModel: string; startedFresh: boolean }> {
  const fmt = imageResponseFormat({ aspectRatio: args.aspectRatio, resolution: args.resolution, background: args.background });

  const freshFrom = async (imagePath: string, model: string, note?: string) => {
    // Keep the note (e.g. "restarted after upstream expiry") visible on error paths too.
    const withNote = (message: string) => (note ? `${note} ${message}` : message);
    const img = await deps.storage.readFileAsBase64(imagePath);
    if (!img) {
      return {
        result: {
          success: false, model, prompt: args.instruction, media: [] as MediaBlob[],
          error: { kind: "invalid_input" as const, message: withNote(`Cannot read image at '${imagePath}'.`), guidance: "Check the path exists." },
        },
        interactionModel: model, startedFresh: true,
      };
    }
    try {
      const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
        model,
        input: [
          { type: "image", mimeType: img.mimeType, data: img.base64Data },
          { type: "text", text: args.instruction },
        ],
        responseFormat: fmt,
      });
      return { result: interactionToGenResult(ix, model, args.instruction, note), interactionModel: model, startedFresh: true };
    } catch (err) {
      const classified = classifyGeminiError(err);
      return {
        result: {
          success: false, model, prompt: args.instruction, media: [] as MediaBlob[],
          error: { ...classified, message: withNote(classified.message) },
        },
        interactionModel: model, startedFresh: true,
      };
    }
  };

  if (args.sessionId) {
    const session = await deps.sessions.get(args.sessionId);
    if (!session) {
      return {
        result: {
          success: false, model: args.model, prompt: args.instruction, media: [],
          error: { kind: "invalid_input", message: `Unknown session '${args.sessionId}'.`, guidance: "Use the session_id returned by a previous refine call, or pass image_path to start fresh." },
        },
        interactionModel: args.model, startedFresh: false,
      };
    }
    try {
      const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
        model: session.model,
        input: [{ type: "text", text: args.instruction }],
        previousInteractionId: session.lastInteractionId,
        responseFormat: fmt,
      });
      return { result: interactionToGenResult(ix, session.model, args.instruction), interactionModel: session.model, startedFresh: false };
    } catch (err) {
      const classified = classifyGeminiError(err);
      if (classified.kind === "expired_session") {
        return freshFrom(session.lastOutputPath, session.model, "(Upstream session expired — restarted from the last output image.)");
      }
      return {
        result: { success: false, model: session.model, prompt: args.instruction, media: [], error: classified },
        interactionModel: session.model, startedFresh: false,
      };
    }
  }

  if (args.imagePath) return freshFrom(args.imagePath, args.model);

  return {
    result: {
      success: false, model: args.model, prompt: args.instruction, media: [],
      error: { kind: "invalid_input", message: "Provide either session_id or image_path.", guidance: "session_id continues a refinement chain; image_path starts one from any image." },
    },
    interactionModel: args.model, startedFresh: false,
  };
}
