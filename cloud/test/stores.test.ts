import { describe, expect, it } from "vitest";
import { CloudJobs } from "../src/stores.js";

/** A database that answers every query with the same rows. */
const dbWith = (...jobs: object[]) => {
  const rows = jobs.map((j) => ({ data: JSON.stringify(j) }));
  const statement = { bind: () => statement, first: async () => rows[0], all: async () => ({ results: rows }) };
  return { prepare: () => statement } as unknown as D1Database;
};
const job = (minutesAgo: number, extra: object = {}) => ({
  id: "job_1", kind: "image-bg", state: "running", created: new Date(Date.now() - minutesAgo * 60_000).toISOString(), outputs: [], ...extra,
});

describe("cloud jobs", () => {
  it("reports a job that stopped without an answer as interrupted, so it no longer looks busy", async () => {
    const jobs = new CloudJobs(dbWith(job(60)), 5);
    expect(await jobs.get("job_1")).toMatchObject({ state: "failed", error: { kind: "interrupted" } });
    expect(await jobs.incomplete()).toEqual([]);
  });
  it("leaves recent jobs and batches waiting on Google alone", async () => {
    expect(await new CloudJobs(dbWith(job(20)), 5).incomplete()).toHaveLength(1);
    expect(await new CloudJobs(dbWith(job(600, { kind: "batch", remoteRef: "batches/1" })), 5).incomplete()).toHaveLength(1);
  });
});
