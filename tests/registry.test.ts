import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { JobRegistry, failureStats } from "../src/core/jobs/registry.js";

let dir: string;
let storage: LocalDiskStorage;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmm-reg-"));
  storage = new LocalDiskStorage(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("JobRegistry", () => {
  it("creates jobs with ids and persists across reload", async () => {
    const reg = await JobRegistry.load(storage);
    const job = await reg.create({ kind: "video-veo", model: "veo-3.1-generate-preview", prompt: "p", estimatedCost: 3.2 });
    expect(job.id).toMatch(/^job_/);
    expect(job.state).toBe("pending");
    const reg2 = await JobRegistry.load(storage);
    expect(reg2.get(job.id)?.prompt).toBe("p");
  });
  it("updates state and rejects unknown ids", async () => {
    const reg = await JobRegistry.load(storage);
    const job = await reg.create({ kind: "image-bg", model: "m", prompt: "p", estimatedCost: 0.05 });
    const updated = await reg.update(job.id, { state: "complete", outputs: ["/x.png"] });
    expect(updated.state).toBe("complete");
    expect(updated.outputs).toEqual(["/x.png"]);
    await expect(reg.update("job_missing", { state: "failed" })).rejects.toThrow(/not found/i);
  });
  it("lists newest first with state filter and limit", async () => {
    const reg = await JobRegistry.load(storage);
    const a = await reg.create({ kind: "image-bg", model: "m", prompt: "a", estimatedCost: 0 });
    await new Promise((r) => setTimeout(r, 5)); // ensure distinct created timestamps
    await reg.create({ kind: "music", model: "m", prompt: "b", estimatedCost: 0 });
    await reg.update(a.id, { state: "complete" });
    expect(reg.list({ state: "complete" })).toHaveLength(1);
    expect(reg.list({ limit: 1 })).toHaveLength(1);
    expect(reg.list({})[0].prompt).toBe("b"); // newest first
  });
  it("reports incomplete jobs for resume", async () => {
    const reg = await JobRegistry.load(storage);
    const a = await reg.create({ kind: "video-veo", model: "m", prompt: "a", estimatedCost: 1 });
    await reg.update(a.id, { state: "running", remoteRef: "operations/op1" });
    const b = await reg.create({ kind: "image-bg", model: "m", prompt: "b", estimatedCost: 0.05 });
    await reg.update(b.id, { state: "complete" });
    const inc = reg.incomplete();
    expect(inc).toHaveLength(1);
    expect(inc[0].remoteRef).toBe("operations/op1");
  });
  it("sums spend for today vs total", async () => {
    const reg = await JobRegistry.load(storage);
    await reg.create({ kind: "image-bg", model: "m", prompt: "now", estimatedCost: 0.05 });
    const old = await reg.create({ kind: "image-bg", model: "m", prompt: "old", estimatedCost: 0.1 });
    await reg.update(old.id, { created: "2020-01-01T00:00:00.000Z" });
    const s = reg.spendSummary();
    expect(s.todayUsd).toBeCloseTo(0.05);
    expect(s.totalUsd).toBeCloseTo(0.15);
  });
  it("lastError reflects the most recent failure, not the newest job", async () => {
    const reg = await JobRegistry.load(storage);
    const oldJob = await reg.create({ kind: "video-veo", model: "m", prompt: "old-created", estimatedCost: 0 });
    await reg.update(oldJob.id, { created: "2020-01-01T00:00:00.000Z" });
    const newJob = await reg.create({ kind: "image-bg", model: "m", prompt: "new-created", estimatedCost: 0 });
    await reg.update(newJob.id, { state: "failed", error: { kind: "network", message: "Y failed first", guidance: "" } });
    await new Promise((r) => setTimeout(r, 5));
    await reg.update(oldJob.id, { state: "failed", error: { kind: "overloaded", message: "X failed last", guidance: "" } });
    expect(failureStats(reg.list({ limit: 20 })).lastError?.message).toBe("X failed last");
  });
  it("survives concurrent updates to distinct jobs without losing any", async () => {
    const reg = await JobRegistry.load(storage);
    const jobs = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      reg.create({ kind: "image-bg", model: "m", prompt: `j${i}`, estimatedCost: 0.01 })));
    await Promise.all(jobs.map((j) => reg.update(j.id, { state: "complete", outputs: [`/${j.id}.png`] })));
    const reloaded = await JobRegistry.load(storage);
    for (const j of jobs) {
      expect(reloaded.get(j.id)?.state).toBe("complete");
      expect(reloaded.get(j.id)?.outputs).toEqual([`/${j.id}.png`]);
    }
    expect(reloaded.spendSummary().totalUsd).toBeCloseTo(0.1);
  });
  it("spend ledger excludes failed jobs and reports them separately", async () => {
    const reg = await JobRegistry.load(storage);
    const ok = await reg.create({ kind: "image-bg", model: "m", prompt: "ok", estimatedCost: 0.05 });
    await reg.update(ok.id, { state: "complete" });
    const bad = await reg.create({ kind: "video-veo", model: "m", prompt: "bad", estimatedCost: 1.0 });
    await reg.update(bad.id, { state: "failed", error: { kind: "invalid_input", message: "400", guidance: "" } });
    const running = await reg.create({ kind: "image-bg", model: "m", prompt: "run", estimatedCost: 0.1 });
    await reg.update(running.id, { state: "running" });
    const s = reg.spendSummary();
    expect(s.totalUsd).toBeCloseTo(0.15);   // complete + running, NOT the failed 1.0
    expect(s.failedUsd).toBeCloseTo(1.0);
    expect(s.todayUsd).toBeCloseTo(0.15);
  });
  it("computes recent failure stats", async () => {
    const reg = await JobRegistry.load(storage);
    for (let i = 0; i < 3; i++) {
      const j = await reg.create({ kind: "image-bg", model: "m", prompt: `p${i}`, estimatedCost: 0 });
      await reg.update(j.id, i === 0
        ? { state: "complete" }
        : { state: "failed", error: { kind: "overloaded", message: "503", guidance: "" } });
    }
    const stats = failureStats(reg.list({ limit: 20 }));
    expect(stats.total).toBe(3);
    expect(stats.failed).toBe(2);
    expect(stats.overloaded).toBe(2);
  });
});
