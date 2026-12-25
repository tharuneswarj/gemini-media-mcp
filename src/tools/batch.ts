/**
 * gemini-media-mcp — batch image generation at 50% of interactive pricing (Batch API).
 *
 * Always async, like video (SPEC-consistent): the tool submits the batch, registers a job,
 * launches a background poller, and returns immediately. The poller checks once a minute
 * (BATCH_POLL_INTERVAL_MS) and gives up after BATCH_POLL_DEADLINE_MS (26h — the documented
 * target turnaround is ≤24h, so 26h is a safety margin, not a real expectation of lateness).
 * Resumable across restarts via job.remoteRef (the batch job's server-generated `name`),
 * re-attached on startup via the remote job name. See core/gemini/batch.ts for the verified wire
 * shapes (ai.batches.create/get, JobState enum, inlinedResponses location).
 * No unit tests for the API glue — smoke ("batch" section) verifies submission + a
 * recognizable state without waiting for completion (batches can take hours).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord } from "../types.js";
import { BATCH_POLL_DEADLINE_MS, BATCH_POLL_INTERVAL_MS, resolveModel, type ImageResolution, unsupportedResolution } from "../constants.js";
import { checkBudget, estimateCost, fitCountToBudget, formatCost } from "../core/cost.js";
import { classifyGeminiError, isRetryable } from "../core/errors.js";
import { extractBatchImages, getBatchStatus, submitImageBatch, type BatchItem, type BatchStatus } from "../core/gemini/batch.js";
import { errorResult, jsonBlock } from "./shared.js";

/** Background poller: check once a minute, save all images on success (or partial success —
 *  extractBatchImages already reports per-item errors for anything that failed). Resumable via remoteRef. */
export function runBatchJob(deps: Deps, job: JobRecord): void {
  void (async () => {
    try {
      const name = job.remoteRef;
      if (!name) throw new Error("Batch job has no remote name.");
      // Anchored to job CREATION, not poller start — a resumed poller after a restart
      // inherits the original 26h budget instead of getting a fresh one.
      const deadline = new Date(job.created).getTime() + BATCH_POLL_DEADLINE_MS;
      for (;;) {
        // Deliberately avoids "timeout"/"deadline" — those words would make
        // classifyGeminiError mislabel this permanent give-up as a retryable error.
        if (Date.now() > deadline) {
          throw new Error(`Batch job ${name} still not finished after 26 hours — giving up on this poller. Check the batch in AI Studio; re-submit if needed.`);
        }
        await new Promise((r) => setTimeout(r, BATCH_POLL_INTERVAL_MS));
        let status: BatchStatus;
        try {
          status = await getBatchStatus(deps.ai, name);
        } catch (err) {
          // A single 503/network blip across ~1,560 polls must not fail the job locally
          // while the paid batch completes upstream. The deadline still bounds total time.
          if (isRetryable(classifyGeminiError(err).kind)) {
            console.error(`[batch] ${job.id} poll failed (retryable), retrying next tick: ${err}`);
            continue;
          }
          throw err;
        }
        if (!status.done) continue;
        if (!status.succeeded) {
          throw new Error(`Batch ended in ${status.state}: ${status.raw.error?.message ?? "no detail"}`);
        }

        const meta = (job.meta ?? {}) as { prefix?: string; outputDir?: string; prompts?: string[] };
        const outputs: string[] = [];
        const failures: Array<{ index: number; error: string }> = [];
        for (const item of extractBatchImages(status.raw)) {
          if (!item.media.length) {
            failures.push({ index: item.index, error: item.error ?? "unknown" });
            console.error(`[batch] ${job.id} item ${item.index} failed: ${item.error}`);
            continue;
          }
          // Save EVERY image the item returned — multi-image per prompt is rare but real.
          for (let i = 0; i < item.media.length; i++) {
            const blob = item.media[i];
            const saved = await deps.storage.saveMedia({
              bytes: Buffer.from(blob.base64Data, "base64"),
              mimeType: blob.mimeType, kind: "image",
              prefix: `${meta.prefix ?? "batch"}-${String(item.index + 1).padStart(2, "0")}`,
              outputDir: meta.outputDir,
              index: item.media.length > 1 ? i : undefined,
            });
            await deps.storage.writeSidecar(saved.filePath, {
              prompt: meta.prompts?.[item.index] ?? job.prompt, model: job.model,
              params: { batch: true, batch_index: item.index },
              estimated_cost: job.estimatedCost / Math.max(1, meta.prompts?.length ?? 1),
              created: new Date().toISOString(), job_id: job.id,
            });
            outputs.push(saved.filePath);
          }
        }
        // Persist per-item failures so gemini_get_job can surface them (Task 14).
        const liveMeta = { ...deps.registry.get(job.id)?.meta, failures };
        if (outputs.length === 0) {
          await deps.registry.update(job.id, {
            state: "failed", meta: liveMeta,
            error: {
              kind: "unknown",
              message: "Batch finished but produced no images — all items failed or were filtered; see meta.failures.",
              guidance: "Check meta.failures for per-item errors; rephrase filtered prompts and re-submit.",
            },
          });
          return;
        }
        await deps.registry.update(job.id, { state: "complete", outputs, meta: liveMeta });
        console.error(`[batch] ${job.id} complete: ${outputs.length} images saved, ${failures.length} item(s) failed of ${meta.prompts?.length ?? "?"}.`);
        return;
      }
    } catch (err) {
      await deps.registry.update(job.id, { state: "failed", error: classifyGeminiError(err) });
    }
  })().catch((e) => console.error(`[background] ${job.id} runner crashed: ${e}`));
}

