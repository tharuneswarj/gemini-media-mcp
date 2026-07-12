/**
 * gemini-media-mcp — model registries, pricing, limits.
 * All model IDs live HERE and nowhere else. Preview IDs drift; update this file only.
 * Verified against ai.google.dev docs on 2026-07-11 (see SPEC §2).
 */
import * as os from "node:os";
import * as path from "node:path";

export type ModelKind = "image" | "video" | "music" | "tts";

export const IMAGE_MODELS = {
  "nano-banana-2": {
    id: "gemini-3.1-flash-image",
    name: "Nano Banana 2",
    description: "Default. Best balance of quality/speed/cost. 4K capable. Supports video-to-image.",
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
    id: "gemini-omni-flash-preview",
    name: "Gemini Omni Flash",
    api: "interactions" as const,
    description: "Default. 3-10s, 720p, native audio, conversational editing. Cheap and fast.",
  },
  veo: {
    id: "veo-3.1-generate-preview",
    name: "Veo 3.1",
    api: "veo" as const,
    description: "Highest quality. 4/6/8s, up to 4K, first/last frame, refs, extension.",
  },
  "veo-fast": {
    id: "veo-3.1-fast-generate-preview",
    name: "Veo 3.1 Fast",
    api: "veo" as const,
    description: "Veo features at a fraction of the price.",
  },
  "veo-lite": {
    id: "veo-3.1-lite-generate-preview",
    name: "Veo 3.1 Lite",
    api: "veo" as const,
    description: "Cheapest Veo. No 4K, no extension.",
  },
} as const;

export const MUSIC_MODELS = {
  "lyria-clip": { id: "lyria-3-clip-preview", name: "Lyria 3 Clip", description: "~30s music clips." },
  "lyria-pro": { id: "lyria-3-pro-preview", name: "Lyria 3 Pro", description: "Full-length songs." },
} as const;

export const TTS_MODEL_ID = "gemini-3.1-flash-tts-preview";
export const ENHANCER_MODEL_ID = "gemini-3.1-flash-lite";

const REGISTRIES: Record<ModelKind, Record<string, { id: string }>> = {
  image: IMAGE_MODELS,
  video: VIDEO_MODELS,
  music: MUSIC_MODELS,
  tts: { tts: { id: TTS_MODEL_ID } },
};

const DEFAULTS: Record<ModelKind, string> = {
  image: IMAGE_MODELS["nano-banana-2"].id,
  video: VIDEO_MODELS.omni.id,
  music: MUSIC_MODELS["lyria-clip"].id,
  tts: TTS_MODEL_ID,
};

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
export type VideoResolution = "720p" | "1080p" | "4k";

export const PRICING = {
  image: {
    "gemini-3.1-flash-image": { "512px": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151 },
    "gemini-3.1-flash-lite-image": { "1K": 0.0336 },
    "gemini-3-pro-image": { "1K": 0.134, "2K": 0.134, "4K": 0.24 },
  } as Record<string, Partial<Record<ImageResolution, number>>>,
  videoPerSecond: {
    "gemini-omni-flash-preview": { "720p": 0.1 },
    "veo-3.1-generate-preview": { "720p": 0.4, "1080p": 0.4, "4k": 0.6 },
    "veo-3.1-fast-generate-preview": { "720p": 0.1, "1080p": 0.12, "4k": 0.3 },
    "veo-3.1-lite-generate-preview": { "720p": 0.05, "1080p": 0.08 },
  } as Record<string, Partial<Record<VideoResolution, number>>>,
  music: { "lyria-3-clip-preview": 0.04, "lyria-3-pro-preview": 0.08 } as Record<string, number>,
  tts: { textInPerMTok: 1.0, audioOutPerMTok: 20.0 },
  batchMultiplier: 0.5,
} as const;

export const ASPECT_RATIOS = [
  "1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9",
] as const;

export const VIDEO_ASPECT_RATIOS = ["16:9", "9:16"] as const;
export const VEO_DURATIONS = [4, 6, 8] as const;
export const OMNI_ASSUMED_SECONDS = 10; // Omni duration is model-chosen (3-10s); estimate worst case
export const MAX_REFERENCE_IMAGES = 14; // images; Veo caps at 3 (enforced in video tool)
export const VEO_MAX_REFERENCE_IMAGES = 3;
export const SAFE_TIMEOUT_MS = 50_000;
export const VEO_POLL_INTERVAL_MS = 10_000;
export const VEO_POLL_DEADLINE_MS = 15 * 60_000; // stop polling a Veo operation after 15min (~6min is the documented worst case)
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

export const DEFAULT_MEDIA_DIR = path.join(os.homedir(), "gemini-media");
