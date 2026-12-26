import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/server.js";
import { LocalRunner } from "../src/core/jobs/local-runner.js";
import { JobRegistry } from "../src/core/jobs/registry.js";
import { SessionStore } from "../src/core/sessions.js";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import type { CardJob } from "../src/tools/card.js";
import type { Deps } from "../src/types.js";

const PNG = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
let dir: string, deps: Deps, client: Client, photo: string;
const create = vi.fn();
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "editor-"));
  create.mockReset().mockResolvedValue({ id: "i1", output_image: { data: PNG, mime_type: "image/png" }, steps: [{ type: "model_output", content: [{ type: "image", data: PNG, mime_type: "image/png" }] }] });
  const storage = new LocalDiskStorage(dir);
  deps = {
    config: { apiKey: "K", costConfirmThresholdUsd: 0.01, inrRate: null, retryMaxAttempts: 1, mediaDir: dir },
    storage, runner: new LocalRunner(), cardHtml: () => "", registry: await JobRegistry.load(storage), sessions: await SessionStore.load(storage), ai: { interactions: { create } }, brands: {},
  } as unknown as Deps;
  client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([buildServer(deps).connect(a), client.connect(b)]);
  photo = join(dir, "photo.jpg");
  await writeFile(photo, "photo");
});

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
  return { error: r.isError ? r.content[0].text : undefined, json: () => JSON.parse(r.content[0].text) };
};
const open = async () => (await call("media_open_editor", { image_path: photo })).json().job_id as string;
const done = (id: string) => vi.waitFor(async () => { const j = await deps.registry.get(id); expect(j?.state).toBe("complete"); return j!; });
const sent = () => create.mock.calls[0][0] as Record<string, any>;

describe("image editor", () => {
  it("opens a local image for free, with a price per size", async () => {
    const id = await open();
    const [job] = ((await client.callTool({ name: "media_card_state", arguments: { job_ids: [id] } })).structuredContent as { jobs: CardJob[] }).jobs;
    expect(job).toMatchObject({ state: "complete", kind: "image", prompt: "photo.jpg", cost: "", editor: { prices: { "1K": "$0.034", "2K": "$0.050", "4K": "$0.11" } } });
    expect(job.variants).toBeUndefined();
    expect((await deps.registry.spendSummary()).totalUsd).toBe(0);
    expect(create).not.toHaveBeenCalled();
  });
  it("refuses files that aren't images", async () => {
    const file = join(dir, "notes.txt");
    await writeFile(file, "x");
    expect((await call("media_open_editor", { image_path: file })).error).toContain("PNG, JPEG and WebP");
  });
  it("sends a painted area as a hard mask, and leaves the original alone", async () => {
    const id = await open();
    const job = await done((await call("media_card_edit", { job_id: id, index: 0, instruction: "make it a lamp", mask: PNG, resolution: "1K" })).json().job_id);
    expect(sent().input.slice(0, 2)).toEqual([
      { type: "image", mime_type: "image/jpeg", data: Buffer.from("photo").toString("base64"), annotations: [{ type: "image_metadata", reference_type: "base_image" }] },
      { type: "image", mime_type: "image/png", data: PNG, annotations: [{ type: "image_metadata", reference_type: "mask" }] },
    ]);
    expect(sent().input[2].text).toContain("make it a lamp");
    expect(job).toMatchObject({ prompt: "make it a lamp", estimatedCost: 0.0336, meta: { params: { source_images: [photo] } } });
    expect(job.outputs[0]).not.toBe(photo);
    expect(await readFile(photo, "utf8")).toBe("photo");
  });
  it("removes a background as a transparent PNG and reshapes without marks", async () => {
    const id = await open();
    const job = await done((await call("media_card_edit", { job_id: id, index: 0, remove_background: true, aspect_ratio: "9:16", resolution: "2K" })).json().job_id);
    expect(sent().response_format).toEqual({ type: "image", aspect_ratio: "9:16", image_size: "2K", background: "transparent", mime_type: "image/png" });
    expect(job.prompt).toBe("Remove the background, Reshape to 9:16");
  });
  it("starts nothing when there is nothing to do or the marks have no instruction", async () => {
    const id = await open();
    expect((await call("media_card_edit", { job_id: id, index: 0, resolution: "1K" })).error).toContain("Nothing to change");
    expect((await call("media_card_edit", { job_id: id, index: 0, resolution: "1K", mask: PNG })).error).toContain("marked area");
    expect((await call("media_card_edit", { job_id: "nope", index: 0, resolution: "1K", instruction: "x" })).error).toContain("moved or deleted");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("transparent background option", () => {
  it("asks for a transparent PNG from Nano Banana 3", async () => {
    const r = (await call("media_generate_image", { prompt: "a mascot", background: "transparent", confirm_cost: true })).json();
    expect(sent().model).toBe("gemini-nano-banana-3");
    expect(sent().response_format).toMatchObject({ background: "transparent", mime_type: "image/png" });
    expect((await deps.storage.readSidecar(r.files[0].filePath))?.params.background).toBe("transparent");
  });
  it("rejects models that can't do it before spending", async () => {
    expect((await call("media_generate_image", { prompt: "a mascot", background: "transparent", model: "nano-banana-pro", confirm_cost: true })).error).toContain("nano-banana-3");
    expect(create).not.toHaveBeenCalled();
  });
});
