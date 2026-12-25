/** Media files in R2, with one D1 row each for listing, sizes and generation details. */
import type { MediaKind, MediaListing, SavedMedia, Sidecar } from "../../src/types.js";
import type { SaveMediaInput, StorageAdapter } from "../../src/core/storage/types.js";
import type { Env } from "./env.js";
import { sign, verify } from "./signing.js";

const TYPES: Record<string, { mime: string; kind: MediaKind }> = {
  png: { mime: "image/png", kind: "image" }, jpg: { mime: "image/jpeg", kind: "image" }, jpeg: { mime: "image/jpeg", kind: "image" },
  webp: { mime: "image/webp", kind: "image" }, gif: { mime: "image/gif", kind: "image" },
  mp4: { mime: "video/mp4", kind: "video" }, webm: { mime: "video/webm", kind: "video" },
  wav: { mime: "audio/wav", kind: "audio" }, mp3: { mime: "audio/mpeg", kind: "audio" }, m4a: { mime: "audio/mp4", kind: "audio" }, ogg: { mime: "audio/ogg", kind: "audio" },
};
const KIND_DIRS: Record<MediaKind, string> = { image: "images", video: "videos", audio: "audio" };
const LINK_SECONDS = 24 * 3600;
const WARN_BYTES = 8e9; // R2 includes 10 GB
export const BRANDS_FILE = "brands.json";

export const typeOf = (name: string) => TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""];

/** A safe key part: no traversal, no hidden folders, nothing a URL or shell would trip on. */
export function cleanPath(path: string): string {
  return path.split(/[\\/]+/).map((p) => p.replace(/[^\p{L}\p{N}._ -]+/gu, "-").replace(/^[.\s]+/, "").trim()).filter(Boolean).join("/");
}

interface Row { path: string; kind: MediaKind; mime: string; size: number; created: string; sidecar: string | null }

export class CloudStorage implements StorageAdapter {
  readonly rootDir = "";
  constructor(private env: Env, private origin: string) {}

  /** Tools and people may pass a file's path or its link. Only recorded media can be opened. */
  private async find(path: string): Promise<Row | null> {
    let key = path;
    if (path.startsWith(`${this.origin}/f/`)) {
      try { key = decodeURIComponent(new URL(path).pathname.slice(3)); } catch { return null; }
    }
    return this.env.DB.prepare("SELECT * FROM media WHERE path = ?").bind(key.replace(/^\/+/, "")).first<Row>();
  }

  private async record(path: string, mime: string, kind: MediaKind, size: number): Promise<void> {
    await this.env.DB.prepare("INSERT OR REPLACE INTO media (path, kind, mime, size, created) VALUES (?, ?, ?, ?, ?)")
      .bind(path, kind, mime, size, new Date().toISOString()).run();
  }

  async saveMedia(input: SaveMediaInput): Promise<SavedMedia> {
    const ext = Object.keys(TYPES).find((e) => TYPES[e].mime === input.mimeType) ?? "bin";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
    const suffix = input.index === undefined ? "" : `_opt${input.index + 1}`;
    const prefix = cleanPath(input.prefix).replaceAll("/", "-") || input.kind;
    const filename = `${prefix}_${stamp}${suffix}_${crypto.randomUUID().slice(0, 6)}.${ext}`;
    const filePath = `${cleanPath(input.outputDir ?? "") || KIND_DIRS[input.kind]}/${filename}`;
    // R2 takes a stream only when it knows the length; otherwise hold the file in memory.
    const body = input.bytes instanceof Response
      ? (input.bytes.body && input.bytes.headers.get("content-length") && !input.bytes.headers.get("content-encoding") ? input.bytes.body : await input.bytes.arrayBuffer())
      : input.bytes;
    const stored = await this.env.MEDIA.put(filePath, body as ReadableStream | ArrayBuffer, { httpMetadata: { contentType: input.mimeType } });
    await this.record(filePath, input.mimeType, input.kind, stored.size);
    return { filePath, filename, mimeType: input.mimeType, url: await this.link(filePath) };
  }

  /** Store a file the user sent from the library page. Returns its path, or null for an unsupported type. */
  async upload(folder: string, name: string, body: ReadableStream): Promise<string | null> {
    if (name === BRANDS_FILE) {
      const text = await new Response(body).text();
      JSON.parse(text); // refuse a broken file here, where the user sees why
      await this.env.MEDIA.put(BRANDS_FILE, text);
      return BRANDS_FILE;
    }
    const type = typeOf(name);
    const file = cleanPath(name).replaceAll("/", "-");
    if (!type || !file) return null;
    const path = `${folder ? `references/${folder}` : "uploads"}/${file}`;
    const stored = await this.env.MEDIA.put(path, body, { httpMetadata: { contentType: type.mime } });
    await this.record(path, type.mime, type.kind, stored.size);
    return path;
  }

  async remove(path: string): Promise<void> {
    if (!(await this.find(path))) return;
    await this.env.MEDIA.delete(path);
    await this.env.DB.prepare("DELETE FROM media WHERE path = ?").bind(path).run();
  }

  async writeSidecar(path: string, sidecar: Sidecar): Promise<void> {
    await this.env.DB.prepare("UPDATE media SET sidecar = ? WHERE path = ?").bind(JSON.stringify(sidecar), path).run();
  }

