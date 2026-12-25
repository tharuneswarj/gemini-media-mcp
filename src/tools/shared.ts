import type { Deps, GenResult, MediaKind, SavedMedia } from "../types.js";
import { INLINE_IMAGE_MAX_BASE64_CHARS, SAFE_TIMEOUT_MS } from "../constants.js";
import { formatCost } from "../core/cost.js";
import { classifyGeminiError, isRetryable } from "../core/errors.js";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ContentBlock[];
  isError?: boolean;
  [key: string]: unknown; // MCP SDK compatibility
}

export function jsonBlock(obj: unknown): ContentBlock {
  return { type: "text", text: JSON.stringify(obj, null, 2) };
}

export function errorResult(message: string, guidance?: string): ToolResult {
  return { content: [{ type: "text", text: guidance ? `Error: ${message}\nWhat to do: ${guidance}` : `Error: ${message}` }], isError: true };
}

export function genErrorResult(result: GenResult): ToolResult {
  return errorResult(result.error?.message ?? "Generation failed.", result.error?.guidance);
}

/** Race a promise against a deadline; the loser keeps running (background continuation picks it up). */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = SAFE_TIMEOUT_MS
): Promise<{ completed: true; result: T } | { completed: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ completed: false }>((resolve) => {
    timer = setTimeout(() => resolve({ completed: false }), timeoutMs);
  });
  return Promise.race([
    promise.then((r) => {
      clearTimeout(timer);
      return { completed: true as const, result: r };
    }),
    timeout,
  ]);
}

const BACKOFF_MS = [5_000, 15_000, 45_000];

/** Retry a GenResult-returning call on retryable classified errors (overload/quota/network). */
export async function withRetries(
  deps: Deps,
  fn: () => Promise<GenResult>,
  onAttempt?: (attempt: number) => void
): Promise<GenResult> {
  let last: GenResult | undefined;
  for (let attempt = 0; attempt < Math.max(1, deps.config.retryMaxAttempts); attempt++) {
    onAttempt?.(attempt + 1);
    last = await fn();
    if (last.success || !last.error || !isRetryable(last.error.kind)) return last;
    if (attempt < deps.config.retryMaxAttempts - 1) {
      await new Promise((r) => setTimeout(r, BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]));
    }
  }
  return last as GenResult;
}

/** Save every media blob in a result + sidecars. Returns saved files. */
export async function saveResult(
  deps: Deps,
  result: GenResult,
  opts: {
    kind: MediaKind; prefix: string; outputDir?: string;
    params: Record<string, unknown>; estimatedCost: number;
    jobId?: string; sessionId?: string; sourceFiles?: string[]; variantIndex?: number;
  }
): Promise<SavedMedia[]> {
  const saved: SavedMedia[] = [];
  for (let i = 0; i < result.media.length; i++) {
    const blob = result.media[i];
    const file = await deps.storage.saveMedia({
      bytes: Buffer.from(blob.base64Data, "base64"),
      mimeType: blob.mimeType,
      kind: opts.kind,
      prefix: opts.prefix,
      outputDir: opts.outputDir,
      index: opts.variantIndex ?? (result.media.length > 1 ? i : undefined),
    });
    await deps.storage.writeSidecar(file.filePath, {
      prompt: result.prompt,
      model: result.model,
      params: opts.params,
      estimated_cost: opts.estimatedCost,
      created: new Date().toISOString(),
      job_id: opts.jobId,
      session_id: opts.sessionId,
      source_files: opts.sourceFiles,
    });
    saved.push(file);
  }
  return saved;
}

export function completeResponse(
  deps: Deps,
  opts: {
    result: GenResult; saved: SavedMedia[]; estimatedCost: number;
    inlineImages?: boolean; extra?: Record<string, unknown>;
  }
): ToolResult {
  const images: ContentBlock[] = [];
  let tooLarge = false;
  if (opts.inlineImages !== false) {
    for (const blob of opts.result.media) {
      if (!blob.mimeType.startsWith("image/")) continue;
      // Same 4MB-ish cap as jobs.ts's media_get_job, applied to the in-memory base64 string
      // directly (no disk stat needed here — the blob is already decoded in memory).
      if (blob.base64Data.length > INLINE_IMAGE_MAX_BASE64_CHARS) {
        tooLarge = true;
        continue;
      }
      images.push({ type: "image", data: blob.base64Data, mimeType: blob.mimeType });
    }
  }
  const content: ContentBlock[] = [
    jsonBlock({
      status: "complete",
      model: opts.result.model,
      files: opts.saved.map((f) => ({ filename: f.filename, filePath: f.filePath, url: f.url })),
      estimated_cost: opts.estimatedCost,
      estimated_cost_display: formatCost(opts.estimatedCost, deps.config),
      textResponse: opts.result.textResponse || undefined,
      ...(tooLarge ? { note: "image too large to inline — open the filePath" } : {}),
      ...opts.extra,
    }),
    ...images,
  ];
  return { content };
}

