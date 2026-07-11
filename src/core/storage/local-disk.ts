import * as fs from "node:fs";
import * as path from "node:path";
import type { MediaKind, MediaListing, SavedMedia, Sidecar } from "../../types.js";
import type { SaveMediaInput, StorageAdapter } from "./types.js";

const EXT_FROM_MIME: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "video/mp4": "mp4", "video/webm": "webm",
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg",
};
const MIME_FROM_EXT: Record<string, string> = Object.fromEntries(
  Object.entries(EXT_FROM_MIME).map(([m, e]) => [e, m])
);
MIME_FROM_EXT["jpeg"] = "image/jpeg";

const KIND_DIRS: Record<MediaKind, string> = { image: "images", video: "videos", audio: "audio" };
const KIND_FROM_EXT: Record<string, MediaKind> = {
  png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image",
  mp4: "video", webm: "video",
  wav: "audio", mp3: "audio", m4a: "audio", ogg: "audio",
};

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

export class LocalDiskStorage implements StorageAdapter {
  constructor(readonly rootDir: string) {}

  private ensure(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
  }

  async saveMedia(input: SaveMediaInput): Promise<SavedMedia> {
    const dir = input.outputDir ?? path.join(this.rootDir, KIND_DIRS[input.kind]);
    this.ensure(dir);
    const ext = EXT_FROM_MIME[input.mimeType] ?? "bin";
    const suffix = input.index !== undefined ? `_opt${input.index + 1}` : "";
    const filename = `${input.prefix}_${timestamp()}${suffix}.${ext}`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, input.bytes);
    return { filePath, filename, mimeType: input.mimeType, url: null };
  }

  private sidecarPath(mediaFilePath: string): string {
    return mediaFilePath.replace(/\.[^.]+$/, ".json");
  }

  async writeSidecar(mediaFilePath: string, sidecar: Sidecar): Promise<void> {
    fs.writeFileSync(this.sidecarPath(mediaFilePath), JSON.stringify(sidecar, null, 2));
  }

  async readSidecar(mediaFilePath: string): Promise<Sidecar | null> {
    const p = this.sidecarPath(mediaFilePath);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8")) as Sidecar;
    } catch {
      return null;
    }
  }

  async readFileAsBase64(filePath: string): Promise<{ base64Data: string; mimeType: string } | null> {
    if (!fs.existsSync(filePath)) return null;
    const ext = path.extname(filePath).toLowerCase().slice(1);
    return {
      base64Data: fs.readFileSync(filePath).toString("base64"),
      mimeType: MIME_FROM_EXT[ext] ?? "application/octet-stream",
    };
  }

  private statePath(name: string): string {
    return path.join(this.rootDir, ".state", name);
  }

  async readState<T>(name: string): Promise<T | null> {
    const p = this.statePath(name);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8")) as T;
    } catch {
      return null;
    }
  }

  async writeStateAtomic(name: string, data: unknown): Promise<void> {
    const p = this.statePath(name);
    this.ensure(path.dirname(p));
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, p);
  }

  async readRootJson<T>(name: string): Promise<T | null> {
    const p = path.join(this.rootDir, name);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8")) as T;
    } catch {
      return null;
    }
  }

  async loadReferenceImages(folderPath: string, maxImages: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>> {
    if (!fs.existsSync(folderPath)) return [];
    const files = fs.readdirSync(folderPath)
      .filter((f) => KIND_FROM_EXT[path.extname(f).toLowerCase().slice(1)] === "image")
      .map((f) => {
        const filePath = path.join(folderPath, f);
        return { f, filePath, modified: fs.statSync(filePath).mtimeMs };
      })
      .sort((a, b) => b.modified - a.modified)
      .slice(0, maxImages);
    const out: Array<{ base64Data: string; mimeType: string; filename: string }> = [];
    for (const { f, filePath } of files) {
      const read = await this.readFileAsBase64(filePath);
      if (read) out.push({ ...read, filename: f });
    }
    return out;
  }

  async listReferenceFolders(baseDir?: string): Promise<Array<{ name: string; path: string; imageCount: number }>> {
    const base = baseDir ?? path.join(this.rootDir, "references");
    if (!fs.existsSync(base)) return [];
    const countImages = (dir: string): number =>
      fs.readdirSync(dir).filter((f) => {
        const p = path.join(dir, f);
        return fs.statSync(p).isFile() && KIND_FROM_EXT[path.extname(f).toLowerCase().slice(1)] === "image";
      }).length;
    const results: Array<{ name: string; path: string; imageCount: number }> = [];
    for (const entry of fs.readdirSync(base)) {
      const entryPath = path.join(base, entry);
      if (!fs.statSync(entryPath).isDirectory()) continue;
      const direct = countImages(entryPath);
      if (direct > 0) results.push({ name: entry, path: entryPath, imageCount: direct });
      for (const sub of fs.readdirSync(entryPath)) {
        const subPath = path.join(entryPath, sub);
        if (!fs.statSync(subPath).isDirectory()) continue;
        const n = countImages(subPath);
        if (n > 0) results.push({ name: `${entry}/${sub}`, path: subPath, imageCount: n });
      }
    }
    return results;
  }

  async listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]> {
    const type = opts.type ?? "all";
    const dirs = opts.outputDir
      ? [opts.outputDir]
      : type === "all"
        ? Object.values(KIND_DIRS).map((d) => path.join(this.rootDir, d))
        : [path.join(this.rootDir, KIND_DIRS[type])];

    const results: MediaListing[] = [];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        const ext = path.extname(file).toLowerCase().slice(1);
        const kind = KIND_FROM_EXT[ext];
        if (!kind) continue;
        if (type !== "all" && kind !== type) continue;
        const filePath = path.join(dir, file);
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) continue;
        const sidecar = await this.readSidecar(filePath);
        results.push({
          filename: file,
          filePath,
          kind,
          size: stats.size,
          created: stats.birthtime,
          promptSnippet: sidecar?.prompt?.slice(0, 100),
        });
      }
    }
    return results.sort((a, b) => b.created.getTime() - a.created.getTime()).slice(0, opts.limit);
  }
}
