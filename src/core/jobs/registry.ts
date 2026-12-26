import type { ClassifiedError, JobKind, JobRecord, JobState, JobStore } from "../../types.js";
import type { StateFiles } from "../storage/types.js";

const INCOMPLETE: ReadonlySet<JobState> = new Set(["pending", "running", "retrying"]);

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export class JobRegistry implements JobStore {
  private jobs: Map<string, JobRecord>;

  private constructor(private storage: StateFiles, jobs: JobRecord[]) {
    this.jobs = new Map(jobs.map((j) => [j.id, j]));
  }

  static async load(storage: StateFiles): Promise<JobRegistry> {
    const data = await storage.readState<JobRecord[]>("jobs.json");
    return new JobRegistry(storage, data ?? []);
  }

  // Atomicity note: safe under concurrent callers ONLY because writeStateAtomic's body is fully synchronous (run-to-completion). If storage ever goes async internally, add a persist queue/mutex here.
  private async persist(): Promise<void> {
    await this.storage.writeStateAtomic("jobs.json", [...this.jobs.values()]);
  }

  async create(input: { kind: JobKind; model: string; prompt: string; estimatedCost: number; meta?: Record<string, unknown> }): Promise<JobRecord> {
    const now = new Date().toISOString();
    const job: JobRecord = {
      id: newId("job"),
      kind: input.kind,
      state: "pending",
      model: input.model,
      prompt: input.prompt,
      attempts: 0,
      estimatedCost: input.estimatedCost,
      created: now,
      updated: now,
      outputs: [],
      meta: input.meta,
    };
    this.jobs.set(job.id, job);
    await this.persist();
    return job;
  }

  async update(id: string, patch: Partial<JobRecord>): Promise<JobRecord> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Job not found: ${id}`);
    const next = { ...job, ...patch, updated: new Date().toISOString() };
    this.jobs.set(id, next);
    await this.persist();
    return next;
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  list(opts: { state?: JobState; limit?: number } = {}): JobRecord[] {
    let all = [...this.jobs.values()].sort((a, b) => b.created.localeCompare(a.created));
    if (opts.state) all = all.filter((j) => j.state === opts.state);
    return all.slice(0, opts.limit ?? 50);
  }

  incomplete(): JobRecord[] {
    return [...this.jobs.values()].filter((j) => INCOMPLETE.has(j.state));
  }

  spendSummary(): { todayUsd: number; totalUsd: number; failedUsd: number; jobs: number } {
    const today = new Date().toISOString().slice(0, 10);
    let todayUsd = 0, totalUsd = 0, failedUsd = 0;
    for (const j of this.jobs.values()) {
      if (j.state === "failed") { failedUsd += j.estimatedCost; continue; } // 400s/failures aren't billed — don't count them as spend
      totalUsd += j.estimatedCost;
      if (j.created.slice(0, 10) === today) todayUsd += j.estimatedCost;
    }
    return { todayUsd, totalUsd, failedUsd, jobs: this.jobs.size };
  }
}

/** Failures among the most recent finished jobs. */
export function failureStats(recentJobs: JobRecord[]): { total: number; failed: number; overloaded: number; lastError?: ClassifiedError } {
  const recent = recentJobs.filter((j) => j.state === "complete" || j.state === "failed");
  const failed = recent.filter((j) => j.state === "failed");
  // "What just went wrong" = most recently UPDATED failure — a retried old job can fail after newer jobs, so created-desc order is wrong here.
  const lastFailure = [...failed].sort((a, b) => b.updated.localeCompare(a.updated))[0];
  return {
    total: recent.length,
    failed: failed.length,
    overloaded: failed.filter((j) => j.error?.kind === "overloaded" || j.error?.kind === "quota").length,
    lastError: lastFailure?.error,
  };
}
