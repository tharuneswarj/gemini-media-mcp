/**
 * media-mcp — model registries, pricing, limits.
 * All model IDs live HERE and nowhere else. Preview IDs drift; update this file only.
 * Verified against Google's docs (now at aistudio.google.com/docs) on 2026-12-25.
 */
import * as os from "node:os";
import * as path from "node:path";

export type ModelKind = "image" | "video" | "music" | "tts";

export const IMAGE_MODELS = {
  "nano-banana-3": {
    id: "gemini-nano-banana-3",
    name: "Nano Banana 3",
    description: "Default. Best quality for its price, 1K to 4K. Supports video-to-image.",
  },
  "nano-banana-2": {
    id: "gemini-3.1-flash-image",
    name: "Nano Banana 2",
    description: "Previous generation, deprecated by Google. The only model here with 512px.",
  },
  "nano-banana-2-lite": {
    id: "gemini-3.1-flash-lite-image",
    name: "Nano Banana 2 Lite",
    description: "Drafts and fast iteration (~4s). 1K only.",
  },
  "nano-banana-pro": {
    id: "gemini-3-pro-image",
    name: "Nano Banana Pro",
    description: "Hero images, precise text rendering, strongest reference consistency.",
  },
} as const;

export const VIDEO_MODELS = {
  omni: {
    id: "gemini-omni-1.2-flash",
    name: "Gemini Omni 1.2 Flash",
    description: "3-15s, 360p to 4K, native audio, conversational editing.",
  },
} as const;

export const MUSIC_MODELS = {
  "lyria-clip": { id: "lyria-3-clip-preview", name: "Lyria 3 Clip", description: "Default. ~30s music clips." },
  "lyria-4": { id: "lyria-4", name: "Lyria 4", description: "Full-length songs, newest model." },
  "lyria-pro": { id: "lyria-3-pro-preview", name: "Lyria 3 Pro", description: "Full-length songs, previous generation." },
} as const;

export const TTS_MODEL_ID = "gemini-3.8-flash-tts";
export const ENHANCER_MODEL_ID = "gemini-3.1-flash-lite";

const REGISTRIES: Record<ModelKind, Record<string, { id: string }>> = {
  image: IMAGE_MODELS,
  video: VIDEO_MODELS,
  music: MUSIC_MODELS,
  tts: { tts: { id: TTS_MODEL_ID } },
};

const DEFAULTS: Record<ModelKind, string> = {
  image: IMAGE_MODELS["nano-banana-3"].id,
  video: VIDEO_MODELS.omni.id,
  music: MUSIC_MODELS["lyria-clip"].id,
  tts: TTS_MODEL_ID,
};

/** Error text when a known image model has no such resolution; undefined when fine or unknown. */
export function unsupportedResolution(modelId: string, resolution: string | undefined): string | undefined {
  const tiers = PRICING.image[modelId];
  if (!resolution || !tiers || Object.hasOwn(tiers, resolution)) return undefined;
  return `${modelId} does not support ${resolution}. Supported: ${Object.keys(tiers).join(", ")}.`;
}

/** Friendly name → model ID; raw IDs pass through; undefined → kind default. */
export function resolveModel(input: string | undefined, kind: ModelKind): string {
  if (!input) return DEFAULTS[kind];
  const key = input.toLowerCase().trim().replace(/\s+/g, "-");
  const reg = REGISTRIES[kind];
  if (Object.hasOwn(reg, key)) return reg[key].id;
  return input;
}

// ── Pricing (USD, standard tier; batch = 0.5×) — SPEC §2 ────────────────────
export type ImageResolution = "512px" | "1K" | "2K" | "4K";
export type VideoResolution = "360p" | "720p" | "1080p" | "4k";

export const PRICING = {
  image: {
    "gemini-nano-banana-3": { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 },
    "gemini-3.1-flash-image": { "512px": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151 },
    "gemini-3.1-flash-lite-image": { "1K": 0.0336 },
    "gemini-3-pro-image": { "1K": 0.134, "2K": 0.134, "4K": 0.24 },
  } as Record<string, Partial<Record<ImageResolution, number>>>,
  videoPerSecond: {
    "gemini-omni-1.2-flash": { "360p": 0.023, "720p": 0.07, "1080p": 0.104, "4k": 0.209 },
  } as Record<string, Partial<Record<VideoResolution, number>>>,
  music: { "lyria-3-clip-preview": 0.04, "lyria-4": 0.1, "lyria-3-pro-preview": 0.08 } as Record<string, number>,
  // Rates from 2027-01-01. Until then Google charges half, so estimates run high, never low.
  tts: { textInPerMTok: 1.0, audioOutPerMTok: 18.0 },
  batchMultiplier: 0.5,
} as const;

export const ASPECT_RATIOS = [
  "1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9",
] as const;

export const VIDEO_ASPECT_RATIOS = ["16:9", "9:16"] as const;
export const OMNI_DEFAULT_SECONDS = 8; // always sent on generation, so the estimate matches the request
export const OMNI_MAX_KEYFRAME_SECONDS = 10; // first→last frame clips
export const OMNI_MAX_TOTAL_SECONDS = 30; // a clip plus all its extensions
export const OMNI_MAX_UPLOAD_SECONDS = 10; // source clips sent for editing or extension
export const OMNI_ASSUMED_SECONDS = 10; // edits keep the source length; inputs are documented as ≤10s
export const MAX_REFERENCE_IMAGES = 14; // images
export const VIDEO_MAX_REFERENCE_IMAGES = 6;
export const SAFE_TIMEOUT_MS = 50_000;
export const BATCH_POLL_INTERVAL_MS = 60_000;
export const BATCH_POLL_DEADLINE_MS = 26 * 3_600_000; // stop polling a batch after 26h (target turnaround is ≤24h)

// Inline media cap: MCP tool responses embed images as base64 text blocks; a raw file above
// ~4MB becomes ~5.6M base64 chars, which risks blowing client/context limits. Above this
// threshold, tools skip the inline image block and point the caller at the on-disk filePath
// (or url) instead via a "note" field. Two thresholds because the two call sites have
// different data on hand: jobs.ts stats a file already on disk (raw bytes); shared.ts's
// completeResponse already holds an in-memory base64 string (no disk round-trip needed).
export const INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024; // 4MB, checked via fs.stat on the saved file
export const INLINE_IMAGE_MAX_BASE64_CHARS = 5_600_000; // ~4MB of base64 text, checked on the in-memory blob

export const DEFAULT_MEDIA_DIR = path.join(os.homedir(), "media");
