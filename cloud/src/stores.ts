/** Jobs and refinement sessions in D1. */
import type { JobRecord, JobState, JobStore, SessionRecord, SessionStoreLike } from "../../src/types.js";
import { newId } from "../../src/core/jobs/registry.js";
import { INTERRUPTED, JobError, classifyGeminiError } from "../../src/core/errors.js";

const startOfDay = () => new Date().toISOString().slice(0, 10); // UTC, like the local version's "today"

/** Google doesn't charge for rejected requests. It may have charged for one whose connection dropped. */
const isBilled = (job: JobRecord) => job.state !== "failed" || job.error?.kind === "interrupted";

/** Longer than any run is allowed to take. */
const LONGEST_RUN_MS = 45 * 60_000;

/** Read a stored job. One that should have ended long ago was cut off without a trace; left as
 *  "running" it would look busy forever and block its session. Batches wait on Google instead. */
function readJob(data: string): JobRecord {
  const job = JSON.parse(data) as JobRecord;
  const ended = job.state === "complete" || job.state === "failed";
  if (ended || job.remoteRef || Date.now() - Date.parse(job.created) < LONGEST_RUN_MS) return job;
  return { ...job, state: "failed", error: classifyGeminiError(new Error(`${INTERRUPTED}: the job stopped without an answer`)) };
}

export class CloudJobs implements JobStore {
  constructor(private db: D1Database, private dailyCapUsd: number) {}

  async create(input: Parameters<JobStore["create"]>[0]): Promise<JobRecord> {
    const now = new Date().toISOString();
    const job: JobRecord = { id: newId("job"), state: "pending", attempts: 0, created: now, updated: now, outputs: [], ...input };
    // One statement, so parallel requests can't both squeeze under the cap.
    const { meta } = await this.db.prepare(
      `INSERT INTO jobs (id, created, state, cost, data) SELECT ?1, ?2, 'pending', ?3, ?4
       WHERE ?3 = 0 OR ?3 + (SELECT COALESCE(SUM(cost), 0) FROM jobs WHERE created >= ?5 AND billed = 1) <= ?6`
    ).bind(job.id, now, job.estimatedCost, JSON.stringify(job), startOfDay(), this.dailyCapUsd).run();
    if (!meta.changes) {
      const { todayUsd } = await this.spendSummary();
      throw new JobError({
        kind: "quota",
        message: `Daily spending cap reached: $${todayUsd.toFixed(2)} of $${this.dailyCapUsd.toFixed(2)} used today, and this needs $${job.estimatedCost.toFixed(2)}. Nothing was generated.`,
        guidance: "It resets at midnight UTC. To raise it, the owner changes DAILY_CAP_USD and deploys again.",
      });
    }
    return job;
  }

  async update(id: string, patch: Partial<JobRecord>): Promise<JobRecord> {
    const job = await this.get(id);
    if (!job) throw new Error(`Job not found: ${id}`);
    const next = { ...job, ...patch, updated: new Date().toISOString() };
    await this.db.prepare("UPDATE jobs SET state = ?, billed = ?, data = ? WHERE id = ?").bind(next.state, isBilled(next) ? 1 : 0, JSON.stringify(next), id).run();
    return next;
  }

  /** Take a waiting job, once. False means some run already started it, and may have paid for it. */
  async claim(id: string): Promise<boolean> {
    const { meta } = await this.db.prepare("UPDATE jobs SET state = 'running' WHERE id = ? AND state = 'pending'").bind(id).run();
    return meta.changes > 0;
  }

  async get(id: string): Promise<JobRecord | undefined> {
    const row = await this.db.prepare("SELECT data FROM jobs WHERE id = ?").bind(id).first<{ data: string }>();
    return row ? readJob(row.data) : undefined;
  }

  async list(opts: { state?: JobState; limit?: number } = {}): Promise<JobRecord[]> {
    const { results } = await this.db.prepare("SELECT data FROM jobs WHERE ?1 IS NULL OR state = ?1 ORDER BY created DESC LIMIT ?2").bind(opts.state ?? null, opts.limit ?? 50).all<{ data: string }>();
    return results.map((r) => readJob(r.data));
  }

  async incomplete(): Promise<JobRecord[]> {
    const { results } = await this.db.prepare("SELECT data FROM jobs WHERE state IN ('pending', 'running', 'retrying')").all<{ data: string }>();
    return results.map((r) => readJob(r.data)).filter((job) => job.state !== "failed");
  }

  async spendSummary(): Promise<{ todayUsd: number; totalUsd: number; failedUsd: number; jobs: number }> {
    const row = await this.db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN billed = 1 AND created >= ? THEN cost END), 0) AS todayUsd, COALESCE(SUM(CASE WHEN billed = 1 THEN cost END), 0) AS totalUsd,
              COALESCE(SUM(CASE WHEN billed = 0 THEN cost END), 0) AS failedUsd, COUNT(*) AS jobs FROM jobs`
    ).bind(startOfDay()).first<{ todayUsd: number; totalUsd: number; failedUsd: number; jobs: number }>();
    return row ?? { todayUsd: 0, totalUsd: 0, failedUsd: 0, jobs: 0 };
  }
}

export class CloudSessions implements SessionStoreLike {
  constructor(private db: D1Database) {}

  private async save(session: SessionRecord): Promise<SessionRecord> {
    await this.db.prepare("INSERT OR REPLACE INTO sessions (id, data) VALUES (?, ?)").bind(session.sessionId, JSON.stringify(session)).run();
    return session;
  }

  async create(input: Parameters<SessionStoreLike["create"]>[0]): Promise<SessionRecord> {
    const now = new Date().toISOString();
    return this.save({ sessionId: newId("ses"), ...input, created: now, updated: now });
  }

  async get(id: string): Promise<SessionRecord | undefined> {
    const row = await this.db.prepare("SELECT data FROM sessions WHERE id = ?").bind(id).first<{ data: string }>();
    return row ? (JSON.parse(row.data) as SessionRecord) : undefined;
  }

  async update(id: string, patch: Parameters<SessionStoreLike["update"]>[1]): Promise<SessionRecord> {
    const session = await this.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    return this.save({ ...session, ...patch, updated: new Date().toISOString() });
  }
}
