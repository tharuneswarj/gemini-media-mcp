import { ASPECT_RATIOS } from "./constants.js";
import type { StorageAdapter } from "./core/storage/types.js";

export interface Config {
  apiKey: string;
  mediaDir: string;
  costConfirmThresholdUsd: number;
  inrRate: number | null;
  retryMaxAttempts: number;
  /** Most prompts in one batch. The cloud version holds a whole batch result in 128 MB. */
  batchMaxImages: number;
}

export interface BrandKit {
  reference_folder?: string;
  style_prefix?: string;
  default_aspect_ratio?: string;
  default_model?: string;
  default_resolution?: string;
}

export function loadConfig(env: Record<string, string | undefined>, defaultMediaDir = "media"): Config {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY environment variable is required. Get a key at https://aistudio.google.com/apikey");
  }
  const num = (v: string | undefined, fallback: number): number => {
    const n = v === undefined ? NaN : Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  // Display rate must be a positive finite number; anything else (unset, junk, ≤0) → no INR display.
  const inr = num(env.COST_DISPLAY_INR_RATE, 0);
  return {
    apiKey,
    mediaDir: env.MEDIA_OUTPUT_DIR ?? env.IMAGE_OUTPUT_DIR ?? defaultMediaDir,
    costConfirmThresholdUsd: num(env.COST_CONFIRM_THRESHOLD_USD, 1.0),
    inrRate: inr > 0 ? inr : null,
    retryMaxAttempts: num(env.RETRY_MAX_ATTEMPTS, 3),
    batchMaxImages: num(env.BATCH_MAX_IMAGES, 100),
  };
}

const VALID_RESOLUTIONS: readonly string[] = ["512px", "1K", "2K", "4K"];

/** brands.json lives at the media-dir root (user-authored); absent file → no kits.
 *  Invalid default_resolution / default_aspect_ratio fields are dropped with a warning
 *  (the rest of the kit survives) so one typo doesn't poison every branded call. */
export async function loadBrandKits(storage: StorageAdapter): Promise<Record<string, BrandKit>> {
  const kits = (await storage.readRootJson<Record<string, BrandKit>>("brands.json")) ?? {};
  for (const [name, kit] of Object.entries(kits)) {
    if (kit.default_resolution !== undefined && !VALID_RESOLUTIONS.includes(kit.default_resolution)) {
      console.error(`[config] brand '${name}': invalid default_resolution '${kit.default_resolution}' (expected one of: ${VALID_RESOLUTIONS.join(", ")}) — dropping the field`);
      delete kit.default_resolution;
    }
    if (kit.default_aspect_ratio !== undefined && !(ASPECT_RATIOS as readonly string[]).includes(kit.default_aspect_ratio)) {
      console.error(`[config] brand '${name}': invalid default_aspect_ratio '${kit.default_aspect_ratio}' (expected one of: ${ASPECT_RATIOS.join(", ")}) — dropping the field`);
      delete kit.default_aspect_ratio;
    }
  }
  return kits;
}

export interface Brandable {
  prompt: string;
  aspect_ratio?: string;
  model?: string;
  resolution?: string;
  reference_folder?: string;
}

export function applyBrand<T extends Brandable>(params: T, kit: BrandKit | undefined): T & Brandable {
  if (!kit) return params;
  return {
    ...params,
    prompt: kit.style_prefix ? `${kit.style_prefix} ${params.prompt}` : params.prompt,
    aspect_ratio: params.aspect_ratio ?? kit.default_aspect_ratio,
    model: params.model ?? kit.default_model,
    resolution: params.resolution ?? kit.default_resolution,
    reference_folder: params.reference_folder ?? kit.reference_folder,
  };
}
