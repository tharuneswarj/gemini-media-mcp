import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";
import { LocalRunner } from "../src/core/jobs/local-runner.js";
import { JobRegistry } from "../src/core/jobs/registry.js";
import { SessionStore } from "../src/core/sessions.js";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import type { CardJob } from "../src/tools/card.js";
import type { Deps, JobKind } from "../src/types.js";

let dir: string, deps: Deps, client: Client;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "card-"));
  const storage = new LocalDiskStorage(dir);
  deps = {
    config: { apiKey: "K", costConfirmThresholdUsd: 100, inrRate: null, retryMaxAttempts: 1, mediaDir: dir },
    storage, runner: new LocalRunner(), cardHtml: () => "", registry: await JobRegistry.load(storage), sessions: await SessionStore.load(storage), ai: {}, brands: {},
  } as unknown as Deps;
  client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([buildServer(deps).connect(a), client.connect(b)]);
});

async function finished(kind: JobKind, model: string, name: string, params: Record<string, unknown>, bytes = "0123456789") {
  const file = join(dir, name);
  await writeFile(file, bytes);
  const job = await deps.registry.create({ kind, model, prompt: "a boat", estimatedCost: 0.1, meta: { params } });
  await deps.registry.update(job.id, { state: "complete", outputs: [file] });
  return { id: job.id, file };
}
const state = async (...job_ids: string[]) =>
  ((await client.callTool({ name: "media_card_state", arguments: { job_ids } })).structuredContent as { jobs: CardJob[] }).jobs;

describe("result card", () => {
  it("is attached to the generating tools, and its own tools are hidden from the model", async () => {
    const { tools } = await client.listTools();
    const ui = (name: string) => tools.find((t) => t.name === name)?._meta?.ui as { resourceUri?: string; visibility?: string[] } | undefined;
    for (const name of ["media_generate_image", "media_generate_variants", "media_extend_video", "media_generate_speech"]) expect(ui(name)?.resourceUri).toBe("ui://media-mcp/card.html");
    expect(ui("media_get_job")).toBeUndefined();
    const visible = tools.filter((t) => !(t._meta?.ui as { visibility?: string[] } | undefined)?.visibility);
    expect(visible).toHaveLength(19);
  });
  it("prices each extension and stops at 30 seconds", async () => {
    const a = await finished("video-omni", "gemini-omni-1.2-flash", "a.mp4", { total_seconds: 8, resolution: "720p" });
    const b = await finished("video-omni", "gemini-omni-1.2-flash", "b.mp4", { total_seconds: 25, resolution: "720p" });
    const [ja, jb] = await state(a.id, b.id);
    expect(ja.extend?.map((x) => x.label)).toEqual(["+3s · $0.21", "+5s · $0.35", "+10s · $0.70"]);
    expect(ja.extend?.[1].message).toContain(a.file);
    expect(jb.extend).toHaveLength(2);
  });
  it("offers variants only for images made from a prompt alone", async () => {
    const a = await finished("image-bg", "gemini-nano-banana-3", "a.png", { resolution: "1K" });
    const b = await finished("image-bg", "gemini-nano-banana-3", "b.png", { source_images: ["x.png"] });
    const [ja, jb] = await state(a.id, b.id);
    expect(ja.variants?.label).toBe("3 variants · $0.10");
    expect(jb.variants).toBeUndefined();
    expect(jb.edit?.context).toContain(b.file);
  });
  it("reads a file in pieces, and says so when it is gone", async () => {
    const { id, file } = await finished("music", "lyria-4", "a.mp3", {});
    const read = (offset: number, length: number) => client.callTool({ name: "media_card_file", arguments: { job_id: id, index: 0, offset, length } });
    const part = (await read(8, 100)).structuredContent as { data: string; size: number };
    expect([Buffer.from(part.data, "base64").toString(), part.size]).toEqual(["89", 10]);
    await rm(file);
    expect((await read(0, 5)).isError).toBe(true);
    expect((await state(id))[0].error).toBe("The file has been moved or deleted.");
  });
});
