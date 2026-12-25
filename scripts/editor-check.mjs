/**
 * Paid check of the image editor: one painted area, one cut-out, one reshape. About $0.10 at 1K.
 * Drives the built server the way the editor does. No retries, and it stops at the first failure.
 * Usage: npm run build && node --env-file=<path to .env> scripts/editor-check.mjs <image> <new output dir>
 * The image: PNG or JPEG, 512 to 2048 px a side.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set.");
if (!process.argv[2] || !process.argv[3]) throw new Error("Usage: editor-check.mjs <image> <new output dir>");
const image = resolve(process.argv[2]), out = resolve(process.argv[3]);
if (existsSync(out)) throw new Error("The output dir already exists."); // so a second run can't happen by accident

function info(file) {
  const b = readFileSync(file);
  if (b.readUInt32BE(0) === 0x89504e47) return { type: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20), alpha: b[25] === 6 || b[25] === 4 };
  for (let i = 2; b[i] === 0xff; i += 2 + b.readUInt16BE(i + 2)) {
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: "jpeg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5), alpha: false };
  }
  throw new Error(`Not a PNG or JPEG: ${file}`);
}

/** Black, with a white box over the middle third. */
function boxMask(width, height) {
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = Math.floor(height / 3); y < (height * 2) / 3; y++) rows.fill(255, y * (width + 1) + 1 + Math.floor(width / 3), y * (width + 1) + 1 + Math.floor((width * 2) / 3));
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8; // 8-bit greyscale
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

const source = info(image);
if (Math.min(source.width, source.height) < 512 || Math.max(source.width, source.height) > 2048) throw new Error(`Pick another image: ${source.width}x${source.height}.`);
mkdirSync(out, { recursive: true });
const client = new Client({ name: "editor-check", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
  env: { ...process.env, MEDIA_OUTPUT_DIR: out, RETRY_MAX_ATTEMPTS: "1" },
}));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(r.content[0].text);
  return r;
};
let failed = false;
try {
  const { job_id } = JSON.parse((await call("media_open_editor", { image_path: image })).content[0].text);
  console.log(`source: ${JSON.stringify(source)}`);
  for (const [label, args] of [
    ["painted area", { instruction: "Put a small red balloon here.", mask: boxMask(source.width, source.height) }],
    ["cut-out", { remove_background: true, transparent: true }],
    ["reshape to 9:16", { aspect_ratio: "9:16" }],
  ]) {
    const started = Date.now();
    const edit = JSON.parse((await call("media_card_edit", { job_id, index: 0, resolution: "1K", ...args })).content[0].text);
    let job;
    do {
      await new Promise((r) => setTimeout(r, 2000));
      job = (await call("media_card_state", { job_ids: [edit.job_id] })).structuredContent.jobs[0];
    } while (job.state !== "complete" && job.state !== "failed" && Date.now() - started < 300_000);
    if (job.state !== "complete") throw new Error(`${label}: ${job.error ?? "timed out"}`);
    console.log(`PASS ${label}: ${JSON.stringify(info(job.files[0].filePath))} ${job.cost} ${Math.round((Date.now() - started) / 1000)}s ${job.files[0].filePath}`);
  }
} catch (e) {
  failed = true;
  console.error(`FAIL ${e.message}`);
}
await client.close();
process.exit(failed ? 1 : 0);
