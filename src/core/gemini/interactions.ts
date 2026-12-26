/**
 * media-mcp — Interactions API wrapper (image refinement, Omni video, Lyria music).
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
import { INTERRUPTED } from "../errors.js";
import type { GoogleGenAI } from "@google/genai";
import type { MediaBlob } from "../../types.js";

const REST_BASE = "https://generativelanguage.googleapis.com/v1beta";

export interface InteractionInputPart {
  type: "text" | "image" | "video" | "audio";
  text?: string;
  mimeType?: string;
  data?: string; // base64
  uri?: string; // Files API uri
  annotations?: Array<Record<string, unknown>>; // e.g. { type: "speech_metadata", style: "cheerful" } on text, { type: "image_metadata", reference_type: "mask" } on images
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
  /** "in_progress" | "requires_action" | "completed" | "failed" | "cancelled" | "incomplete" | "budget_exceeded" — lets callers distinguish failure from "returned no media". */
  status?: string;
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
  if (p.type === "text") return { type: "text", text: p.text, ...(p.annotations ? { annotations: p.annotations } : {}) };
  const part: Record<string, unknown> = { type: p.type, mime_type: p.mimeType };
  if (p.data !== undefined) part.data = p.data;
  if (p.uri !== undefined) part.uri = p.uri;
  if (p.annotations) part.annotations = p.annotations;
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
    // data and uri are mutually exclusive per response_format.delivery; if both ever appear, inline data wins.
    if (data) media.push({ base64Data: data, mimeType: mime });
    else if (uri) fileUris.push(uri);
  }

  const t = field(raw, "output_text", "outputText") ?? rec.text;
  return {
    id: String(field(raw, "id", "id") ?? ""),
    status: typeof rec.status === "string" ? rec.status : undefined,
    text: typeof t === "string" ? t : undefined,
    media,
    fileUris,
    raw,
  };
}

/** The SDK's interactions errors say only "400 API error occurred"; Google's own message sits in
 *  `body`. classifyGeminiError() matches on message text, so surface the real one. */
function withUpstreamMessage(err: unknown): unknown {
  const { body, statusCode } = (err ?? {}) as { body?: unknown; statusCode?: number };
  if (typeof body !== "string") return err;
  try {
    const parsed = JSON.parse(body);
    const upstream = (Array.isArray(parsed) ? parsed[0] : parsed)?.error;
    if (!upstream?.message) return err;
    return new Error(`HTTP ${statusCode} ${upstream.status ?? upstream.code ?? ""}: ${upstream.message}`, { cause: err });
  } catch {
    return err;
  }
}

/** Failures that happen before the request reaches Google, so sending it again cannot bill twice. */
const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);

/** Every interaction is a paid generation. If the connection drops or times out after the request
 *  was sent, Google may still finish and bill it, so that failure must not look retryable. */
function markInterrupted(err: unknown): unknown {
  let connectionLost = false;
  for (let e = err as { name?: string; message?: string; code?: string; cause?: unknown } | undefined, i = 0; e && i < 6; e = e.cause as typeof e, i++) {
    if (e.code && NEVER_SENT.has(e.code)) return err;
    if (/^(ConnectionError|RequestTimeoutError|TimeoutError)$/.test(e.name ?? "") || /fetch failed|connection lost|terminated|ECONNRESET|socket/i.test(`${e.message} ${e.code}`)) connectionLost = true;
  }
  return connectionLost ? new Error(`${INTERRUPTED}: ${err instanceof Error ? err.message : String(err)}`, { cause: err }) : err;
}

export async function createInteraction(deps: InteractionDeps, req: InteractionRequest): Promise<InteractionResult> {
  const sdkInteractions = (deps.ai as unknown as { interactions?: { create?: (r: unknown, o?: unknown) => Promise<unknown> } })
    .interactions;

  // The Interactions surface is snake_case end-to-end (unlike the rest of the SDK) — one body
  // serves both SDK and REST paths; verified against @google/genai 2.11.0 .d.ts (CreateModelInteraction).
  const body: Record<string, unknown> = {
    model: req.model,
    input: typeof req.input === "string" ? req.input : req.input.map(toRestPart),
  };
  if (req.previousInteractionId) body.previous_interaction_id = req.previousInteractionId;
  if (req.responseFormat) body.response_format = req.responseFormat;
  if (req.generationConfig) body.generation_config = req.generationConfig;

  // The SDK resends up to 4 times by default, dropped connections included; retrying is this server's decision.
  if (typeof sdkInteractions?.create === "function") {
    try {
      return normalize(await sdkInteractions.create(body, { retries: { strategy: "none" } }));
    } catch (err) {
      throw markInterrupted(withUpstreamMessage(err));
    }
  }

  // REST fallback. 120s: media generation (video/music) can legitimately run long.
  // A timeout is ambiguous (Google may still finish), so markInterrupted() stops it being retried.
  const resp = await fetch(`${REST_BASE}/interactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": deps.apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  }).catch((err: unknown) => { throw markInterrupted(err); });
  if (!resp.ok) {
    throw new Error(`Interactions API HTTP ${resp.status}: ${await resp.text()}`);
  }
  return normalize(await resp.json());
}

/** Open a Files-API/interactions output URI (requires the API key header).
 *  120s timeout: downloads can be large (video). A failed download is free to retry. */
export async function openDownload(apiKey: string, uri: string): Promise<Response> {
  const resp = await fetch(uri, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(120_000) });
  if (!resp.ok) throw new Error(`Download HTTP ${resp.status}: ${await resp.text()}`);
  return resp;
}

export async function downloadFromUri(apiKey: string, uri: string): Promise<Buffer> {
  return Buffer.from(await (await openDownload(apiKey, uri)).arrayBuffer());
}
