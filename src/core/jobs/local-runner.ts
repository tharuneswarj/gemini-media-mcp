import type { JobRunner } from "../../types.js";

/** Runs jobs inside this process. They don't survive a restart; index.ts marks those failed. */
export class LocalRunner implements JobRunner {
  private running = new Map<string, Promise<void>>();

  start(jobId: string, work: () => Promise<void>): void {
    const done = work()
      .catch((e) => console.error(`[background] ${jobId} runner crashed: ${e}`))
      .finally(() => this.running.delete(jobId));
    this.running.set(jobId, done);
  }

  poll(jobId: string, check: () => Promise<boolean>, everyMs: number): void {
    this.start(jobId, async () => {
      do await new Promise((r) => setTimeout(r, everyMs)); while (!(await check()));
    });
  }

  async settle(jobId: string, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.running.get(jobId), new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }
}
