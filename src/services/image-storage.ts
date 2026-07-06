/**
 * Image Storage Service — Saves generated images to disk
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_OUTPUT_DIR } from "../constants.js";
import type { GeneratedImage, GenerationResult, ImageSaveOptions } from "../types.js";

/**
 * Ensure a directory exists, creating it recursively if needed.
 */
function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * Determine file extension from MIME type.
 */
function extensionFromMime(mimeType: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
  };
  return map[mimeType] || "png";
}

/**
 * Generate a timestamped filename.
 */
function generateFilename(prefix: string, index: number, extension: string): string {
  const now = new Date();
  const timestamp = now.toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .slice(0, 19);
  const suffix = index > 0 ? `_v${index + 1}` : "";
  return `${prefix}_${timestamp}${suffix}.${extension}`;
}

/**
 * Save all images from a generation result to disk.
 * Returns a copy of the result with file paths and filenames filled in.
 */
export function saveImages(
  result: GenerationResult,
  options: Partial<ImageSaveOptions> = {}
): GenerationResult {
  const outputDir = options.outputDir || process.env.IMAGE_OUTPUT_DIR || DEFAULT_OUTPUT_DIR;
  const prefix = options.prefix || "gemini";

  ensureDir(outputDir);

  const savedImages: GeneratedImage[] = result.images.map((image, index) => {
    const ext = extensionFromMime(image.mimeType);
    const filename = generateFilename(prefix, index, ext);
    const filePath = path.join(outputDir, filename);

    // Decode base64 and write to file
    const buffer = Buffer.from(image.base64Data, "base64");
    fs.writeFileSync(filePath, buffer);

    return {
      ...image,
      filePath,
      filename,
    };
  });

  return {
    ...result,
    images: savedImages,
  };
}

/**
 * Read an image from disk and return it as base64.
 */
export function readImageAsBase64(filePath: string): { base64Data: string; mimeType: string } | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  const buffer = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase().slice(1);
  const mimeMap: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
  };

  return {
    base64Data: buffer.toString("base64"),
    mimeType: mimeMap[ext] || "image/png",
  };
}

/**
 * Load all images from a reference folder as base64.
 * Optionally limit the number loaded (picks the most recent ones).
 * Returns an array ready to pass to generateWithReferences().
 */
export function loadReferenceImages(
  folderPath: string,
  maxImages: number = 8
): Array<{ base64Data: string; mimeType: string; filename: string }> {
  if (!fs.existsSync(folderPath)) {
    return [];
  }

  const imageExtensions = new Set(["png", "jpg", "jpeg", "webp"]);
  const files = fs.readdirSync(folderPath)
    .filter((file) => {
      const ext = path.extname(file).toLowerCase().slice(1);
      return imageExtensions.has(ext);
    })
    .map((file) => {
      const filePath = path.join(folderPath, file);
      const stats = fs.statSync(filePath);
      return { file, filePath, modified: stats.mtimeMs };
    })
    // Sort by most recent first
    .sort((a, b) => b.modified - a.modified)
    // Limit to maxImages
    .slice(0, maxImages);

  const mimeMap: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  };

  return files.map(({ file, filePath }) => {
    const buffer = fs.readFileSync(filePath);
    const ext = path.extname(file).toLowerCase().slice(1);
    return {
      base64Data: buffer.toString("base64"),
      mimeType: mimeMap[ext] || "image/png",
      filename: file,
    };
  });
}

/**
 * List all reference folders inside a directory.
 * Supports nested structures like:
 *   references/brand-mascot/           (images directly inside)
 *   references/product-shots/hero/     (images inside subfolders)
 *
 * Returns a flat list with hierarchical names like "product-shots/hero".
 */
export function listReferenceFolders(baseDir: string): Array<{ name: string; path: string; imageCount: number }> {
  if (!fs.existsSync(baseDir)) {
    return [];
  }

  const imageExtensions = new Set(["png", "jpg", "jpeg", "webp"]);
  const results: Array<{ name: string; path: string; imageCount: number }> = [];

  function countImages(dirPath: string): number {
    return fs.readdirSync(dirPath)
      .filter((f) => {
        const fullPath = path.join(dirPath, f);
        return fs.statSync(fullPath).isFile() && imageExtensions.has(path.extname(f).toLowerCase().slice(1));
      })
      .length;
  }

  function scanDir(dirPath: string, prefix: string): void {
    const entries = fs.readdirSync(dirPath);

    for (const entry of entries) {
      const entryPath = path.join(dirPath, entry);
      if (!fs.statSync(entryPath).isDirectory()) continue;

      const displayName = prefix ? `${prefix}/${entry}` : entry;
      const directImageCount = countImages(entryPath);

      if (directImageCount > 0) {
        // This folder has images — list it
        results.push({ name: displayName, path: entryPath, imageCount: directImageCount });
      }

      // Also check subfolders (one more level deep)
      const subEntries = fs.readdirSync(entryPath);
      for (const sub of subEntries) {
        const subPath = path.join(entryPath, sub);
        if (fs.statSync(subPath).isDirectory()) {
          const subImageCount = countImages(subPath);
          if (subImageCount > 0) {
            results.push({ name: `${displayName}/${sub}`, path: subPath, imageCount: subImageCount });
          }
        }
      }
    }
  }

  scanDir(baseDir, "");
  return results;
}

/**
 * List all generated images in the output directory.
 */
export function listGeneratedImages(outputDir?: string): Array<{ filename: string; filePath: string; size: number; created: Date }> {
  const dir = outputDir || process.env.IMAGE_OUTPUT_DIR || DEFAULT_OUTPUT_DIR;

  if (!fs.existsSync(dir)) {
    return [];
  }

  const files = fs.readdirSync(dir);
  const imageExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

  return files
    .filter((file) => {
      const ext = path.extname(file).toLowerCase().slice(1);
      return imageExtensions.has(ext);
    })
    .map((file) => {
      const filePath = path.join(dir, file);
      const stats = fs.statSync(filePath);
      return {
        filename: file,
        filePath,
        size: stats.size,
        created: stats.birthtime,
      };
    })
    .sort((a, b) => b.created.getTime() - a.created.getTime());
}
