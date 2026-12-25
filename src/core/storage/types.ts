import type { MediaKind, MediaListing, SavedMedia, Sidecar } from "../../types.js";

export interface SaveMediaInput {
  bytes: Buffer;
  mimeType: string;
  kind: MediaKind;
  prefix: string;
  outputDir?: string; // absolute path override — file goes directly here, no kind subfolder
  index?: number;     // for variants: appends _optN
}

export interface StorageAdapter {
  /** Root media directory (for display/messages). */
  readonly rootDir: string;
  saveMedia(input: SaveMediaInput): Promise<SavedMedia>;
  writeSidecar(mediaFilePath: string, sidecar: Sidecar): Promise<void>;
  readSidecar(mediaFilePath: string): Promise<Sidecar | null>;
  readFileAsBase64(filePath: string): Promise<{ base64Data: string; mimeType: string } | null>;
  /** Part of a file, with its full size. Null when the file is gone. Length 0 just looks it up. */
  readRange(filePath: string, offset: number, length: number): Promise<{ bytes: Buffer; size: number; mimeType: string } | null>;
  /** JSON state files under .state/ (jobs.json, sessions.json). */
  readState<T>(name: string): Promise<T | null>;
  writeStateAtomic(name: string, data: unknown): Promise<void>;
  /** User-authored JSON at the media root (brands.json). */
  readRootJson<T>(name: string): Promise<T | null>;
  /** True if a file exists directly under the media root (e.g. brands.json) — used to distinguish "missing" from "present but parsed to nothing". */
  fileExistsAtRoot(name: string): boolean;
  listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]>;
  /** Load up to maxImages from a reference folder (newest first). */
  loadReferenceImages(folderPath: string, maxImages: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>>;
  /** Scan a base dir (default <root>/references) for folders containing images, two levels deep. */
  listReferenceFolders(baseDir?: string): Promise<Array<{ name: string; path: string; imageCount: number }>>;
}
