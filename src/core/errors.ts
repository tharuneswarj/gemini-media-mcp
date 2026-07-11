/**
 * gemini-media-mcp — error classification for upstream Gemini/Veo errors.
 * Classification is string-matching on error messages (the SDK doesn't give us
 * structured error codes we can rely on), so ORDER MATTERS. See notes above
 * classifyGeminiError().
 */
import type { ClassifiedError, ErrorKind } from "../types.js";

const RETRYABLE: ReadonlySet<ErrorKind> = new Set(["overloaded", "quota", "network"]);

export function isRetryable(kind: ErrorKind): boolean {
  return RETRYABLE.has(kind);
}

// Ordering note: `expired_session` runs FIRST — "Interaction … not found" must
// not fall through to the `invalid_model` 404 branch. `safety` runs before
// `quota`/`overloaded` because safety block messages sometimes carry HTTP codes too.
export function classifyGeminiError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);
  const m = message.toLowerCase();

  if (m.includes("interaction") && (m.includes("not found") || m.includes("expired"))) {
    return { kind: "expired_session", message, guidance: "The refinement session expired upstream. Re-run with image_path to start a fresh session from the last output." };
  }
  if (m.includes("safety") || m.includes("prohibited_content") || m.includes("blocked")) {
    return { kind: "safety", message, guidance: "The prompt or an input image was filtered. Rephrase — avoid real-person likenesses and unsafe content." };
  }
  if (m.includes("429") || m.includes("resource_exhausted") || m.includes("quota")) {
    return { kind: "quota", message, guidance: "Rate/quota limit hit. Background jobs auto-retry. Check limits at https://aistudio.google.com/rate-limit" };
  }
  if (m.includes("503") || m.includes("unavailable") || m.includes("overloaded")) {
    return { kind: "overloaded", message, guidance: "Gemini is overloaded. Background jobs auto-retry with backoff; check gemini_status for recovery." };
  }
  if ((m.includes("404") || m.includes("not_found") || m.includes("not found")) && m.includes("model")) {
    return { kind: "invalid_model", message, guidance: "Model ID not recognized — preview IDs drift. Run gemini_list_models and check https://ai.google.dev/gemini-api/docs/models" };
  }
  if (m.includes("fetch failed") || m.includes("econn") || m.includes("etimedout") || m.includes("socket")) {
    return { kind: "network", message, guidance: "Network failure reaching the API. Retried automatically in background jobs." };
  }
  return { kind: "unknown", message, guidance: "Unexpected error. Check the message; if it mentions the model, verify IDs with gemini_list_models." };
}