/** Startup resume: re-attach pollers to batch jobs (the batch job name survives a restart). */
export function resumeBatchJobs(deps: Deps): void {
  for (const job of deps.registry.incomplete()) {
    if (job.kind !== "batch") continue;
    if (job.remoteRef) {
      console.error(`[resume] re-attaching batch poller for ${job.id} (${job.remoteRef})`);
      runBatchJob(deps, job);
    } else {
      void deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted before batch submission completed.", guidance: "Re-submit the batch." },
      }).catch((e) => console.error(`[background] ${job.id} resume-mark-failed update failed: ${e}`));
    }
  }
}

export function registerBatchTools(server: McpServer, deps: Deps): void {
  server.registerTool("gemini_batch_generate", {
    title: "Batch Generate Images (50% off)",
    description: `Submit up to 100 image prompts as one Batch API job at HALF the per-image price. Target turnaround ≤24h, usually much faster (often minutes). Perfect for non-urgent volume: mascot template sets, carousel backgrounds, content-calendar batches.
Each prompt can be a plain string or {prompt, aspect_ratio}. max_budget trims the list from the END to fit. Results save as <prefix>-01, -02, … Poll gemini_get_job.`,
    inputSchema: z.object({
      prompts: z.array(z.union([
        z.string(),
        z.object({ prompt: z.string(), aspect_ratio: z.string().optional() }).strict(),
      ])).min(1).max(100),
      model: z.string().optional().describe("Default nano-banana-3. Lite is cheapest ($0.0168/image batched)."),
      resolution: z.enum(["512px", "1K", "2K", "4K"]).optional(),
      aspect_ratio: z.string().optional().describe("Default for items that don't set their own."),
      max_budget: z.number().positive().optional().describe("USD cap — prompt list is trimmed from the end to fit."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const model = resolveModel(params.model, "image");
    const badRes = unsupportedResolution(model, params.resolution);
    if (badRes) return errorResult(badRes);
    const unit = estimateCost({ kind: "image", model, resolution: params.resolution as ImageResolution | undefined, batch: true });
    let items: BatchItem[] = params.prompts.map((p) =>
      typeof p === "string"
        ? { prompt: p, aspectRatio: params.aspect_ratio, resolution: params.resolution }
        : { prompt: p.prompt, aspectRatio: p.aspect_ratio ?? params.aspect_ratio, resolution: params.resolution }
    );
    let trimNote: string | undefined;
    if (params.max_budget !== undefined) {
      // fitCountToBudget's epsilon guards the FP off-by-one (0.3/0.1 flooring to 2).
      const fit = fitCountToBudget(unit, items.length, params.max_budget);
      if (fit.count === 0) return errorResult(`max_budget $${params.max_budget} doesn't cover one batched image at ${formatCost(unit, deps.config)}.`);
      if (fit.count < items.length) {
        trimNote = fit.message;
        items = items.slice(0, fit.count); // trim from the END, keep the front of the list
      }
    }
    const total = unit * items.length;
    const budget = checkBudget(total, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    const job = await deps.registry.create({
      kind: "batch", model, prompt: `[batch of ${items.length}] ${items[0].prompt.slice(0, 80)}…`, estimatedCost: total,
      meta: { prefix: params.prefix ?? "batch", outputDir: params.output_dir, prompts: items.map((i) => i.prompt) },
    });
    let running: JobRecord;
    try {
      const { name } = await submitImageBatch(deps.ai, model, items, `gemini-media-mcp ${job.id}`);
      running = await deps.registry.update(job.id, { state: "running", remoteRef: name });
    } catch (err) {
      const classified = classifyGeminiError(err);
      await deps.registry.update(job.id, { state: "failed", error: classified });
      return errorResult(classified.message, classified.guidance);
    }
    runBatchJob(deps, running);
    return {
      content: [jsonBlock({
        status: "submitted",
        job_id: job.id,
        images: items.length,
        estimated_total_cost: total,
        estimated_cost_display: formatCost(total, deps.config),
        savings_vs_interactive: formatCost(total, deps.config) + " (50% off standard)",
        note: trimNote,
        tip: "Batches usually land within minutes to a few hours (≤24h worst case). Poll gemini_get_job.",
      })],
    };
  });
}
