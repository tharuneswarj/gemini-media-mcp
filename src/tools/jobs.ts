import { stat } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord } from "../types.js";
import { IMAGE_MODELS, INLINE_IMAGE_MAX_BYTES } from "../constants.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { generateImageContent } from "../core/gemini/images.js";
import { errorResult, jsonBlock, type ContentBlock } from "./shared.js";
import { extractPoster, ffmpegAvailable } from "./poster.js";

function jobJson(deps: Deps, job: JobRecord): Record<string, unknown> {
  return {
    job_id: job.id, kind: job.kind, state: job.state, model: job.model,
    prompt: job.prompt.length > 120 ? `${job.prompt.slice(0, 120)}…` : job.prompt,
    attempts: job.attempts, outputs: job.outputs,
    estimated_cost: job.estimatedCost,
    estimated_cost_display: formatCost(job.estimatedCost, deps.config),
    created: job.created, updated: job.updated,
    session_id: (job.meta as { sessionId?: string } | undefined)?.sessionId,
    // Batch jobs stash per-item failures here (see tools/batch.ts); undefined for every other job kind.
    failures: (job.meta as { failures?: unknown } | undefined)?.failures,
    error: job.error,
  };
}

export function registerJobTools(server: McpServer, deps: Deps): void {
  // ── gemini_get_job ────────────────────────────────────────────────────────
  server.registerTool("gemini_get_job", {
    title: "Get Job Status/Result",
    description: `Status and result of one background job (video, batch, music, or a pending image). Completed image jobs return the image inline; completed video jobs return a poster frame when ffmpeg is installed.`,
    inputSchema: z.object({ job_id: z.string() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (params) => {
    const job = deps.registry.get(params.job_id);
    if (!job) return errorResult(`Unknown job '${params.job_id}'.`, "See gemini_list_jobs for recent job ids.");
    const media: ContentBlock[] = [];
    let tooLarge = false;
    if (job.state === "complete") {
      for (const out of job.outputs.slice(0, 2)) {
        if (/\.(png|jpe?g|webp|gif)$/i.test(out)) {
          // Skip the inline block for large images (raw file > 4MB, i.e. ~5.6M base64 chars) —
          // stat before reading so we don't pay the base64-encode cost just to discard it.
          let size = 0;
          try { size = (await stat(out)).size; } catch { /* fall through; readFileAsBase64 handles a missing file below */ }
          if (size > INLINE_IMAGE_MAX_BYTES) {
            tooLarge = true;
            continue;
          }
          const img = await deps.storage.readFileAsBase64(out);
          if (img) media.push({ type: "image", data: img.base64Data, mimeType: img.mimeType });
        } else if (/\.(mp4|webm)$/i.test(out)) {
          const poster = extractPoster(out);
          if (poster) media.push({ type: "image", data: poster.base64Data, mimeType: poster.mimeType });
        }
      }
    }
    const json = jobJson(deps, job);
    if (tooLarge) json.note = "image too large to inline — open the filePath";
    return { content: [jsonBlock(json), ...media] };
  });

  // ── gemini_list_jobs ──────────────────────────────────────────────────────
  server.registerTool("gemini_list_jobs", {
    title: "List Jobs",
    description: "Recent background jobs (all kinds), newest first, with states, costs, and outputs.",
    inputSchema: z.object({
      state: z.enum(["pending", "running", "retrying", "complete", "failed"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (params) => {
    const jobs = deps.registry.list({ state: params.state, limit: params.limit ?? 20 });
    const spend = deps.registry.spendSummary();
    return {
      content: [jsonBlock({
        jobs: jobs.map((j) => jobJson(deps, j)),
        // Same ledger as gemini_status — same spendSummary() fields, same nested shape.
        // Labeled _utc: the registry buckets "today" by UTC day, not the caller's local day (IST is UTC+5:30).
        spend: {
          today_utc: formatCost(spend.todayUsd, deps.config), total: formatCost(spend.totalUsd, deps.config),
          failed_not_billed: formatCost(spend.failedUsd, deps.config), jobs_recorded: spend.jobs,
          ...(spend.failedUsd > 0 ? { spend_note: "Failed/rejected jobs are excluded from spend (Google does not bill 400s)." } : {}),
        },
      })],
    };
  });

  // ── gemini_status ─────────────────────────────────────────────────────────
  server.registerTool("gemini_status", {
    title: "Service Health + Spend Dashboard",
    description: `One-call dashboard: Gemini API reachability (free ping), recent failure rates from YOUR job history (detects "model overloaded" streaks), in-flight jobs, and the spend ledger (today/total).
deep:true additionally runs one real Lite image generation (~$0.03) as a true end-to-end probe — use when generations have been failing and you want to know if Gemini recovered. This is real spend and honors the same cost gate as generation tools: pass confirm_cost:true if $0.03 is above your confirmation threshold. Note: a stdio server cannot push "it's back online" notifications; failed jobs auto-retry with backoff instead, so re-check here or via gemini_list_jobs.`,
    inputSchema: z.object({ deep: z.boolean().optional(), confirm_cost: z.boolean().optional().describe("Set true to approve the deep probe's real generation call if its estimate exceeds the confirmation threshold.") }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    // Free reachability ping
    let reachable = false;
    let pingMs = -1;
    try {
      const t0 = Date.now();
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1`, {
        headers: { "x-goog-api-key": deps.config.apiKey },
        signal: AbortSignal.timeout(5_000),
      });
      reachable = resp.ok;
      pingMs = Date.now() - t0;
    } catch { /* unreachable */ }

    const stats = deps.registry.recentFailureStats(20);
    const verdict =
      !reachable ? "API unreachable — network or key problem."
      : stats.overloaded >= 2 ? `Likely overloaded: ${stats.overloaded} of the last ${stats.total} finished jobs failed with overload/quota errors. Background jobs auto-retry.`
      : stats.failed > 0 ? `Mostly healthy: ${stats.failed}/${stats.total} recent jobs failed (last: ${stats.lastError?.kind}).`
      : "Healthy: API reachable, no recent failures.";

    let deepProbe: Record<string, unknown> | undefined;
    if (params.deep) {
      const model = IMAGE_MODELS["nano-banana-2-lite"].id;
      const est = estimateCost({ kind: "image", model, resolution: "1K" });
      const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
      if (!budget.ok) return errorResult(budget.message);
      const t0 = Date.now();
      const r = await generateImageContent(deps, { prompt: "A green circle on white." }, { model, resolution: "1K" });
      deepProbe = {
        passed: r.success,
        latency_ms: Date.now() - t0,
        cost: formatCost(est, deps.config),
        ...(r.success ? {} : { error: r.error }),
      };
      const job = await deps.registry.create({ kind: "image-bg", model, prompt: "[health probe]", estimatedCost: est });
      await deps.registry.update(job.id, { state: r.success ? "complete" : "failed", error: r.error });
    }

    const pending = deps.registry.incomplete();
    const spend = deps.registry.spendSummary();
    return {
      content: [jsonBlock({
        verdict,
        api_reachable: reachable,
        ping_ms: pingMs,
        recent_jobs: { finished: stats.total, failed: stats.failed, overload_or_quota: stats.overloaded },
        in_flight: pending.map((j) => ({ job_id: j.id, kind: j.kind, state: j.state, since: j.created })),
        // Labeled _utc: the registry buckets "today" by UTC day, not the caller's local day (IST is UTC+5:30).
        spend: {
          today_utc: formatCost(spend.todayUsd, deps.config), total: formatCost(spend.totalUsd, deps.config),
          failed_not_billed: formatCost(spend.failedUsd, deps.config), jobs_recorded: spend.jobs,
          ...(spend.failedUsd > 0 ? { spend_note: "Failed/rejected jobs are excluded from spend (Google does not bill 400s)." } : {}),
        },
        ffmpeg_poster_frames: ffmpegAvailable(),
        deep_probe: deepProbe,
      })],
    };
  });
}
