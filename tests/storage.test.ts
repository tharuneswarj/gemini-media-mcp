import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";

let dir: string;
let storage: LocalDiskStorage;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmm-test-"));
  storage = new LocalDiskStorage(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const png = Buffer.from("89504e470d0a1a0a", "hex");

describe("LocalDiskStorage", () => {
  it("saves media into kind subfolders with prefixed timestamped names", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "logo" });
    expect(saved.filePath).toContain(path.join(dir, "images"));
    expect(saved.filename).toMatch(/^logo_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}(_opt\d+)?\.png$/);
    expect(fs.existsSync(saved.filePath)).toBe(true);
    expect(saved.url).toBeNull();
  });
  it("honors absolute output_dir override without subfoldering", async () => {
    const override = path.join(dir, "project-x");
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "hero", outputDir: override });
    expect(path.dirname(saved.filePath)).toBe(override);
  });
  it("suffixes variants with _optN", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "v", index: 2 });
    expect(saved.filename).toContain("_opt3"); // index is 0-based
  });
  it("never overwrites on rapid same-prefix saves (collision-safe)", async () => {
    const paths: string[] = [];
    for (let i = 0; i < 5; i++) {
      const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "burst" });
      paths.push(saved.filePath);
    }
    expect(new Set(paths).size).toBe(5);
    for (const p of paths) expect(fs.existsSync(p)).toBe(true);
  });
  it("writes and reads sidecars next to the media file", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "sc" });
    const sidecar = { prompt: "a red fox", model: "m", params: { aspect_ratio: "1:1" }, estimated_cost: 0.05, created: new Date().toISOString() };
    await storage.writeSidecar(saved.filePath, sidecar);
    const read = await storage.readSidecar(saved.filePath);
    expect(read?.prompt).toBe("a red fox");
    expect(fs.existsSync(saved.filePath.replace(/\.png$/, ".json"))).toBe(true);
  });
  it("sidecars for extension-less paths go to <path>.json without clobbering the media file", async () => {
    const bare = path.join(dir, "noext");
    fs.writeFileSync(bare, png);
    const sidecar = { prompt: "bare path", model: "m", params: {}, estimated_cost: 0, created: new Date().toISOString() };
    await storage.writeSidecar(bare, sidecar);
    expect(fs.existsSync(`${bare}.json`)).toBe(true);
    expect(fs.readFileSync(bare)).toEqual(png); // media file untouched
    const read = await storage.readSidecar(bare);
    expect(read?.prompt).toBe("bare path");
  });
  it("round-trips state files atomically", async () => {
    await storage.writeStateAtomic("jobs.json", { a: 1 });
    expect(await storage.readState("jobs.json")).toEqual({ a: 1 });
    expect(await storage.readState("missing.json")).toBeNull();
    expect(fs.readdirSync(path.join(dir, ".state")).some((f) => f.endsWith(".tmp"))).toBe(false);
  });
  it("lists media newest-first with sidecar snippets and kind filter", async () => {
    const a = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "one" });
    await storage.writeSidecar(a.filePath, { prompt: "wolf howling at the moon over a ridge", model: "m", params: {}, estimated_cost: 0, created: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, 10));
    await storage.saveMedia({ bytes: png, mimeType: "video/mp4", kind: "video", prefix: "clip" });
    const images = await storage.listMedia({ type: "image", limit: 10 });
    expect(images).toHaveLength(1);
    expect(images[0].promptSnippet).toContain("wolf");
    const all = await storage.listMedia({ type: "all", limit: 10 });
    expect(all).toHaveLength(2);
  });
  it("reads files back as base64 with mime detection", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "rb" });
    const read = await storage.readFileAsBase64(saved.filePath);
    expect(read?.mimeType).toBe("image/png");
    expect(read?.base64Data).toBe(png.toString("base64"));
    expect(await storage.readFileAsBase64(path.join(dir, "nope.png"))).toBeNull();
  });
  it("reads JSON files that have a UTF-8 BOM (hand-authored brands.json)", async () => {
    const kits = { "tiny-leaves": { style_prefix: "Soft light." } };
    fs.writeFileSync(path.join(dir, "brands.json"), "﻿" + JSON.stringify(kits));
    expect(await storage.readRootJson("brands.json")).toEqual(kits);
  });
  it("loads reference folders newest-first with a cap, and lists folders", async () => {
    const refDir = path.join(dir, "references", "mascot");
    fs.mkdirSync(refDir, { recursive: true });
    for (const name of ["a.png", "b.png", "c.png"]) fs.writeFileSync(path.join(refDir, name), png);
    const loaded = await storage.loadReferenceImages(refDir, 2);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].mimeType).toBe("image/png");
    const folders = await storage.listReferenceFolders();
    expect(folders).toEqual([{ name: "mascot", path: refDir, imageCount: 3 }]);
    expect(await storage.loadReferenceImages(path.join(dir, "missing"), 5)).toEqual([]);
  });
});
