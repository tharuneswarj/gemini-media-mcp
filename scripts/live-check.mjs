/**
 * Paid end-to-end check: drives the built server over MCP the way a client does.
 * Costs about $0.27, or $0.34 when extensions bill only the added seconds and the last step runs.
 * Usage: npm run build && node --env-file=<path to .env> scripts/live-check.mjs [output dir]
 * No retries, and it stops spending on a chain as soon as one step fails.
 */
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set.");
const out = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), "media-mcp-check-"));
mkdirSync(out, { recursive: true });
const client = new Client({ name: "live-check", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  env: { ...process.env, MEDIA_OUTPUT_DIR: out, RETRY_MAX_ATTEMPTS: "1" },
}));

const seconds = (file) => {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return r.status === 0 ? `${Number(r.stdout).toFixed(1)}s long` : "length unknown (no ffprobe)";
};
async function call(name, args) {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
  const text = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError || !text.trim().startsWith("{")) throw new Error(text);
  return JSON.parse(text);
}
/** Call a tool, wait for its job if it made one, and return { file, sidecar, sessionId }. */
async function make(label, name, args) {
  const started = Date.now();
  try {
    let r = await call(name, args);
    if (!r.files?.length) {
      const id = r.job_id;
      do {
        if (Date.now() - started > 600_000) throw new Error("still running after 10 minutes");
        await new Promise((ok) => setTimeout(ok, 5000));
        r = await call("media_get_job", { job_id: id });
      } while (!["complete", "failed"].includes(r.state));
      if (r.state === "failed") throw new Error(JSON.stringify(r.error));
      // The session id lands just after the job completes.
      if (name.includes("video")) { await new Promise((ok) => setTimeout(ok, 1000)); r = await call("media_get_job", { job_id: id }); }
    }
    const file = r.outputs?.[0] ?? r.files[0].filePath;
    const sidecar = JSON.parse(readFileSync(file.replace(/\.[^.]+$/, ".json"), "utf8"));
    const extra = /\.(mp4|mp3|wav)$/.test(file) ? `, ${seconds(file)}` : "";
    const tokens = sidecar.params.output_tokens ? `, ${sidecar.params.output_tokens} output tokens` : "";
    console.log(`PASS  ${label}: ${file} (${statSync(file).size} bytes${extra}${tokens}) in ${Math.round((Date.now() - started) / 1000)}s`);
    return { file, sidecar, sessionId: r.session_id };
  } catch (err) {
    console.log(`FAIL  ${label}: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
    return undefined;
  }
}

const image = await make("image (Nano Banana 3, 1K)", "media_generate_image", { prompt: "A small paper boat on a still pond at dawn, soft light.", aspect_ratio: "16:9", resolution: "1K" });
const video = image && await make("video, first and last frame (3s, 360p)", "media_generate_video", { prompt: "The boat rocks gently and settles. Quiet water sounds.", first_frame: image.file, last_frame: image.file, duration_seconds: 3, resolution: "360p", aspect_ratio: "16:9" });
const extended = video?.sessionId && await make("extend video (+3s)", "media_extend_video", { session_id: video.sessionId, prompt: "A light breeze pushes the boat to the right.", duration_seconds: 3 });
await make("speech with style", "media_generate_speech", { text: "Media MCP is working.", style: "warm, calm" });
await make("song (Lyria 4)", "media_generate_music", { prompt: "Short calm instrumental, soft piano, 80 BPM, about 45 seconds.", model: "lyria-4" });
const added = extended?.sidecar.params.output_tokens;
if (added && added < 8000) await make("video from text (3s, 360p)", "media_generate_video", { prompt: "Rain on a window, close-up, single shot.", duration_seconds: 3, resolution: "360p" });
else console.log("SKIP  video from text: extension cost is unknown or higher than the added seconds, so this stays inside the budget");

console.log(`\nSpend: ${JSON.stringify((await call("media_list_jobs", { limit: 1 })).spend)} (speech isn't in this ledger)`);
console.log(`Files: ${out}`);
await client.close();
