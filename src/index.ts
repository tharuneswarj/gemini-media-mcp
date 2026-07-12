#!/usr/bin/env node
/**
 * gemini-media-mcp — Gemini media generation MCP server (stdio entry).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadBrandKits, loadConfig } from "./config.js";
import { makeGeminiClient } from "./core/gemini/client.js";
import { JobRegistry } from "./core/jobs/registry.js";
import { SessionStore } from "./core/sessions.js";
import { LocalDiskStorage } from "./core/storage/local-disk.js";
import { buildServer } from "./server.js";
import { resumeVideoJobs } from "./tools/video.js";
import { resumeBatchJobs } from "./tools/batch.js";
import type { Deps } from "./types.js";

/** Interactive image promises don't survive a restart; mark them failed honestly.
 *  Music jobs are in-process fire-and-forget (src/tools/audio.ts) with no remote reference to
 *  resume against either, so they get the same honest-failure treatment here.
 *  Video jobs are handled separately by resumeVideoJobs (Veo has a remote operation
 *  name to resume against; Omni does not, so orphaned Omni jobs get marked failed there instead).
 *  Batch jobs are handled separately by resumeBatchJobs (the batch job name survives a restart). */
async function reconcileJobsOnStartup(deps: Deps): Promise<void> {
  for (const job of deps.registry.incomplete()) {
    if (job.kind === "image-bg") {
      await deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted while this generation was in flight.", guidance: "Re-run the generation." },
      });
    } else if (job.kind === "music") {
      await deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted while this music generation was in flight.", guidance: "Re-run the generation." },
      });
    }
  }
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
  const storage = new LocalDiskStorage(config.mediaDir);
  const registry = await JobRegistry.load(storage);
  const sessions = await SessionStore.load(storage);
  const ai = makeGeminiClient(config.apiKey);
  const brands = await loadBrandKits(storage);
  const deps: Deps = { config, storage, registry, sessions, ai, brands };

  await reconcileJobsOnStartup(deps); // fails orphaned image-bg and music jobs (no resumable reference)
  resumeVideoJobs(deps);              // re-attaches Veo pollers via remoteRef; fails orphaned Omni jobs
  resumeBatchJobs(deps);              // re-attaches batch pollers via remoteRef (batch job name)

  const server = buildServer(deps);
  await server.connect(new StdioServerTransport());
  console.error("gemini-media-mcp v2 running (stdio)");
  console.error(`Media dir: ${config.mediaDir} | brand kits: ${Object.keys(brands).join(", ") || "none"}`);
  console.error("Tools registered: 18");
}

main().catch((err) => {
  console.error("Fatal server error:", err);
  process.exit(1);
});
