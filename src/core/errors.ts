/**
 * media-mcp — error classification for upstream Gemini errors.
 * Classification is string-matching on error messages (the SDK doesn't give us
 * structured error codes we can rely on), so ORDER MATTERS. See notes above
 * classifyGeminiError().
 */
import type { ClassifiedError, ErrorKind } from "../types.js";

/** Prefix put on a paid request whose connection was lost after it was sent. */
export const INTERRUPTED = "Connection lost during generation";

/** Carries an error that is already classified through code that only sees thrown errors. */
export class JobError extends Error {
  constructor(readonly classified: ClassifiedError) {
    super(classified.message);
  }
}

const RETRYABLE: ReadonlySet<ErrorKind> = new Set(["overloaded", "quota", "network"]);

export function isRetryable(kind: ErrorKind): boolean {
  return RETRYABLE.has(kind);
}

// Ordering note: `expired_session` runs FIRST — "Interaction … not found" must
// not fall through to the `invalid_model` 404 branch. `safety` runs before
// `quota`/`overloaded` because safety block messages sometimes carry HTTP codes too.
// The `safety` "blocked" heuristic is deliberately narrow: a bare "blocked" also
// appears in rate-limit and proxy messages ("blocked due to rate limiting",
// "blocked by upstream proxy"), which must stay retryable — so "blocked" only
// counts as safety when paired with "content" or "filter"; explicit markers
// (SAFETY, PROHIBITED*, RECITATION) match on their own.
export function classifyGeminiError(err: unknown): ClassifiedError {
  if (err instanceof JobError) return err.classified;
  const message = err instanceof Error ? err.message : String(err);
  const m = message.toLowerCase();

  if (message.startsWith(INTERRUPTED)) {
    return { kind: "interrupted", message, guidance: "Google may have finished and billed this request, so it was not sent again. Check your usage at https://aistudio.google.com before retrying." };
  }
  // Sessions live ~48h server-side. Video edits surface expiry as "403 content expired"
  // (no "interaction" token), so match that shape too — not just the interaction wording.
  if (
    (m.includes("interaction") && (m.includes("not found") || m.includes("expired"))) ||
    m.includes("content expired") || m.includes("session expired") ||
    (m.includes("403") && m.includes("expired"))
  ) {
    return { kind: "expired_session", message, guidance: "The session expired upstream (sessions last ~48h). Start a fresh session: pass image_path (media_refine_image) or video_path (media_edit_video)." };
  }
  if (
    m.includes("safety") || m.includes("prohibited") || m.includes("recitation") ||
    (m.includes("blocked") && (m.includes("content") || m.includes("filter")))
  ) {
    return { kind: "safety", message, guidance: "The prompt or an input image was filtered. Rephrase — avoid real-person likenesses and unsafe content." };
  }
  if (m.includes("429") || m.includes("resource_exhausted") || m.includes("quota") || m.includes("rate limit")) {
    return { kind: "quota", message, guidance: "Rate/quota limit hit. Background jobs auto-retry. Check limits at https://aistudio.google.com/rate-limit" };
  }
  if (m.includes("503") || m.includes("unavailable") || m.includes("overloaded") || m.includes("500") || m.includes("internal") || m.includes("504") || m.includes("deadline")) {
    return { kind: "overloaded", message, guidance: "Gemini is overloaded. Background jobs auto-retry with backoff; check media_status for recovery." };
  }
  if ((m.includes("404") || m.includes("not_found") || m.includes("not found")) && m.includes("model")) {
    return { kind: "invalid_model", message, guidance: "Model ID not recognized — preview IDs drift. Run media_list_models and check https://aistudio.google.com/docs/models" };
  }
  if (m.includes("fetch failed") || m.includes("network connection lost") || m.includes("econn") || m.includes("etimedout") || m.includes("socket") || m.includes("enotfound") || m.includes("eai_again") || m.includes("timed out") || m.includes("timeout")) {
    return { kind: "network", message, guidance: "Network failure reaching the API. Retried automatically in background jobs." };
  }
  return { kind: "unknown", message, guidance: "Unexpected error. Check the message; if it mentions the model, verify IDs with media_list_models." };
}
