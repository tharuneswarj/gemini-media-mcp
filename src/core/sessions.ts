import type { MediaKind, SessionRecord, SessionStoreLike } from "../types.js";
import type { StateFiles } from "./storage/types.js";
import { newId } from "./jobs/registry.js";

export class SessionStore implements SessionStoreLike {
  private sessions: Map<string, SessionRecord>;

  private constructor(private storage: StateFiles, sessions: SessionRecord[]) {
    this.sessions = new Map(sessions.map((s) => [s.sessionId, s]));
  }

  static async load(storage: StateFiles): Promise<SessionStore> {
    const data = await storage.readState<SessionRecord[]>("sessions.json");
    return new SessionStore(storage, data ?? []);
  }

  private async persist(): Promise<void> {
    await this.storage.writeStateAtomic("sessions.json", [...this.sessions.values()]);
  }

  async create(input: { model: string; mediaKind: MediaKind; lastInteractionId: string; lastOutputPath: string }): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const rec: SessionRecord = {
      sessionId: newId("ses"),
      model: input.model,
      mediaKind: input.mediaKind,
      lastInteractionId: input.lastInteractionId,
      lastOutputPath: input.lastOutputPath,
      created: now,
      updated: now,
    };
    this.sessions.set(rec.sessionId, rec);
    await this.persist();
    return rec;
  }

  get(id: string): SessionRecord | undefined {
    return this.sessions.get(id);
  }

  async update(id: string, patch: Partial<Pick<SessionRecord, "lastInteractionId" | "lastOutputPath">>): Promise<SessionRecord> {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    const next = { ...s, ...patch, updated: new Date().toISOString() };
    this.sessions.set(id, next);
    await this.persist();
    return next;
  }
}