/**
 * Interactive image flow: ledger job for every call, retries inside the promise,
 * 50s race; on timeout the work continues and finalizes in the background.
 */
export async function runInteractiveImage(
  deps: Deps,
  opts: {
    makePromise: () => Promise<GenResult>;
    prefix: string; outputDir?: string; prompt: string; model: string;
    estimatedCost: number; params: Record<string, unknown>; sourceFiles?: string[];
    /** Extra fields surfaced in BOTH the pending and complete responses (e.g. enhanced_prompt). */
    extra?: Record<string, unknown>;
    /** How long to wait before answering "pending"; 0 answers at once. */
    waitMs?: number;
    /** After success: create/update session, return session_id for the response.
     *  sessionAfter and the meta.sessionId plumbing below are wired by refine-like callers in later tasks. */
    sessionAfter?: (result: GenResult, saved: SavedMedia[]) => Promise<string | undefined>;
  }
): Promise<ToolResult> {
  const job = await deps.registry.create({
    kind: "image-bg", model: opts.model, prompt: opts.prompt, estimatedCost: opts.estimatedCost,
    meta: { prefix: opts.prefix, outputDir: opts.outputDir, params: opts.params },
  });
  await deps.registry.update(job.id, { state: "running" });

  const work = withRetries(deps, opts.makePromise, (attempt) => {
    if (attempt > 1) {
      deps.registry.update(job.id, { state: "retrying", attempts: attempt })
        .catch((e) => console.error(`[background] ${job.id} retry-state update failed: ${e}`));
    }
  });

  const outcome = await withTimeout(work, opts.waitMs);

  if (!outcome.completed) {
    void work
      .then(async (result) => {
        if (result.success) {
          const saved = await saveResult(deps, result, {
            kind: "image", prefix: opts.prefix, outputDir: opts.outputDir,
            params: opts.params, estimatedCost: opts.estimatedCost,
            jobId: job.id, sourceFiles: opts.sourceFiles,
          });
          const sessionId = await opts.sessionAfter?.(result, saved);
          // Re-read live meta: `job` was captured before the race and may be stale by now.
          await deps.registry.update(job.id, { state: "complete", outputs: saved.map((s) => s.filePath), meta: { ...deps.registry.get(job.id)?.meta, sessionId } });
          console.error(`[background] ${job.id} saved: ${saved.map((s) => s.filename).join(", ")}`);
        } else {
          await deps.registry.update(job.id, { state: "failed", error: result.error });
          console.error(`[background] ${job.id} failed: ${result.error?.message}`);
        }
      })
      .catch(async (err) => {
        await deps.registry.update(job.id, { state: "failed", error: { kind: "unknown", message: String(err), guidance: "Re-run the generation." } });
      })
      .catch((e) => console.error(`[background] ${job.id} finalize failed: ${e}`));
    return {
      content: [jsonBlock({
        status: "pending",
        job_id: job.id,
        message: "Generation is taking longer than the interactive window. It continues in the background and will save to disk (with auto-retry on overload).",
        estimated_cost: opts.estimatedCost,
        tip: "Check media_get_job or media_list_media in ~30-60s.",
        ...opts.extra,
      })],
    };
  }

  const result = outcome.result;
  if (!result.success) {
    await deps.registry.update(job.id, { state: "failed", error: result.error });
    return genErrorResult(result);
  }
  // Guard the whole finalization so a save/session/ledger throw never strands the job in "running".
  try {
    const saved = await saveResult(deps, result, {
      kind: "image", prefix: opts.prefix, outputDir: opts.outputDir,
      params: opts.params, estimatedCost: opts.estimatedCost,
      jobId: job.id, sourceFiles: opts.sourceFiles,
    });
    const sessionId = await opts.sessionAfter?.(result, saved);
    await deps.registry.update(job.id, { state: "complete", outputs: saved.map((s) => s.filePath) });
    return completeResponse(deps, {
      result, saved, estimatedCost: opts.estimatedCost,
      extra: { job_id: job.id, ...(sessionId ? { session_id: sessionId } : {}), ...opts.extra },
    });
  } catch (err) {
    const classified = classifyGeminiError(err);
    await deps.registry.update(job.id, { state: "failed", error: classified })
      .catch((e) => console.error(`[background] ${job.id} finalize failed: ${e}`));
    return errorResult(classified.message, classified.guidance);
  }
}
