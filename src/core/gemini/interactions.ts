/**
 * gemini-media-mcp — Interactions API wrapper (image refinement, Omni video, Lyria music).
 *
 * The Interactions API is Google's mid-2026 surface for multi-turn media generation and
 * refinement. The installed SDK (@google/genai 2.11.0) exposes `ai.interactions.create`
 * (confirmed present by the Task 0 probe), so we prefer that path. But the live response
 * SHAPE for this brand-new surface is confirmed by the real-API smoke test (Task 10), not
 * guessed here — so this wrapper normalizes BOTH snake_case (REST wire format, and — per the
 * installed SDK's own .d.ts — what the SDK itself returns: `output_image`, `mime_type`,
 * `output_text`, etc. all stay snake_case straight off the wire) and camelCase (defensive,
 * in case a future SDK version normalizes casing) response shapes.
 *
 * All interactions shape assumptions live in THIS ONE FILE so any live-API surprises get
 * fixed here only, never scattered across callers.
 */
import type { GoogleGenAI } from "@google/genai";
import type { MediaBlob } from "../../types.js";

const REST_BASE = "https://generativelanguage.googleapis.com/v1beta";

export interface InteractionInputPart {
  type: "text" | "image" | "video" | "audio";
  text?: string;
  mimeType?: string;
  data?: string; // base64
  uri?: string; // Files API uri
}

export interface InteractionRequest {
  model: string;
  input: string | InteractionInputPart[];
  previousInteractionId?: string;
  responseFormat?: Record<string, unknown>; // e.g. { type: "image", aspect_ratio: "4:5", image_size: "2K" } | { type: "video", delivery: "uri", aspect_ratio: "9:16" }
  generationConfig?: Record<string, unknown>; // e.g. { video_config: { task: "image_to_video" } }
}

export interface InteractionResult {
  id: string;
  text?: string;
  media: MediaBlob[]; // inline base64 outputs
  fileUris: string[]; // uri-delivered outputs (download with downloadFromUri)
  raw: unknown;
}

interface InteractionDeps {
  ai: GoogleGenAI;
  apiKey: string;
}

function toRestPart(p: InteractionInputPart): Record<string, unknown> {
  if (p.type === "text") return { type: "text", text: p.text };
  const part: Record<string, unknown> = { type: p.type, mime_type: p.mimeType };
  if (p.data !== undefined) part.data = p.data;
  if (p.uri !== undefined) part.uri = p.uri;
  return part;
}

/** Read a field that may arrive snake_case (REST) or camelCase (SDK). */
function field(obj: unknown, snake: string, camel: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const r = obj as Record<string, unknown>;
  return r[snake] ?? r[camel];
}

function normalize(raw: unknown): InteractionResult {
  const media: MediaBlob[] = [];
  const fileUris: string[] = [];
  const rec = (raw ?? {}) as Record<string, unknown>;

  for (const [snake, camel, fallbackMime] of [
    ["output_image", "outputImage", "image/png"],
    ["output_video", "outputVideo", "video/mp4"],
    ["output_audio", "outputAudio", "audio/wav"],
  ] as const) {
    const out = rec[snake] ?? rec[camel];
    if (!out || typeof out !== "object") continue;
    const data = field(out, "data", "data") as string | undefined;
    const mime = (field(out, "mime_type", "mimeType") as string | undefined) ?? fallbackMime;
    const uri = (field(out, "uri", "uri") ?? field(out, "file_uri", "fileUri")) as string | undefined;
    if (data) media.push({ base64Data: data, mimeType: mime });
    else if (uri) fileUris.push(uri);
  }

  const t = field(raw, "output_text", "outputText") ?? rec.text;
  return {
    id: String(field(raw, "id", "id") ?? ""),
    text: typeof t === "string" ? t : undefined,
    media,
    fileUris,
    raw,
  };
}

export async function createInteraction(deps: InteractionDeps, req: InteractionRequest): Promise<InteractionResult> {
  const sdkInteractions = (deps.ai as unknown as { interactions?: { create?: (r: unknown) => Promise<unknown> } })
    .interactions;

  if (typeof sdkInteractions?.create === "function") {
    const raw = await sdkInteractions.create({
      model: req.model,
      input:
        typeof req.input === "string"
          ? req.input
          : req.input.map((p) => ({
              type: p.type,
              text: p.text,
              mimeType: p.mimeType,
              data: p.data,
              uri: p.uri,
            })),
      previousInteractionId: req.previousInteractionId,
      responseFormat: req.responseFormat,
      generationConfig: req.generationConfig,
    });
    return normalize(raw);
  }

  // REST fallback
  const body: Record<string, unknown> = {
    model: req.model,
    input: typeof req.input === "string" ? req.input : req.input.map(toRestPart),
  };
  if (req.previousInteractionId) body.previous_interaction_id = req.previousInteractionId;
  if (req.responseFormat) body.response_format = req.responseFormat;
  if (req.generationConfig) body.generation_config = req.generationConfig;

  const resp = await fetch(`${REST_BASE}/interactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": deps.apiKey },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`Interactions API HTTP ${resp.status}: ${await resp.text()}`);
  }
  return normalize(await resp.json());
}

/** Download a Files-API/interactions output URI (requires the API key header). */
export async function downloadFromUri(apiKey: string, uri: string): Promise<Buffer> {
  const resp = await fetch(uri, { headers: { "x-goog-api-key": apiKey } });
  if (!resp.ok) throw new Error(`Download HTTP ${resp.status}: ${await resp.text()}`);
  return Buffer.from(await resp.arrayBuffer());
}
