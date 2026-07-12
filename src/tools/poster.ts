/**
 * gemini-media-mcp — poster-frame extraction (soft ffmpeg dependency, tools layer).
 * Never blocks or throws into callers: absence or failure of ffmpeg just means no poster.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let available: boolean | undefined;

export function ffmpegAvailable(): boolean {
  if (available === undefined) {
    available = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
  }
  return available;
}

/** Extract the first frame as a PNG. Returns null when ffmpeg is absent or fails — always optional. */
export function extractPoster(videoPath: string): { base64Data: string; mimeType: string } | null {
  if (!ffmpegAvailable()) return null;
  const tmp = path.join(os.tmpdir(), `gmm-poster-${Date.now()}.png`);
  try {
    const r = spawnSync("ffmpeg", ["-y", "-i", videoPath, "-frames:v", "1", tmp], { stdio: "ignore", timeout: 20_000 });
    if (r.status !== 0 || !fs.existsSync(tmp)) return null;
    return { base64Data: fs.readFileSync(tmp).toString("base64"), mimeType: "image/png" };
  } catch {
    return null;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}
