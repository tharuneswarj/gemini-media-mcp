/**
 * Gated real-API smoke test. Spends real money (~$0.10 for the image sections).
 * Usage:  npm run smoke            (all sections)
 *         npm run smoke -- images  (one section)
 * Requires GEMINI_API_KEY in env or in a local .env file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { loadBrandKits, loadConfig } from "../src/config.js";
import { makeGeminiClient } from "../src/core/gemini/client.js";
import { JobRegistry } from "../src/core/jobs/registry.js";
import { SessionStore } from "../src/core/sessions.js";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { generateImageContent, refineImage } from "../src/core/gemini/images.js";
import type { Deps } from "../src/types.js";

// Minimal .env loader (no dependency)
if (fs.existsSync(".env")) {
  for (const line of fs.readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
}

const only = process.argv[2];
let failures = 0;
let executed = 0;
const sectionNames: string[] = [];

async function section(name: string, fn: (deps: Deps) => Promise<void>, deps: Deps): Promise<void> {
  sectionNames.push(name);
  if (only && only !== name) return;
  executed++;
  const t0 = Date.now();
  try {
    await fn(deps);
    console.log(`PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const config = { ...loadConfig(process.env), mediaDir: path.resolve("smoke-output") };
  const storage = new LocalDiskStorage(config.mediaDir);
  const deps: Deps = {
    config, storage,
    registry: await JobRegistry.load(storage),
    sessions: await SessionStore.load(storage),
    ai: makeGeminiClient(config.apiKey),
    brands: await loadBrandKits(storage),
  };

  await section("images", async (d) => {
    // 1. Cheap draft generation (lite, 1K)
    const gen = await generateImageContent(d, { prompt: "A single ripe mango on a white plate, soft daylight, minimal." },
      { model: "gemini-3.1-flash-lite-image", resolution: "1K", aspectRatio: "1:1" });
    assert(gen.success, `generate failed: ${gen.error?.message} | RAW: ${JSON.stringify(gen.error)}`);
    const bytes = Buffer.from(gen.media[0].base64Data, "base64");
    const saved = await d.storage.saveMedia({ bytes, mimeType: gen.media[0].mimeType, kind: "image", prefix: "smoke-gen" });
    assert(fs.existsSync(saved.filePath), "generated file missing on disk");

    // 2. Edit the generated image
    const edit = await generateImageContent(d, {
      prompt: "Change the plate to a dark slate board. Keep everything else identical.",
      images: [{ base64Data: gen.media[0].base64Data, mimeType: gen.media[0].mimeType }],
    }, { model: "gemini-3.1-flash-lite-image", resolution: "1K" });
    assert(edit.success, `edit failed: ${edit.error?.message} | RAW: ${JSON.stringify(edit.error)}`);
  }, deps);

  await section("refine", async (d) => {
    // Interactions API end-to-end — THE step that verifies the new surface.
    const gen = await generateImageContent(d, { prompt: "A tiny cartoon robot waving, flat colors." },
      { model: "gemini-3.1-flash-lite-image", resolution: "1K" });
    assert(gen.success, `seed generation failed: ${gen.error?.message} | RAW: ${JSON.stringify(gen.error)}`);
    const seed = await d.storage.saveMedia({
      bytes: Buffer.from(gen.media[0].base64Data, "base64"), mimeType: gen.media[0].mimeType, kind: "image", prefix: "smoke-seed",
    });
    const r1 = await refineImage(d, { imagePath: seed.filePath, instruction: "Make the robot red.", model: "gemini-3.1-flash-image" });
    assert(r1.result.success, `refine start failed: ${r1.result.error?.message} | RAW: ${JSON.stringify(r1.result.error)}`);
    assert(r1.result.interactionId, "no interactionId returned — check interactions.ts normalize() against the live response shape");
  }, deps);

  await section("video-omni", async (d) => {
    const { generateOmniVideo } = await import("../src/core/gemini/video-omni.js");
    const { downloadFromUri } = await import("../src/core/gemini/interactions.js");
    const r = await generateOmniVideo(d, { prompt: "A paper boat drifting on a puddle, gentle rain, close-up.", task: "text_to_video", aspectRatio: "16:9" });
    assert(r.interactionId || r.media.length || r.fileUris.length, "omni returned nothing");
    const bytes = r.media[0]
      ? Buffer.from(r.media[0].base64Data, "base64")
      : await downloadFromUri(d.config.apiKey, r.fileUris[0]);
    assert(bytes.length > 10_000, `video suspiciously small: ${bytes.length}B`);
    const saved = await d.storage.saveMedia({ bytes, mimeType: "video/mp4", kind: "video", prefix: "smoke-omni" });
    console.log(`  omni video: ${saved.filePath} (${(bytes.length / 1e6).toFixed(1)}MB)`);
  }, deps);

  await section("music", async (d) => {
    const { generateMusic } = await import("../src/core/gemini/music.js");
    const { MUSIC_MODELS } = await import("../src/constants.js");
    const r = await generateMusic(d, "Warm lo-fi hip hop, 80 BPM, vinyl crackle, mellow Rhodes chords, soft rain ambience.", MUSIC_MODELS["lyria-clip"].id);
    assert(r.success && r.bytes, `music generation failed: ${r.errorMessage}`);
    assert(r.bytes!.length > 50_000, `music clip suspiciously small: ${r.bytes!.length}B`);
    const saved = await d.storage.saveMedia({ bytes: r.bytes!, mimeType: r.mimeType ?? "audio/mpeg", kind: "audio", prefix: "smoke-music" });
    assert(saved.filePath.endsWith(".mp3") || saved.filePath.endsWith(".wav"), `expected .mp3 or .wav, got ${saved.filePath}`);
    console.log(`  music clip: ${saved.filePath} (${(r.bytes!.length / 1e3).toFixed(0)}KB)`);
  }, deps);

  await section("tts", async (d) => {
    const { generateSpeech } = await import("../src/core/gemini/tts.js");
    const r = await generateSpeech(d, "Gemini media MCP smoke test passed.", "Kore");
    assert(r.success && r.bytes, `tts generation failed: ${r.error?.message} | RAW: ${JSON.stringify(r.error)}`);
    assert(r.bytes!.toString("ascii", 0, 4) === "RIFF", "tts output is not a WAV file (missing RIFF magic bytes)");
    const saved = await d.storage.saveMedia({ bytes: r.bytes!, mimeType: r.mimeType ?? "audio/wav", kind: "audio", prefix: "smoke-tts" });
    assert(saved.filePath.endsWith(".wav"), `expected a .wav file, got ${saved.filePath}`);
    console.log(`  tts speech: ${saved.filePath} (${(r.bytes!.length / 1e3).toFixed(1)}KB)`);
  }, deps);

  await section("batch", async (d) => {
    const { submitImageBatch, getBatchStatus } = await import("../src/core/gemini/batch.js");
    const { IMAGE_MODELS } = await import("../src/constants.js");
    const { name } = await submitImageBatch(d.ai, IMAGE_MODELS["nano-banana-2-lite"].id, [
      { prompt: "A single ripe mango on a white plate, soft daylight, minimal." },
      { prompt: "A tiny cartoon robot waving, flat colors." },
    ], "gemini-media-mcp smoke-batch");
    assert(name, "batch submission returned no job name");
    const status = await getBatchStatus(d.ai, name);
    const KNOWN_STATES = new Set([
      "JOB_STATE_UNSPECIFIED", "JOB_STATE_QUEUED", "JOB_STATE_PENDING", "JOB_STATE_RUNNING",
      "JOB_STATE_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLING", "JOB_STATE_CANCELLED",
      "JOB_STATE_PAUSED", "JOB_STATE_EXPIRED", "JOB_STATE_UPDATING", "JOB_STATE_PARTIALLY_SUCCEEDED",
    ]);
    assert(KNOWN_STATES.has(status.state), `unrecognized batch state: ${status.state}`);
    console.log(`  batch ${name}: state=${status.state} — submitted, completion handled by poller (not awaited here).`);
  }, deps);

  if (executed === 0) {
    console.error(`No section named '${only}'. Valid sections: ${sectionNames.join(", ")}`);
    process.exit(1);
  }
  console.log(failures ? `\n${failures} section(s) FAILED` : "\nAll smoke sections passed.");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
