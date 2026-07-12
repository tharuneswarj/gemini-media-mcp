/**
 * gemini-media-mcp — Batch API for image generation at 50% of interactive pricing.
 *
 * Wire-format notes (confirmed against the installed @google/genai 2.11.0 .d.ts AND
 * https://ai.google.dev/gemini-api/docs/batch-mode, 2026-07-12):
 *  - `ai.batches.create({ model, src, config })`: `model` and `src` are TOP-LEVEL fields
 *    (not nested per-item). `src`'s type is `BatchJobSourceUnion = BatchJobSource |
 *    InlinedRequest[] | string` — passing a bare `InlinedRequest[]` (no `{inlinedRequests:
 *    [...]}` wrapper) is valid and is exactly what the docs' JS example does.
 *  - Each `InlinedRequest` is `{ contents?, config?, model?, metadata? }` — `contents`/`config`
 *    use the SAME shapes as `generateContent` (see images.ts buildConfig), so the
 *    imageConfig.aspectRatio/imageSize wire mapping (incl. toWireSize's "512px"→"512") is
 *    identical and reused from images.ts rather than duplicated here.
 *  - No `dest` is set: unset dest + inlined input → inlined output, landing at
 *    `batchJob.dest.inlinedResponses[]` (confirmed by both the .d.ts and the docs page).
 *  - State names: the .d.ts `JobState` enum has MORE members than the docs page lists.
 *    The docs only mention PENDING/RUNNING/SUCCEEDED/FAILED/CANCELLED/EXPIRED, but the
 *    installed SDK also defines JOB_STATE_QUEUED, JOB_STATE_CANCELLING, JOB_STATE_PAUSED,
 *    JOB_STATE_UPDATING, and — importantly — JOB_STATE_PARTIALLY_SUCCEEDED (a terminal
 *    state where SOME inlined requests failed but others succeeded). That state is treated
 *    as both "done" and "succeeded" here: extractBatchImages() already reports per-item
 *    errors for any failed entries, so a partial success still saves whatever came back
 *    instead of the poller spinning until BATCH_POLL_DEADLINE_MS with nothing to show.
 *  - 50% off + "~24h target, usually much quicker" + inline-request total size <20MB are
 *    all docs-confirmed; there's no SDK-enforced per-batch request COUNT limit, so the
 *    100-prompt cap in tools/batch.ts is our own conservative ceiling, not an API one.
 */
import { JobState } from "@google/genai";
import type { BatchJob, GoogleGenAI, InlinedRequest } from "@google/genai";
import type { MediaBlob } from "../../types.js";
import { toWireSize } from "./images.js";

export interface BatchItem {
  prompt: string;
  aspectRatio?: string;
  resolution?: string; // internal: "512px" | "1K" | "2K" | "4K"
}

export async function submitImageBatch(
  ai: GoogleGenAI, model: string, items: BatchItem[], displayName: string
): Promise<{ name: string }> {
  const src: InlinedRequest[] = items.map((it) => ({
    contents: [{ role: "user", parts: [{ text: it.prompt }] }],
    config: {
      responseModalities: ["TEXT", "IMAGE"],
      ...(it.aspectRatio || it.resolution
        ? {
            imageConfig: {
              ...(it.aspectRatio ? { aspectRatio: it.aspectRatio } : {}),
              ...(it.resolution ? { imageSize: toWireSize(it.resolution) } : {}),
            },
          }
        : {}),
    },
  }));
  const job = await ai.batches.create({ model, src, config: { displayName } });
  if (!job.name) throw new Error("Batch API returned no job name.");
  return { name: job.name };
}

export interface BatchStatus {
  state: string; // JOB_STATE_PENDING | RUNNING | SUCCEEDED | FAILED | CANCELLED | EXPIRED | PARTIALLY_SUCCEEDED | ...
  done: boolean;
  succeeded: boolean;
  raw: BatchJob;
}

// Terminal states. PARTIALLY_SUCCEEDED is terminal too — some inlined requests failed but
// others didn't, so we're done polling either way (see file header).
const DONE_STATES: ReadonlySet<JobState> = new Set([
  JobState.JOB_STATE_SUCCEEDED,
  JobState.JOB_STATE_PARTIALLY_SUCCEEDED,
  JobState.JOB_STATE_FAILED,
  JobState.JOB_STATE_CANCELLED,
  JobState.JOB_STATE_EXPIRED,
]);
const SUCCEEDED_STATES: ReadonlySet<JobState> = new Set([
  JobState.JOB_STATE_SUCCEEDED,
  JobState.JOB_STATE_PARTIALLY_SUCCEEDED,
]);

export async function getBatchStatus(ai: GoogleGenAI, name: string): Promise<BatchStatus> {
  const raw = await ai.batches.get({ name });
  const state = raw.state;
  return {
    state: state ?? "JOB_STATE_UNSPECIFIED",
    done: state !== undefined && DONE_STATES.has(state),
    succeeded: state !== undefined && SUCCEEDED_STATES.has(state),
    raw,
  };
}

/** Pull per-item images out of a succeeded (or partially-succeeded) batch's inlined responses. */
export function extractBatchImages(raw: BatchJob): Array<{ index: number; media: MediaBlob[]; error?: string }> {
  const responses = raw.dest?.inlinedResponses ?? [];
  return responses.map((entry, index) => {
    if (entry.error) return { index, media: [], error: entry.error.message ?? JSON.stringify(entry.error) };
    const media: MediaBlob[] = [];
    for (const part of entry.response?.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) media.push({ base64Data: part.inlineData.data, mimeType: part.inlineData.mimeType ?? "image/png" });
    }
    return { index, media, error: media.length ? undefined : "No image in batch response (possibly filtered)." };
  });
}
