#!/usr/bin/env node
/**
 * media-mcp — Gemini media generation MCP server (stdio entry).
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadBrandKits, loadConfig } from "./config.js";
import { makeGeminiClient } from "./core/gemini/client.js";
import { LocalRunner } from "./core/jobs/local-runner.js";
import { JobRegistry } from "./core/jobs/registry.js";
import { SessionStore } from "./core/sessions.js";
import { LocalDiskStorage } from "./core/storage/local-disk.js";
import { buildServer } from "./server.js";
import { failOrphanedVideoJobs } from "./tools/video.js";
import { resumeBatchJobs } from "./tools/batch.js";
import { extractPoster, ffmpegAvailable } from "./tools/poster.js";
import type { Deps } from "./types.js";

/** Interactive image promises don't survive a restart; mark them failed honestly.
 *  Music jobs are in-process fire-and-forget (src/tools/audio.ts) with no remote reference to
 *  resume against either, so they get the same honest-failure treatment here.
 *  Video jobs are handled the same way by failOrphanedVideoJobs.
 *  Batch jobs are handled separately by resumeBatchJobs (the batch job name survives a restart). */
async function reconcileJobsOnStartup(deps: Deps): Promise<void> {
  for (const job of await deps.registry.incomplete()) {
    if (job.kind === "image-bg") {
      await deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted while this generation was in flight.", guidance: "Re-run the generation." },
      });
    } else if (job.kind === "music" || job.kind === "speech") {
      await deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted while this audio generation was in flight.", guidance: "Re-run the generation." },
      });
    }
  }
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env, join(homedir(), "media"));
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
  const storage = new LocalDiskStorage(config.mediaDir);
  const registry = await JobRegistry.load(storage);
  const sessions = await SessionStore.load(storage);
  const ai = makeGeminiClient(config.apiKey);
  const brands = await loadBrandKits(storage);
  const deps: Deps = {
    config, storage, registry, sessions, ai, brands,
    runner: new LocalRunner(),
    cardHtml: () => readFile(new URL("./ui/card.html", import.meta.url), "utf8"),
    poster: { available: ffmpegAvailable, extract: extractPoster },
  };

  await reconcileJobsOnStartup(deps); // fails orphaned image-bg and music jobs (no resumable reference)
  await failOrphanedVideoJobs(deps);      // video jobs have no resumable reference
  await resumeBatchJobs(deps);            // re-attaches batch pollers via remoteRef (batch job name)

  const server = buildServer(deps);
  await server.connect(new StdioServerTransport());
  console.error("media-mcp v3 running (stdio)");
  console.error(`Media dir: ${config.mediaDir} | brand kits: ${Object.keys(brands).join(", ") || "none"}`);
  console.error("Tools registered: 19");
}

main().catch((err) => {
  console.error("Fatal server error:", err);
  process.exit(1);
});
