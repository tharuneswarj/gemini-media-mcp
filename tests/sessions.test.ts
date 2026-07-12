import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { SessionStore } from "../src/core/sessions.js";

let dir: string;
let storage: LocalDiskStorage;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmm-ses-"));
  storage = new LocalDiskStorage(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("SessionStore", () => {
  it("creates, persists, and updates sessions", async () => {
    const store = await SessionStore.load(storage);
    const s = await store.create({ model: "gemini-3.1-flash-image", mediaKind: "image", lastInteractionId: "ix_1", lastOutputPath: "/a.png" });
    expect(s.sessionId).toMatch(/^ses_/);
    await store.update(s.sessionId, { lastInteractionId: "ix_2", lastOutputPath: "/b.png" });
    const store2 = await SessionStore.load(storage);
    expect(store2.get(s.sessionId)?.lastInteractionId).toBe("ix_2");
    expect(store2.get("ses_missing")).toBeUndefined();
  });
  it("rejects updates to unknown sessions", async () => {
    const store = await SessionStore.load(storage);
    await expect(store.update("ses_missing", { lastInteractionId: "x" })).rejects.toThrow(/not found/i);
  });
});
