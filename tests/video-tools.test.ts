import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { LocalRunner } from "../src/core/jobs/local-runner.js";
import { JobRegistry } from "../src/core/jobs/registry.js";
import { SessionStore } from "../src/core/sessions.js";
import { registerVideoTools } from "../src/tools/video.js";
import type { Deps } from "../src/types.js";

const VIDEO = { output_video: { data: Buffer.from("mp4").toString("base64"), mime_type: "video/mp4" } };
type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "media-"));
  const storage = new LocalDiskStorage(dir);
  let n = 0;
  const create = vi.fn(async (_b: Record<string, any>): Promise<unknown> => ({ id: `ix${++n}`, ...VIDEO }));
  const upload = vi.fn(async () => ({ name: "files/1", uri: "files://1", state: "ACTIVE", mimeType: "video/mp4" }));
  const deps = {
    config: { apiKey: "K", costConfirmThresholdUsd: 100, inrRate: null, retryMaxAttempts: 1, mediaDir: dir },
    storage, runner: new LocalRunner(), cardHtml: () => "", registry: await JobRegistry.load(storage), sessions: await SessionStore.load(storage),
    ai: { interactions: { create }, files: { upload, get: upload } }, brands: {},
  } as unknown as Deps;
  const tools: Record<string, Handler> = {};
  registerVideoTools({ registerTool: (name: string, _c: unknown, h: Handler) => { tools[name] = h; } } as never, deps);
  /** Run a tool and wait for its job, returning the raw text and the finished job. */
  const run = async (name: string, args: Record<string, unknown>) => {
    const text = (await tools[name](args)).content[0].text;
    const id = /"job_id": "([^"]+)"/.exec(text)?.[1];
    if (!id) return { text, job: undefined };
    await vi.waitFor(async () => {
      const j = await deps.registry.get(id);
      expect(j?.state === "failed" || (j?.state === "complete" && (j.meta?.params as any)?.session) || (j?.meta as any)?.sessionId).toBeTruthy();
    });
    return { text, job: (await deps.registry.get(id))! };
  };
  const body = (i: number) => create.mock.calls[i][0];
  return { dir, deps, create, upload, run, body };
}
let t: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => { t = await setup(); });

describe("media_extend_video", () => {
  it("continues a clip from its file without uploading it, and tracks the total length", async () => {
    const first = await t.run("media_generate_video", { prompt: "a boat", duration_seconds: 10, resolution: "1080p" });
    const ext = await t.run("media_extend_video", { video_path: first.job!.outputs[0], prompt: "it sinks", duration_seconds: 5 });
    expect(t.body(1).previous_interaction_id).toBe("ix1");
    expect(t.body(1)).not.toHaveProperty("generation_config");
    expect(t.body(1).response_format).toMatchObject({ resolution: "1080p", duration: "5s" });
    expect(t.body(1).input.at(-1).text).toBe("Extend this video. it sinks");
    expect(t.upload).not.toHaveBeenCalled();
    expect(ext.job!.estimatedCost).toBeCloseTo(0.52);
    expect((await t.deps.storage.readSidecar(ext.job!.outputs[0]))?.params.total_seconds).toBe(15);
  });
  it("rejects going past 30s before any call", async () => {
    let path = (await t.run("media_generate_video", { prompt: "a", duration_seconds: 15 })).job!.outputs[0];
    path = (await t.run("media_extend_video", { video_path: path, prompt: "b", duration_seconds: 10 })).job!.outputs[0];
    const r = await t.run("media_extend_video", { video_path: path, prompt: "c", duration_seconds: 10 });
    expect(r.text).toContain("Use duration_seconds 5 or less");
    expect(t.create).toHaveBeenCalledTimes(2);
  });
  it("uploads a clip this server did not make", async () => {
    const p = join(t.dir, "own.mp4");
    await writeFile(p, "x");
    await t.run("media_extend_video", { video_path: p, prompt: "b" });
    expect(t.upload).toHaveBeenCalled();
    expect(t.body(0).input[0]).toMatchObject({ type: "video", uri: "files://1" });
  });
  it("uploads the local copy when the upstream session has expired", async () => {
    const first = await t.run("media_generate_video", { prompt: "a" });
    t.create.mockRejectedValueOnce(new Error("403 content expired"));
    const ext = await t.run("media_extend_video", { session_id: (first.job!.meta as any).sessionId, prompt: "b" });
    expect(ext.job!.state).toBe("complete");
    expect(t.body(2)).not.toHaveProperty("previous_interaction_id");
  });
});

describe("first and last frame", () => {
  it("sends both images in order, with no task", async () => {
    const [a, b] = [join(t.dir, "a.png"), join(t.dir, "b.png")];
    await writeFile(a, "A"); await writeFile(b, "B");
    await t.run("media_generate_video", { prompt: "dawn to dusk", first_frame: a, last_frame: b });
    expect(t.body(0).input.slice(0, 2).map((x: any) => Buffer.from(x.data, "base64").toString())).toEqual(["A", "B"]);
    expect(t.body(0)).not.toHaveProperty("generation_config");
  });
  it("rejects a last_frame alone or over 10s", async () => {
    expect((await t.run("media_generate_video", { prompt: "x", last_frame: "b.png" })).text).toContain("requires first_frame");
    expect((await t.run("media_generate_video", { prompt: "x", first_frame: "a.png", last_frame: "b.png", duration_seconds: 12 })).text).toContain("at most 10s");
    expect(t.create).not.toHaveBeenCalled();
  });
});