  async readSidecar(path: string): Promise<Sidecar | null> {
    const row = await this.find(path);
    return row?.sidecar ? (JSON.parse(row.sidecar) as Sidecar) : null;
  }

  async readFileAsBase64(path: string): Promise<{ base64Data: string; mimeType: string } | null> {
    const row = await this.find(path);
    const object = row && (await this.env.MEDIA.get(row.path));
    return object ? { base64Data: Buffer.from(await object.arrayBuffer()).toString("base64"), mimeType: row.mime } : null;
  }

  async readRange(path: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mimeType: string } | null> {
    const row = await this.find(path);
    if (!row) return null;
    const wanted = Math.max(0, Math.min(length, row.size - offset));
    if (!wanted) return { bytes: Buffer.alloc(0), size: row.size, mimeType: row.mime };
    const object = await this.env.MEDIA.get(row.path, { range: { offset, length: wanted } });
    return object && { bytes: Buffer.from(await object.arrayBuffer()), size: row.size, mimeType: row.mime };
  }

  async uploadSource(path: string): Promise<Blob | null> {
    const row = await this.find(path);
    const object = row && (await this.env.MEDIA.get(row.path));
    return object ? new Blob([await object.arrayBuffer()], { type: row.mime }) : null;
  }

  async link(path: string): Promise<string> {
    const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
    const signature = await sign(this.env.SIGNING_KEY, "file", `${path}\n${expires}`);
    return `${this.origin}/f/${path.split("/").map(encodeURIComponent).join("/")}?e=${expires}&s=${signature}`;
  }

  /** Answer a file link. Supports ranges, which video players need. */
  async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname.slice(3)), expires = Number(url.searchParams.get("e"));
    if (!(expires > Date.now() / 1000) || !(await verify(this.env.SIGNING_KEY, "file", `${path}\n${expires}`, url.searchParams.get("s") ?? ""))) {
      return new Response("This link has expired. Ask Claude for a new one.", { status: 403 });
    }
    const object = await this.env.MEDIA.get(path, { range: request.headers });
    if (!object) return new Response("This file has been deleted.", { status: 404 });
    const headers = new Headers({
      "content-type": typeOf(path)?.mime ?? "application/octet-stream", "accept-ranges": "bytes", etag: object.httpEtag,
      "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    });
    const range = object.range as { offset?: number; length?: number } | undefined;
    if (!request.headers.has("range") || !range) {
      headers.set("content-length", String(object.size));
      return new Response(object.body, { headers });
    }
    const start = range.offset ?? 0, length = range.length ?? object.size - start;
    headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
    headers.set("content-length", String(length));
    return new Response(object.body, { status: 206, headers });
  }

  async usage(): Promise<{ used: string; warning?: string }> {
    const bytes = (await this.env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM media").first<{ n: number }>())?.n ?? 0;
    return {
      used: `${(bytes / 1e9).toFixed(2)} GB of the 10 GB included with Cloudflare R2`,
      ...(bytes > WARN_BYTES ? { warning: `Nearly full. Delete files you don't need at ${this.origin}, or Cloudflare bills a small amount for the extra space.` } : {}),
    };
  }

  async readRootJson<T>(name: string): Promise<T | null> {
    const object = await this.env.MEDIA.get(name);
    return object ? object.json<T>() : null;
  }

  async fileExistsAtRoot(name: string): Promise<boolean> {
    return !!(await this.env.MEDIA.head(name));
  }

  async listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]> {
    const dir = cleanPath(opts.outputDir ?? "");
    const type = opts.type && opts.type !== "all" ? opts.type : null;
    const { results } = await this.env.DB.prepare(
      "SELECT * FROM media WHERE (?1 IS NULL OR kind = ?1) AND (?2 = '' OR substr(path, 1, length(?2) + 1) = ?2 || '/') ORDER BY created DESC LIMIT ?3"
    ).bind(type, dir, opts.limit).all<Row>();
    return results.map((r) => ({
      filename: r.path.split("/").at(-1) ?? r.path, filePath: r.path, kind: r.kind, size: r.size, created: new Date(r.created),
      promptSnippet: r.sidecar ? (JSON.parse(r.sidecar) as Sidecar).prompt.slice(0, 100) : undefined,
    }));
  }

  async loadReferenceImages(folder: string, max: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>> {
    // Accept the folder's name as well as its path.
    const dir = cleanPath(folder), path = dir.startsWith("references/") ? dir : `references/${dir}`;
    const out: Array<{ base64Data: string; mimeType: string; filename: string }> = [];
    for (const f of (await this.listMedia({ outputDir: path, type: "image", limit: Math.max(0, Math.floor(max)) }))) {
      const read = await this.readFileAsBase64(f.filePath);
      if (read) out.push({ ...read, filename: f.filename });
    }
    return out;
  }

  async listReferenceFolders(): Promise<Array<{ name: string; path: string; imageCount: number }>> {
    const { results } = await this.env.DB.prepare("SELECT path FROM media WHERE kind = 'image' AND substr(path, 1, 11) = 'references/'").all<{ path: string }>();
    const counts = new Map<string, number>();
    for (const { path } of results) {
      const dir = path.slice(0, path.lastIndexOf("/"));
      counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
    return [...counts].map(([path, imageCount]) => ({ name: path.slice("references/".length), path, imageCount }));
  }
}
