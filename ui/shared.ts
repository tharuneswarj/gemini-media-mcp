/** What the result card and the image editor share: the host connection, file loading, small DOM helpers. */
import { App } from "@modelcontextprotocol/ext-apps";
import type { CardFile, CardJob } from "../src/tools/card.js";

const CHUNKS = [500 * 1024, 90 * 1024]; // some hosts cap a tool result near 150,000 characters

export const app = new App({ name: "media-card", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const loaded = new Map<string, Promise<Blob>>();

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "", label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

export const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;

async function readChunks(jobId: string, index: number, file: CardFile, chunk: number, onProgress: (share: number) => void): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  while (offset < file.size) {
    const r = await app.callServerTool({ name: "media_card_file", arguments: { job_id: jobId, index, offset, length: chunk } });
    const data = (r.structuredContent as { data?: string } | undefined)?.data;
    if (r.isError || !data) throw new Error("The file could not be read.");
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    parts.push(bytes);
    offset += bytes.length;
    onProgress(offset / file.size);
  }
  return new Blob(parts, { type: file.mimeType });
}

export function load(jobId: string, index: number, file: CardFile, onProgress: (share: number) => void): Promise<Blob> {
  const key = `${jobId}/${index}`;
  let blob = loaded.get(key);
  if (!blob) {
    blob = readChunks(jobId, index, file, CHUNKS[0], onProgress).catch(() => readChunks(jobId, index, file, CHUNKS[1], onProgress));
    blob.catch(() => loaded.delete(key));
    loaded.set(key, blob);
  }
  return blob;
}

/** The current state of each job, or an error the caller counts. */
export async function readJobs(jobIds: string[]): Promise<CardJob[]> {
  const r = await app.callServerTool({ name: "media_card_state", arguments: { job_ids: jobIds } });
  const jobs = (r.structuredContent as { jobs?: CardJob[] } | undefined)?.jobs;
  if (r.isError || !jobs) throw new Error("no state");
  return jobs;
}

export const POLL_MS = 4_000;
export const MAX_POLL_FAILURES = 5;
export const finished = (job: CardJob) => job.state === "complete" || job.state === "failed";
export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
