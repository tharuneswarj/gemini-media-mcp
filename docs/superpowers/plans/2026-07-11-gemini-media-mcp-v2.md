# gemini-media-mcp v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repair the dead image models and expand the server into a full Gemini media MCP — images, video (Omni + Veo 3.1), music, TTS, batch, persistent jobs, cost system — per the approved spec at `docs/superpowers/specs/2026-07-11-gemini-media-mcp-v2-design.md`.

**Architecture:** Core-plus-adapters: `core/` holds provider logic (bytes in/bytes out, no fs, no env), `storage/` abstracts persistence (local disk now, R2 later), `tools/` is thin MCP glue over a shared runner. Async work lives in a persistent job registry that resumes after restarts.

**Tech Stack:** TypeScript (ES2022, NodeNext), `@modelcontextprotocol/sdk`, `@google/genai` ≥ 2.11, `zod`, `vitest` (new), `tsx` for scripts. Node ≥ 18. Windows dev machine — all commands work in Git Bash.

**Branch note:** Work happens in-place on branch `feat/v2-media` (not a worktree): the user's MCP client config points at this repo path for interactive E2E.

**Testing philosophy (from spec §8):** TDD with vitest for pure logic (cost, config/brand merge, registry, storage naming/sidecars, error classification, sessions). API-calling modules and MCP glue are verified by typecheck + the gated smoke script + interactive E2E — do NOT write mocked unit tests for Gemini API calls.

**Spec references:** `SPEC §N` refers to sections of `docs/superpowers/specs/2026-07-11-gemini-media-mcp-v2-design.md`. Read §2 (verified API facts) before Tasks 8–13.

---

## File structure

```
src/
  index.ts                    MODIFY  entry: env → config → deps → server → stdio; startup resume
  server.ts                   CREATE  buildServer(deps) — registers all tools
  config.ts                   CREATE  loadConfig(env), loadBrandKits(), applyBrand()
  constants.ts                MODIFY  model registries (image/video/audio/text), PRICING, ratios, defaults
  types.ts                    MODIFY  shared types (GenResult, JobRecord, ClassifiedError, …)
  core/
    cost.ts                   CREATE  estimateCost, checkBudget, fitCountToBudget, formatCost
    errors.ts                 CREATE  classifyGeminiError
    sessions.ts               CREATE  SessionStore (.state/sessions.json)
    jobs/registry.ts          CREATE  JobRegistry (.state/jobs.json) + spend ledger
    storage/types.ts          CREATE  StorageAdapter interface
    storage/local-disk.ts     CREATE  disk impl (replaces services/image-storage.ts)
    gemini/client.ts          CREATE  makeGeminiClient(apiKey)
    gemini/interactions.ts    CREATE  Interactions API wrapper (SDK if present, REST fallback)
    gemini/files.ts           CREATE  Files API upload + wait-for-ACTIVE + authed download
    gemini/images.ts          CREATE  generate/edit/refs (generateContent) + refine (interactions)
    gemini/video-veo.ts       CREATE  Veo LRO: start/poll/download/extend
    gemini/video-omni.ts      CREATE  Omni generate + conversational edit
    gemini/music.ts           CREATE  Lyria 3
    gemini/tts.ts             CREATE  TTS + PCM→WAV
    gemini/batch.ts           CREATE  Batch API submit/poll/collect
    gemini/prompt-enhancer.ts CREATE  flash-lite prompt expansion
  tools/
    shared.ts                 CREATE  runInteractiveImage() + save/respond helpers (the DRY heart of the tool layer)
    poster.ts                 CREATE  optional ffmpeg poster-frame extraction (soft dependency)
    images.ts                 CREATE  5 image tools
    video.ts                  CREATE  3 video tools + background runners + startup resume
    audio.ts                  CREATE  2 audio tools
    batch.ts                  CREATE  1 batch tool + runner + resume
    jobs.ts                   CREATE  get_job, list_jobs, status
    info.ts                   CREATE  list_models, list_media, list_references, brand_kits
  services/                   DELETE at Task 10 (gemini-client.ts, image-storage.ts superseded)
tests/
  models.test.ts  cost.test.ts  config.test.ts  storage.test.ts  errors.test.ts
  registry.test.ts  sessions.test.ts  interactions.test.ts  wav.test.ts
scripts/
  smoke.ts                    CREATE  gated real-API smoke (~$0.50)
  probe-sdk.ts                CREATE  one-off: does installed SDK expose interactions?
vitest.config.ts              CREATE
package.json                  MODIFY  rename → gemini-media-mcp, deps, scripts
README.md CHANGELOG.md docs/workflows.md .env.example   Task 16
```

Dependency injection shape used everywhere (defined in Task 1, `types.ts`):

```ts
export interface Deps {
  config: Config;
  storage: StorageAdapter;
  registry: JobRegistry;
  sessions: SessionStore;
  ai: GoogleGenAI;
  brands: Record<string, BrandKit>;
}
```

---

### Task 0: Branch, dependencies, SDK probe, test harness

**Files:**
- Modify: `package.json`
- Create: `vitest.config.ts`, `scripts/probe-sdk.ts`

- [ ] **Step 1: Branch + install**

```bash
git checkout -b feat/v2-media
npm install @google/genai@latest
npm install -D vitest tsx
```

- [ ] **Step 2: Update package.json** — rename and add scripts. Final content (preserve existing `dependencies` versions npm just wrote):

```json
{
  "name": "gemini-media-mcp",
  "version": "2.0.0",
  "description": "Gemini media MCP server — images, video (Omni + Veo), music, TTS, batch — with persistent jobs and cost controls",
  "type": "module",
  "bin": { "gemini-media-mcp": "dist/index.js" },
  "main": "dist/index.js",
  "scripts": {
    "build": "tsc",
    "start": "node dist/index.js",
    "dev": "tsx src/index.ts",
    "test": "vitest run",
    "test:watch": "vitest",
    "smoke": "tsx scripts/smoke.ts",
    "typecheck": "tsc --noEmit"
  },
  "engines": { "node": ">=18" }
}
```

(Keep the existing `dependencies`/`devDependencies` blocks as npm updated them; keep `license`, `author`, repository fields, updating repo URL to `gemini-media-mcp`.)

- [ ] **Step 3: vitest.config.ts**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
  },
});
```

- [ ] **Step 4: SDK probe** — `scripts/probe-sdk.ts`:

```ts
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: "probe-only" });
const anyAi = ai as unknown as Record<string, unknown>;
console.log("SDK version:", (await import("@google/genai/package.json", { with: { type: "json" } })).default.version);
console.log("interactions API present:", typeof (anyAi.interactions as { create?: unknown } | undefined)?.create === "function");
console.log("batches API present:", typeof (anyAi.batches as { create?: unknown } | undefined)?.create === "function");
console.log("generateVideos present:", typeof (ai.models as unknown as Record<string, unknown>).generateVideos === "function");
```

Run: `npx tsx scripts/probe-sdk.ts`
Expected: prints SDK version and three booleans. **Record the output in the commit message.** If `interactions` is `false`, the REST fallback in Task 7 carries Omni/refine (the wrapper handles both — no plan change needed). If `generateVideos` is `false`, STOP and check the SDK changelog before proceeding to Task 11.

- [ ] **Step 5: Verify build + tests still run**

```bash
npm run typecheck && npx vitest run --passWithNoTests
```

Expected: typecheck passes (v1 code untouched), vitest exits 0 with no tests.

- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "chore: v2 scaffold — rename to gemini-media-mcp, SDK bump, vitest, SDK probe"
```

---

### Task 1: Model registry, pricing, shared types

**Files:**
- Modify: `src/constants.ts` (full rewrite below)
- Modify: `src/types.ts` (full rewrite below)
- Test: `tests/models.test.ts`

- [ ] **Step 1: Write failing tests** — `tests/models.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { resolveModel, IMAGE_MODELS, VIDEO_MODELS, PRICING } from "../src/constants.js";

describe("resolveModel", () => {
  it("resolves friendly image names", () => {
    expect(resolveModel("nano-banana-2", "image")).toBe("gemini-3.1-flash-image");
    expect(resolveModel("nano-banana-2-lite", "image")).toBe("gemini-3.1-flash-lite-image");
    expect(resolveModel("nano-banana-pro", "image")).toBe("gemini-3-pro-image");
  });
  it("resolves friendly video names, omni is default", () => {
    expect(resolveModel(undefined, "video")).toBe("gemini-omni-flash-preview");
    expect(resolveModel("veo-fast", "video")).toBe("veo-3.1-fast-generate-preview");
  });
  it("passes raw IDs through", () => {
    expect(resolveModel("gemini-9-experimental", "image")).toBe("gemini-9-experimental");
  });
  it("defaults image model to nano-banana-2", () => {
    expect(resolveModel(undefined, "image")).toBe("gemini-3.1-flash-image");
  });
  it("has pricing for every registered model", () => {
    for (const m of Object.values(IMAGE_MODELS)) expect(PRICING.image[m.id]).toBeDefined();
    for (const m of Object.values(VIDEO_MODELS)) expect(PRICING.videoPerSecond[m.id]).toBeDefined();
  });
});
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/models.test.ts` → FAIL (`resolveModel` not exported).

- [ ] **Step 3: Rewrite `src/constants.ts`**

```ts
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
  "lyria-clip": { id: "lyria-3-clip-preview", name: "Lyria 3 Clip", description: "Music clips up to 30s." },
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
  if (key in reg) return reg[key].id;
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
export const BATCH_POLL_INTERVAL_MS = 60_000;

export const DEFAULT_MEDIA_DIR = path.join(os.homedir(), "gemini-media");
```

- [ ] **Step 4: Rewrite `src/types.ts`**

```ts
import type { GoogleGenAI } from "@google/genai";
import type { BrandKit, Config } from "./config.js";
import type { StorageAdapter } from "./core/storage/types.js";
import type { JobRegistry } from "./core/jobs/registry.js";
import type { SessionStore } from "./core/sessions.js";

// ── Errors ───────────────────────────────────────────────────────────────────
export type ErrorKind =
  | "safety" | "quota" | "overloaded" | "invalid_model"
  | "expired_session" | "invalid_input" | "network" | "unknown";

export interface ClassifiedError {
  kind: ErrorKind;
  message: string;   // what happened
  guidance: string;  // what to do about it
}

// ── Generation results (core layer) ─────────────────────────────────────────
export interface MediaBlob {
  base64Data: string;
  mimeType: string;
}

export interface GenResult {
  success: boolean;
  model: string;
  prompt: string;
  media: MediaBlob[];
  textResponse?: string;
  interactionId?: string; // set when produced via the Interactions API
  error?: ClassifiedError;
}

// ── Storage layer ────────────────────────────────────────────────────────────
export type MediaKind = "image" | "video" | "audio";

export interface SavedMedia {
  filePath: string;
  filename: string;
  mimeType: string;
  url: string | null; // always null on local disk; R2 presigned URL later
}

export interface Sidecar {
  prompt: string;
  model: string;
  params: Record<string, unknown>;
  estimated_cost: number;
  created: string;
  job_id?: string;
  session_id?: string;
  source_files?: string[];
}

export interface MediaListing {
  filename: string;
  filePath: string;
  kind: MediaKind;
  size: number;
  created: Date;
  promptSnippet?: string; // from sidecar, if present
}

// ── Jobs ─────────────────────────────────────────────────────────────────────
export type JobKind = "image-bg" | "video-veo" | "video-omni" | "music" | "batch";
export type JobState = "pending" | "running" | "retrying" | "complete" | "failed";

export interface JobRecord {
  id: string;
  kind: JobKind;
  state: JobState;
  model: string;
  prompt: string;
  remoteRef?: string; // Veo operation name / batch job name / remote file name
  attempts: number;
  estimatedCost: number;
  created: string; // ISO
  updated: string; // ISO
  outputs: string[]; // absolute file paths
  error?: ClassifiedError;
  meta?: Record<string, unknown>; // prefix, outputDir, params — whatever finalization needs
}

// ── Sessions (multi-turn refinement) ─────────────────────────────────────────
export interface SessionRecord {
  sessionId: string;
  model: string;
  lastInteractionId: string;
  mediaKind: MediaKind;
  lastOutputPath: string;
  created: string;
  updated: string;
}

// ── Dependency injection ─────────────────────────────────────────────────────
export interface Deps {
  config: Config;
  storage: StorageAdapter;
  registry: JobRegistry;
  sessions: SessionStore;
  ai: GoogleGenAI;
  brands: Record<string, BrandKit>; // loaded from brands.json at startup
}
```

- [ ] **Step 5: Run tests** — `npx vitest run tests/models.test.ts` → PASS (types.ts won't compile yet since config/storage/registry/sessions don't exist — that's fine for vitest since models.test.ts doesn't import types.ts; `npm run typecheck` is expected to fail until Task 6. Do NOT run typecheck as a gate again until Task 6.)

- [ ] **Step 6: Commit**

```bash
git add src/constants.ts src/types.ts tests/models.test.ts
git commit -m "feat: v2 model registries, pricing table, shared types"
```

---

### Task 2: Cost engine (TDD)

**Files:**
- Create: `src/core/cost.ts`
- Test: `tests/cost.test.ts`

- [ ] **Step 1: Write failing tests** — `tests/cost.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { estimateCost, checkBudget, fitCountToBudget, formatCost } from "../src/core/cost.js";

describe("estimateCost", () => {
  it("prices images by model and resolution", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-image", resolution: "1K" })).toBeCloseTo(0.067);
    expect(estimateCost({ kind: "image", model: "gemini-3-pro-image", resolution: "4K" })).toBeCloseTo(0.24);
  });
  it("multiplies by count and applies batch discount", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-lite-image", resolution: "1K", count: 10, batch: true }))
      .toBeCloseTo(0.168);
  });
  it("falls back to the most expensive tier for unknown resolution", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-image", resolution: undefined })).toBeCloseTo(0.067); // default 1K
  });
  it("returns 0 for unknown models (estimate unavailable, never blocks)", () => {
    expect(estimateCost({ kind: "image", model: "mystery-model", resolution: "1K" })).toBe(0);
  });
  it("prices video per second", () => {
    expect(estimateCost({ kind: "video", model: "veo-3.1-generate-preview", resolution: "4k", durationSeconds: 8 })).toBeCloseTo(4.8);
    expect(estimateCost({ kind: "video", model: "gemini-omni-flash-preview", resolution: "720p", durationSeconds: 10 })).toBeCloseTo(1.0);
  });
  it("prices music per song and tts by heuristic", () => {
    expect(estimateCost({ kind: "music", model: "lyria-3-clip-preview" })).toBeCloseTo(0.04);
    const tts = estimateCost({ kind: "tts", textChars: 1500 });
    expect(tts).toBeGreaterThan(0);
    expect(tts).toBeLessThan(0.2);
  });
});

describe("checkBudget", () => {
  const config = { costConfirmThresholdUsd: 1.0, inrRate: null } as never;
  it("passes cheap calls", () => {
    expect(checkBudget(0.067, false, config)).toEqual({ ok: true });
  });
  it("blocks expensive calls without confirm_cost", () => {
    const r = checkBudget(4.8, false, config);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("confirm_cost");
  });
  it("passes expensive calls with confirm_cost", () => {
    expect(checkBudget(4.8, true, config)).toEqual({ ok: true });
  });
});

describe("fitCountToBudget", () => {
  it("keeps count when it fits", () => {
    expect(fitCountToBudget(0.067, 3, 1.0)).toEqual({ count: 3 });
  });
  it("trims count to fit and explains", () => {
    const r = fitCountToBudget(0.067, 30, 0.5);
    expect(r.count).toBe(7);
    expect(r.message).toContain("trimmed");
  });
  it("returns 0 when even one does not fit", () => {
    expect(fitCountToBudget(4.8, 2, 1.0).count).toBe(0);
  });
});

describe("formatCost", () => {
  it("formats USD", () => {
    expect(formatCost(0.067, { inrRate: null } as never)).toBe("$0.067");
  });
  it("appends INR when rate configured", () => {
    expect(formatCost(1.0, { inrRate: 90 } as never)).toBe("$1.00 (~₹90.00)");
  });
});
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/cost.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement `src/core/cost.ts`**

```ts
import { PRICING, OMNI_ASSUMED_SECONDS, type ImageResolution, type VideoResolution } from "../constants.js";
import type { Config } from "../config.js";

export type CostInput =
  | { kind: "image"; model: string; resolution: ImageResolution | undefined; count?: number; batch?: boolean }
  | { kind: "video"; model: string; resolution: VideoResolution | undefined; durationSeconds?: number }
  | { kind: "music"; model: string }
  | { kind: "tts"; textChars: number };

/** Estimated USD cost. Unknown models estimate to 0 — we never block what we can't price. */
export function estimateCost(input: CostInput): number {
  switch (input.kind) {
    case "image": {
      const tiers = PRICING.image[input.model];
      if (!tiers) return 0;
      const unit = tiers[input.resolution ?? "1K"] ?? Math.max(...Object.values(tiers));
      const mult = input.batch ? PRICING.batchMultiplier : 1;
      return unit * (input.count ?? 1) * mult;
    }
    case "video": {
      const tiers = PRICING.videoPerSecond[input.model];
      if (!tiers) return 0;
      const perSec = tiers[input.resolution ?? "720p"] ?? Math.max(...Object.values(tiers));
      return perSec * (input.durationSeconds ?? OMNI_ASSUMED_SECONDS);
    }
    case "music":
      return PRICING.music[input.model] ?? 0;
    case "tts": {
      // Heuristic: ~15 chars/sec speech, ~25 audio tokens/sec, chars/4 text tokens.
      const seconds = input.textChars / 15;
      const audioTok = seconds * 25;
      const textTok = input.textChars / 4;
      return (audioTok / 1e6) * PRICING.tts.audioOutPerMTok + (textTok / 1e6) * PRICING.tts.textInPerMTok;
    }
  }
}

export function checkBudget(
  estimateUsd: number,
  confirmCost: boolean,
  config: Pick<Config, "costConfirmThresholdUsd" | "inrRate">
): { ok: true } | { ok: false; message: string } {
  if (confirmCost || estimateUsd <= config.costConfirmThresholdUsd) return { ok: true };
  return {
    ok: false,
    message:
      `This call is estimated at ${formatCost(estimateUsd, config)}, above the ` +
      `${formatCost(config.costConfirmThresholdUsd, config)} confirmation threshold. ` +
      `Re-run with confirm_cost: true to proceed.`,
  };
}

export function fitCountToBudget(
  unitCostUsd: number,
  requestedCount: number,
  maxBudgetUsd: number
): { count: number; message?: string } {
  if (unitCostUsd <= 0) return { count: requestedCount };
  const affordable = Math.floor(maxBudgetUsd / unitCostUsd);
  if (affordable >= requestedCount) return { count: requestedCount };
  return {
    count: affordable,
    message:
      `max_budget $${maxBudgetUsd.toFixed(2)} covers ${affordable} of ${requestedCount} requested ` +
      `at $${unitCostUsd.toFixed(3)} each — trimmed to ${affordable}.`,
  };
}

export function formatCost(usd: number, config: Pick<Config, "inrRate">): string {
  const dollars = usd < 0.1 && usd > 0 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
  if (!config.inrRate) return dollars;
  return `${dollars} (~₹${(usd * config.inrRate).toFixed(2)})`;
}
```

Note: `formatCost(0.067)` renders `$0.067` (3 decimals under $0.10) — matches the test.

- [ ] **Step 4: Run tests** — `npx vitest run tests/cost.test.ts` → PASS. (It imports `Config` type-only from config.ts which doesn't exist yet — vitest strips types, but to keep the import valid create the file in Task 4; for now the type-only import is against `../config.js` which will exist by typecheck time. If vitest errors on resolution, temporarily inline `type Config = { costConfirmThresholdUsd: number; inrRate: number | null }` — Task 4 replaces it with the real import.)

Simpler and preferred: define the two-field structural type inline in cost.ts as shown in the tests (`Pick<Config,...>` usage stays). If the `../config.js` import blocks the test run, use:

```ts
// TEMPORARY until Task 4 (config.ts) exists — then switch to: import type { Config } from "../config.js";
type Config = { costConfirmThresholdUsd: number; inrRate: number | null };
```

- [ ] **Step 5: Commit**

```bash
git add src/core/cost.ts tests/cost.test.ts
git commit -m "feat: cost engine — estimates, confirm gate, budget trimming, INR display"
```

---

### Task 3: Storage adapter (TDD)

**Files:**
- Create: `src/core/storage/types.ts`, `src/core/storage/local-disk.ts`
- Test: `tests/storage.test.ts`

- [ ] **Step 1: Write `src/core/storage/types.ts`** (interface first — it's the contract everything else compiles against):

```ts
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
  /** JSON state files under .state/ (jobs.json, sessions.json). */
  readState<T>(name: string): Promise<T | null>;
  writeStateAtomic(name: string, data: unknown): Promise<void>;
  /** User-authored JSON at the media root (brands.json). */
  readRootJson<T>(name: string): Promise<T | null>;
  listMedia(opts: { outputDir?: string; type?: MediaKind | "all"; limit: number }): Promise<MediaListing[]>;
  /** Load up to maxImages from a reference folder (newest first). */
  loadReferenceImages(folderPath: string, maxImages: number): Promise<Array<{ base64Data: string; mimeType: string; filename: string }>>;
  /** Scan a base dir (default <root>/references) for folders containing images, two levels deep. */
  listReferenceFolders(baseDir?: string): Promise<Array<{ name: string; path: string; imageCount: number }>>;
}
```

- [ ] **Step 2: Write failing tests** — `tests/storage.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";

let dir: string;
let storage: LocalDiskStorage;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmm-test-"));
  storage = new LocalDiskStorage(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const png = Buffer.from("89504e470d0a1a0a", "hex");

describe("LocalDiskStorage", () => {
  it("saves media into kind subfolders with prefixed timestamped names", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "logo" });
    expect(saved.filePath).toContain(path.join(dir, "images"));
    expect(saved.filename).toMatch(/^logo_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(_opt\d+)?\.png$/);
    expect(fs.existsSync(saved.filePath)).toBe(true);
    expect(saved.url).toBeNull();
  });
  it("honors absolute output_dir override without subfoldering", async () => {
    const override = path.join(dir, "project-x");
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "hero", outputDir: override });
    expect(path.dirname(saved.filePath)).toBe(override);
  });
  it("suffixes variants with _optN", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "v", index: 2 });
    expect(saved.filename).toContain("_opt3"); // index is 0-based
  });
  it("writes and reads sidecars next to the media file", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "sc" });
    const sidecar = { prompt: "a red fox", model: "m", params: { aspect_ratio: "1:1" }, estimated_cost: 0.05, created: new Date().toISOString() };
    await storage.writeSidecar(saved.filePath, sidecar);
    const read = await storage.readSidecar(saved.filePath);
    expect(read?.prompt).toBe("a red fox");
    expect(fs.existsSync(saved.filePath.replace(/\.png$/, ".json"))).toBe(true);
  });
  it("round-trips state files atomically", async () => {
    await storage.writeStateAtomic("jobs.json", { a: 1 });
    expect(await storage.readState("jobs.json")).toEqual({ a: 1 });
    expect(await storage.readState("missing.json")).toBeNull();
    expect(fs.readdirSync(path.join(dir, ".state")).some((f) => f.endsWith(".tmp"))).toBe(false);
  });
  it("lists media newest-first with sidecar snippets and kind filter", async () => {
    const a = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "one" });
    await storage.writeSidecar(a.filePath, { prompt: "wolf howling at the moon over a ridge", model: "m", params: {}, estimated_cost: 0, created: new Date().toISOString() });
    await storage.saveMedia({ bytes: png, mimeType: "video/mp4", kind: "video", prefix: "clip" });
    const images = await storage.listMedia({ type: "image", limit: 10 });
    expect(images).toHaveLength(1);
    expect(images[0].promptSnippet).toContain("wolf");
    const all = await storage.listMedia({ type: "all", limit: 10 });
    expect(all).toHaveLength(2);
  });
  it("reads files back as base64 with mime detection", async () => {
    const saved = await storage.saveMedia({ bytes: png, mimeType: "image/png", kind: "image", prefix: "rb" });
    const read = await storage.readFileAsBase64(saved.filePath);
    expect(read?.mimeType).toBe("image/png");
    expect(read?.base64Data).toBe(png.toString("base64"));
    expect(await storage.readFileAsBase64(path.join(dir, "nope.png"))).toBeNull();
  });
  it("loads reference folders newest-first with a cap, and lists folders", async () => {
    const refDir = path.join(dir, "references", "mascot");
    fs.mkdirSync(refDir, { recursive: true });
    for (const name of ["a.png", "b.png", "c.png"]) fs.writeFileSync(path.join(refDir, name), png);
    const loaded = await storage.loadReferenceImages(refDir, 2);
    expect(loaded).toHaveLength(2);
    expect(loaded[0].mimeType).toBe("image/png");
    const folders = await storage.listReferenceFolders();
    expect(folders).toEqual([{ name: "mascot", path: refDir, imageCount: 3 }]);
    expect(await storage.loadReferenceImages(path.join(dir, "missing"), 5)).toEqual([]);
  });
});
```

- [ ] **Step 3: Run to verify failure** — `npx vitest run tests/storage.test.ts` → FAIL.

- [ ] **Step 4: Implement `src/core/storage/local-disk.ts`**

```ts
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
```

- [ ] **Step 5: Run tests** — `npx vitest run tests/storage.test.ts` → PASS.

- [ ] **Step 6: Commit**

```bash
git add src/core/storage tests/storage.test.ts
git commit -m "feat: StorageAdapter interface + local-disk impl with sidecars and atomic state"
```

---

### Task 4: Config + brand kits (TDD)

**Files:**
- Create: `src/config.ts`
- Test: `tests/config.test.ts`

- [ ] **Step 1: Write failing tests** — `tests/config.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { loadConfig, applyBrand, type BrandKit } from "../src/config.js";

describe("loadConfig", () => {
  it("requires GEMINI_API_KEY", () => {
    expect(() => loadConfig({})).toThrow(/GEMINI_API_KEY/);
  });
  it("applies defaults", () => {
    const c = loadConfig({ GEMINI_API_KEY: "k" });
    expect(c.mediaDir).toContain("gemini-media");
    expect(c.costConfirmThresholdUsd).toBe(1.0);
    expect(c.inrRate).toBeNull();
    expect(c.retryMaxAttempts).toBe(3);
  });
  it("honors env overrides including legacy IMAGE_OUTPUT_DIR", () => {
    const c = loadConfig({
      GEMINI_API_KEY: "k",
      IMAGE_OUTPUT_DIR: "/legacy/dir",
      COST_CONFIRM_THRESHOLD_USD: "2.5",
      COST_DISPLAY_INR_RATE: "88",
      RETRY_MAX_ATTEMPTS: "5",
    });
    expect(c.mediaDir).toBe("/legacy/dir");
    expect(c.costConfirmThresholdUsd).toBe(2.5);
    expect(c.inrRate).toBe(88);
    expect(c.retryMaxAttempts).toBe(5);
  });
  it("prefers MEDIA_OUTPUT_DIR over IMAGE_OUTPUT_DIR", () => {
    const c = loadConfig({ GEMINI_API_KEY: "k", MEDIA_OUTPUT_DIR: "/new", IMAGE_OUTPUT_DIR: "/old" });
    expect(c.mediaDir).toBe("/new");
  });
});

describe("applyBrand", () => {
  const kit: BrandKit = {
    reference_folder: "references/tiny-leaves",
    style_prefix: "Soft natural light.",
    default_aspect_ratio: "4:5",
    default_model: "nano-banana-2",
    default_resolution: "2K",
  };
  it("fills gaps from the kit and prefixes style onto the prompt", () => {
    const merged = applyBrand({ prompt: "microgreens on a plate" }, kit);
    expect(merged.prompt).toBe("Soft natural light. microgreens on a plate");
    expect(merged.aspect_ratio).toBe("4:5");
    expect(merged.model).toBe("nano-banana-2");
    expect(merged.resolution).toBe("2K");
    expect(merged.reference_folder).toBe("references/tiny-leaves");
  });
  it("never overrides explicit args", () => {
    const merged = applyBrand(
      { prompt: "x", aspect_ratio: "1:1", model: "nano-banana-pro", resolution: "4K", reference_folder: "/mine" },
      kit
    );
    expect(merged.aspect_ratio).toBe("1:1");
    expect(merged.model).toBe("nano-banana-pro");
    expect(merged.resolution).toBe("4K");
    expect(merged.reference_folder).toBe("/mine");
  });
  it("no-ops without a kit", () => {
    expect(applyBrand({ prompt: "x" }, undefined)).toEqual({ prompt: "x" });
  });
});
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/config.test.ts` → FAIL.

- [ ] **Step 3: Implement `src/config.ts`**

```ts
import { DEFAULT_MEDIA_DIR } from "./constants.js";
import type { StorageAdapter } from "./core/storage/types.js";

export interface Config {
  apiKey: string;
  mediaDir: string;
  costConfirmThresholdUsd: number;
  inrRate: number | null;
  retryMaxAttempts: number;
}

export interface BrandKit {
  reference_folder?: string;
  style_prefix?: string;
  default_aspect_ratio?: string;
  default_model?: string;
  default_resolution?: string;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY environment variable is required. Get a key at https://aistudio.google.com/apikey");
  }
  const num = (v: string | undefined, fallback: number): number => {
    const n = v === undefined ? NaN : Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    apiKey,
    mediaDir: env.MEDIA_OUTPUT_DIR ?? env.IMAGE_OUTPUT_DIR ?? DEFAULT_MEDIA_DIR,
    costConfirmThresholdUsd: num(env.COST_CONFIRM_THRESHOLD_USD, 1.0),
    inrRate: env.COST_DISPLAY_INR_RATE ? num(env.COST_DISPLAY_INR_RATE, 0) || null : null,
    retryMaxAttempts: num(env.RETRY_MAX_ATTEMPTS, 3),
  };
}

/** brands.json lives at the media-dir root (user-authored); absent file → no kits. */
export async function loadBrandKits(storage: StorageAdapter): Promise<Record<string, BrandKit>> {
  return (await storage.readRootJson<Record<string, BrandKit>>("brands.json")) ?? {};
}

export interface Brandable {
  prompt: string;
  aspect_ratio?: string;
  model?: string;
  resolution?: string;
  reference_folder?: string;
}

export function applyBrand<T extends Brandable>(params: T, kit: BrandKit | undefined): T {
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
```

- [ ] **Step 4: Run tests** — `npx vitest run tests/config.test.ts` → PASS. Then switch `src/core/cost.ts` to `import type { Config } from "../config.js";` (remove the temporary inline type) and re-run `npx vitest run tests/cost.test.ts` → still PASS.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts tests/config.test.ts src/core/cost.ts
git commit -m "feat: config loading with env overrides + mechanical brand kits"
```

---

### Task 5: Error classification (TDD)

**Files:**
- Create: `src/core/errors.ts`
- Test: `tests/errors.test.ts`

- [ ] **Step 1: Write failing tests** — `tests/errors.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { classifyGeminiError, isRetryable } from "../src/core/errors.js";

describe("classifyGeminiError", () => {
  it("classifies quota (429)", () => {
    const e = classifyGeminiError(new Error("got status: 429 . RESOURCE_EXHAUSTED: quota exceeded"));
    expect(e.kind).toBe("quota");
    expect(e.guidance).toContain("aistudio.google.com/rate-limit");
  });
  it("classifies overload (503)", () => {
    expect(classifyGeminiError(new Error("503 UNAVAILABLE: The model is overloaded")).kind).toBe("overloaded");
  });
  it("classifies safety blocks", () => {
    expect(classifyGeminiError(new Error("Response blocked: SAFETY")).kind).toBe("safety");
    expect(classifyGeminiError(new Error("PROHIBITED_CONTENT")).kind).toBe("safety");
  });
  it("classifies unknown models", () => {
    expect(classifyGeminiError(new Error("404 NOT_FOUND: models/gemini-9 is not found")).kind).toBe("invalid_model");
  });
  it("classifies expired interactions", () => {
    expect(classifyGeminiError(new Error("Interaction ix_123 not found or expired")).kind).toBe("expired_session");
  });
  it("classifies network failures", () => {
    expect(classifyGeminiError(new Error("fetch failed: ECONNRESET")).kind).toBe("network");
  });
  it("falls back to unknown with the original message", () => {
    const e = classifyGeminiError(new Error("mystery"));
    expect(e.kind).toBe("unknown");
    expect(e.message).toContain("mystery");
  });
  it("handles non-Error throws", () => {
    expect(classifyGeminiError("string boom").kind).toBe("unknown");
  });
});

describe("isRetryable", () => {
  it("retries overload, quota, network only", () => {
    expect(isRetryable("overloaded")).toBe(true);
    expect(isRetryable("quota")).toBe(true);
    expect(isRetryable("network")).toBe(true);
    expect(isRetryable("safety")).toBe(false);
    expect(isRetryable("invalid_model")).toBe(false);
    expect(isRetryable("expired_session")).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/errors.test.ts` → FAIL.

- [ ] **Step 3: Implement `src/core/errors.ts`**

```ts
import type { ClassifiedError, ErrorKind } from "../types.js";

const RETRYABLE: ReadonlySet<ErrorKind> = new Set(["overloaded", "quota", "network"]);

export function isRetryable(kind: ErrorKind): boolean {
  return RETRYABLE.has(kind);
}

export function classifyGeminiError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);
  const m = message.toLowerCase();

  if (m.includes("interaction") && (m.includes("not found") || m.includes("expired"))) {
    return { kind: "expired_session", message, guidance: "The refinement session expired upstream. Re-run with image_path to start a fresh session from the last output." };
  }
  if (m.includes("safety") || m.includes("prohibited_content") || m.includes("blocked")) {
    return { kind: "safety", message, guidance: "The prompt or an input image was filtered. Rephrase — avoid real-person likenesses and unsafe content." };
  }
  if (m.includes("429") || m.includes("resource_exhausted") || m.includes("quota")) {
    return { kind: "quota", message, guidance: "Rate/quota limit hit. Background jobs auto-retry. Check limits at https://aistudio.google.com/rate-limit" };
  }
  if (m.includes("503") || m.includes("unavailable") || m.includes("overloaded")) {
    return { kind: "overloaded", message, guidance: "Gemini is overloaded. Background jobs auto-retry with backoff; check gemini_status for recovery." };
  }
  if ((m.includes("404") || m.includes("not_found") || m.includes("not found")) && m.includes("model")) {
    return { kind: "invalid_model", message, guidance: "Model ID not recognized — preview IDs drift. Run gemini_list_models and check https://ai.google.dev/gemini-api/docs/models" };
  }
  if (m.includes("fetch failed") || m.includes("econn") || m.includes("etimedout") || m.includes("socket")) {
    return { kind: "network", message, guidance: "Network failure reaching the API. Retried automatically in background jobs." };
  }
  return { kind: "unknown", message, guidance: "Unexpected error. Check the message; if it mentions the model, verify IDs with gemini_list_models." };
}
```

Ordering note: the `expired_session` check runs FIRST — "Interaction … not found" must not fall through to the `invalid_model` 404 branch.

- [ ] **Step 4: Run tests** — `npx vitest run tests/errors.test.ts` → PASS.
- [ ] **Step 5: Commit**

```bash
git add src/core/errors.ts tests/errors.test.ts
git commit -m "feat: classified errors with actionable guidance + retryability"
```

---

### Task 6: Job registry + session store (TDD)

**Files:**
- Create: `src/core/jobs/registry.ts`, `src/core/sessions.ts`
- Test: `tests/registry.test.ts`, `tests/sessions.test.ts`

- [ ] **Step 1: Write failing tests** — `tests/registry.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { JobRegistry } from "../src/core/jobs/registry.js";

let dir: string;
let storage: LocalDiskStorage;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmm-reg-"));
  storage = new LocalDiskStorage(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("JobRegistry", () => {
  it("creates jobs with ids and persists across reload", async () => {
    const reg = await JobRegistry.load(storage);
    const job = await reg.create({ kind: "video-veo", model: "veo-3.1-generate-preview", prompt: "p", estimatedCost: 3.2 });
    expect(job.id).toMatch(/^job_/);
    expect(job.state).toBe("pending");
    const reg2 = await JobRegistry.load(storage);
    expect(reg2.get(job.id)?.prompt).toBe("p");
  });
  it("updates state and rejects unknown ids", async () => {
    const reg = await JobRegistry.load(storage);
    const job = await reg.create({ kind: "image-bg", model: "m", prompt: "p", estimatedCost: 0.05 });
    const updated = await reg.update(job.id, { state: "complete", outputs: ["/x.png"] });
    expect(updated.state).toBe("complete");
    expect(updated.outputs).toEqual(["/x.png"]);
    await expect(reg.update("job_missing", { state: "failed" })).rejects.toThrow(/not found/i);
  });
  it("lists newest first with state filter and limit", async () => {
    const reg = await JobRegistry.load(storage);
    const a = await reg.create({ kind: "image-bg", model: "m", prompt: "a", estimatedCost: 0 });
    await new Promise((r) => setTimeout(r, 5)); // ensure distinct created timestamps
    await reg.create({ kind: "music", model: "m", prompt: "b", estimatedCost: 0 });
    await reg.update(a.id, { state: "complete" });
    expect(reg.list({ state: "complete" })).toHaveLength(1);
    expect(reg.list({ limit: 1 })).toHaveLength(1);
    expect(reg.list({})[0].prompt).toBe("b"); // newest first
  });
  it("reports incomplete jobs for resume", async () => {
    const reg = await JobRegistry.load(storage);
    const a = await reg.create({ kind: "video-veo", model: "m", prompt: "a", estimatedCost: 1 });
    await reg.update(a.id, { state: "running", remoteRef: "operations/op1" });
    const b = await reg.create({ kind: "image-bg", model: "m", prompt: "b", estimatedCost: 0.05 });
    await reg.update(b.id, { state: "complete" });
    const inc = reg.incomplete();
    expect(inc).toHaveLength(1);
    expect(inc[0].remoteRef).toBe("operations/op1");
  });
  it("sums spend for today vs total", async () => {
    const reg = await JobRegistry.load(storage);
    await reg.create({ kind: "image-bg", model: "m", prompt: "now", estimatedCost: 0.05 });
    const old = await reg.create({ kind: "image-bg", model: "m", prompt: "old", estimatedCost: 0.1 });
    await reg.update(old.id, { created: "2020-01-01T00:00:00.000Z" });
    const s = reg.spendSummary();
    expect(s.todayUsd).toBeCloseTo(0.05);
    expect(s.totalUsd).toBeCloseTo(0.15);
  });
  it("computes recent failure stats", async () => {
    const reg = await JobRegistry.load(storage);
    for (let i = 0; i < 3; i++) {
      const j = await reg.create({ kind: "image-bg", model: "m", prompt: `p${i}`, estimatedCost: 0 });
      await reg.update(j.id, i === 0
        ? { state: "complete" }
        : { state: "failed", error: { kind: "overloaded", message: "503", guidance: "" } });
    }
    const stats = reg.recentFailureStats(20);
    expect(stats.total).toBe(3);
    expect(stats.failed).toBe(2);
    expect(stats.overloaded).toBe(2);
  });
});
```

And `tests/sessions.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { SessionStore } from "../src/core/sessions.js";

let dir: string;
let storage: LocalDiskStorage;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmm-ses-"));
  storage = new LocalDiskStorage(dir);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("SessionStore", () => {
  it("creates, persists, and updates sessions", async () => {
    const store = await SessionStore.load(storage);
    const s = await store.create({ model: "gemini-3.1-flash-image", mediaKind: "image", lastInteractionId: "ix_1", lastOutputPath: "/a.png" });
    expect(s.sessionId).toMatch(/^ses_/);
    await store.update(s.sessionId, { lastInteractionId: "ix_2", lastOutputPath: "/b.png" });
    const store2 = await SessionStore.load(storage);
    expect(store2.get(s.sessionId)?.lastInteractionId).toBe("ix_2");
    expect(store2.get("ses_missing")).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run tests/registry.test.ts tests/sessions.test.ts` → FAIL (modules not found).

- [ ] **Step 3: Implement `src/core/jobs/registry.ts`**

```ts
import type { ClassifiedError, JobKind, JobRecord, JobState } from "../../types.js";
import type { StorageAdapter } from "../storage/types.js";

const INCOMPLETE: ReadonlySet<JobState> = new Set(["pending", "running", "retrying"]);

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export class JobRegistry {
  private jobs: Map<string, JobRecord>;

  private constructor(private storage: StorageAdapter, jobs: JobRecord[]) {
    this.jobs = new Map(jobs.map((j) => [j.id, j]));
  }

  static async load(storage: StorageAdapter): Promise<JobRegistry> {
    const data = await storage.readState<JobRecord[]>("jobs.json");
    return new JobRegistry(storage, data ?? []);
  }

  private async persist(): Promise<void> {
    await this.storage.writeStateAtomic("jobs.json", [...this.jobs.values()]);
  }

  async create(input: { kind: JobKind; model: string; prompt: string; estimatedCost: number; meta?: Record<string, unknown> }): Promise<JobRecord> {
    const now = new Date().toISOString();
    const job: JobRecord = {
      id: newId("job"),
      kind: input.kind,
      state: "pending",
      model: input.model,
      prompt: input.prompt,
      attempts: 0,
      estimatedCost: input.estimatedCost,
      created: now,
      updated: now,
      outputs: [],
      meta: input.meta,
    };
    this.jobs.set(job.id, job);
    await this.persist();
    return job;
  }

  async update(id: string, patch: Partial<JobRecord>): Promise<JobRecord> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Job not found: ${id}`);
    const next = { ...job, ...patch, updated: new Date().toISOString() };
    this.jobs.set(id, next);
    await this.persist();
    return next;
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  list(opts: { state?: JobState; limit?: number } = {}): JobRecord[] {
    let all = [...this.jobs.values()].sort((a, b) => b.created.localeCompare(a.created));
    if (opts.state) all = all.filter((j) => j.state === opts.state);
    return all.slice(0, opts.limit ?? 50);
  }

  incomplete(): JobRecord[] {
    return [...this.jobs.values()].filter((j) => INCOMPLETE.has(j.state));
  }

  spendSummary(): { todayUsd: number; totalUsd: number; jobs: number } {
    const today = new Date().toISOString().slice(0, 10);
    let todayUsd = 0;
    let totalUsd = 0;
    for (const j of this.jobs.values()) {
      totalUsd += j.estimatedCost;
      if (j.created.slice(0, 10) === today) todayUsd += j.estimatedCost;
    }
    return { todayUsd, totalUsd, jobs: this.jobs.size };
  }

  recentFailureStats(limit = 20): { total: number; failed: number; overloaded: number; lastError?: ClassifiedError } {
    const recent = this.list({ limit }).filter((j) => j.state === "complete" || j.state === "failed");
    const failed = recent.filter((j) => j.state === "failed");
    return {
      total: recent.length,
      failed: failed.length,
      overloaded: failed.filter((j) => j.error?.kind === "overloaded" || j.error?.kind === "quota").length,
      lastError: failed[0]?.error,
    };
  }
}
```

- [ ] **Step 4: Implement `src/core/sessions.ts`**

```ts
import type { MediaKind, SessionRecord } from "../types.js";
import type { StorageAdapter } from "./storage/types.js";
import { newId } from "./jobs/registry.js";

export class SessionStore {
  private sessions: Map<string, SessionRecord>;

  private constructor(private storage: StorageAdapter, sessions: SessionRecord[]) {
    this.sessions = new Map(sessions.map((s) => [s.sessionId, s]));
  }

  static async load(storage: StorageAdapter): Promise<SessionStore> {
    const data = await storage.readState<SessionRecord[]>("sessions.json");
    return new SessionStore(storage, data ?? []);
  }

  private async persist(): Promise<void> {
    await this.storage.writeStateAtomic("sessions.json", [...this.sessions.values()]);
  }

  async create(input: { model: string; mediaKind: MediaKind; lastInteractionId: string; lastOutputPath: string }): Promise<SessionRecord> {
    const now = new Date().toISOString();
    const rec: SessionRecord = {
      sessionId: newId("ses"),
      model: input.model,
      mediaKind: input.mediaKind,
      lastInteractionId: input.lastInteractionId,
      lastOutputPath: input.lastOutputPath,
      created: now,
      updated: now,
    };
    this.sessions.set(rec.sessionId, rec);
    await this.persist();
    return rec;
  }

  get(id: string): SessionRecord | undefined {
    return this.sessions.get(id);
  }

  async update(id: string, patch: Partial<Pick<SessionRecord, "lastInteractionId" | "lastOutputPath">>): Promise<SessionRecord> {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    const next = { ...s, ...patch, updated: new Date().toISOString() };
    this.sessions.set(id, next);
    await this.persist();
    return next;
  }
}
```

- [ ] **Step 5: Run tests** — `npx vitest run tests/registry.test.ts tests/sessions.test.ts` → PASS.
- [ ] **Step 6: Commit**

```bash
git add src/core/jobs src/core/sessions.ts tests/registry.test.ts tests/sessions.test.ts
git commit -m "feat: persistent job registry with spend ledger + refinement session store"
```

---

### Task 7: Gemini client, Interactions wrapper, Files helper

**Files:**
- Create: `src/core/gemini/client.ts`, `src/core/gemini/interactions.ts`, `src/core/gemini/files.ts`
- Test: `tests/interactions.test.ts` (REST-fallback shape only; the SDK path is exercised by smoke)

- [ ] **Step 1: `src/core/gemini/client.ts`**

```ts
import { GoogleGenAI } from "@google/genai";

export function makeGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({ apiKey });
}
```

- [ ] **Step 2: Write failing test** — `tests/interactions.test.ts`:

```ts
import { describe, it, expect, vi, afterEach } from "vitest";
import { createInteraction } from "../src/core/gemini/interactions.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(json: unknown) {
  const fn = vi.fn(async () => ({ ok: true, status: 200, json: async () => json }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("createInteraction REST fallback", () => {
  it("posts snake_case body with api key header and normalizes inline image output", async () => {
    const fn = stubFetch({
      id: "ix_42",
      output_image: { data: "aGk=", mime_type: "image/png" },
      output_text: "done",
    });
    const res = await createInteraction({ ai: {} as never, apiKey: "KEY" }, {
      model: "gemini-3.1-flash-image",
      input: [{ type: "text", text: "hi" }],
      previousInteractionId: "ix_41",
      responseFormat: { type: "image", image_size: "1K" },
    });
    expect(res.id).toBe("ix_42");
    expect(res.media[0]).toEqual({ base64Data: "aGk=", mimeType: "image/png" });
    expect(res.text).toBe("done");

    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/v1beta/interactions");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("KEY");
    const body = JSON.parse(init.body as string);
    expect(body.previous_interaction_id).toBe("ix_41");
    expect(body.response_format.image_size).toBe("1K");
    expect(body.model).toBe("gemini-3.1-flash-image");
  });
  it("normalizes uri-delivered video output", async () => {
    stubFetch({ id: "ix_9", output_video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/abc:download", mime_type: "video/mp4" } });
    const res = await createInteraction({ ai: {} as never, apiKey: "K" }, { model: "gemini-omni-flash-preview", input: "a cat" });
    expect(res.fileUris).toHaveLength(1);
    expect(res.media).toHaveLength(0);
  });
  it("throws on HTTP errors with body text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429, text: async () => "RESOURCE_EXHAUSTED" })));
    await expect(createInteraction({ ai: {} as never, apiKey: "K" }, { model: "m", input: "x" }))
      .rejects.toThrow(/429[\s\S]*RESOURCE_EXHAUSTED/);
  });
});
```

- [ ] **Step 3: Run to verify failure** — `npx vitest run tests/interactions.test.ts` → FAIL.

- [ ] **Step 4: Implement `src/core/gemini/interactions.ts`**

The Interactions API is new (SPEC §2.2). Prefer the SDK method when the installed SDK has it (Task 0 probe result), otherwise speak REST directly. The normalizer reads both snake_case (REST) and camelCase (SDK) defensively — the live shapes get confirmed by the smoke script, not guessed at in unit tests.

```ts
import type { GoogleGenAI } from "@google/genai";
import type { MediaBlob } from "../../types.js";

const REST_BASE = "https://generativelanguage.googleapis.com/v1beta";

export interface InteractionInputPart {
  type: "text" | "image" | "video" | "audio";
  text?: string;
  mimeType?: string;
  data?: string; // base64
  uri?: string;  // Files API uri
}

export interface InteractionRequest {
  model: string;
  input: string | InteractionInputPart[];
  previousInteractionId?: string;
  responseFormat?: Record<string, unknown>;   // e.g. { type: "image", aspect_ratio: "4:5", image_size: "2K" } | { type: "video", delivery: "uri", aspect_ratio: "9:16" }
  generationConfig?: Record<string, unknown>; // e.g. { video_config: { task: "image_to_video" } }
}

export interface InteractionResult {
  id: string;
  text?: string;
  media: MediaBlob[];   // inline base64 outputs
  fileUris: string[];   // uri-delivered outputs (download with downloadFromUri)
  raw: unknown;
}

interface InteractionDeps {
  ai: GoogleGenAI;
  apiKey: string;
}

function toRestPart(p: InteractionInputPart): Record<string, unknown> {
  if (p.type === "text") return { type: "text", text: p.text };
  const part: Record<string, unknown> = { type: p.type, mime_type: p.mimeType };
  if (p.data !== undefined) part.data = p.data;
  if (p.uri !== undefined) part.uri = p.uri;
  return part;
}

/** Read a field that may arrive snake_case (REST) or camelCase (SDK). */
function field(obj: unknown, snake: string, camel: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const r = obj as Record<string, unknown>;
  return r[snake] ?? r[camel];
}

function normalize(raw: unknown): InteractionResult {
  const media: MediaBlob[] = [];
  const fileUris: string[] = [];
  const rec = (raw ?? {}) as Record<string, unknown>;

  for (const [snake, camel, fallbackMime] of [
    ["output_image", "outputImage", "image/png"],
    ["output_video", "outputVideo", "video/mp4"],
    ["output_audio", "outputAudio", "audio/wav"],
  ] as const) {
    const out = rec[snake] ?? rec[camel];
    if (!out || typeof out !== "object") continue;
    const data = field(out, "data", "data") as string | undefined;
    const mime = (field(out, "mime_type", "mimeType") as string | undefined) ?? fallbackMime;
    const uri = (field(out, "uri", "uri") ?? field(out, "file_uri", "fileUri")) as string | undefined;
    if (data) media.push({ base64Data: data, mimeType: mime });
    else if (uri) fileUris.push(uri);
  }

  const t = field(raw, "output_text", "outputText") ?? rec.text;
  return {
    id: String(field(raw, "id", "id") ?? ""),
    text: typeof t === "string" ? t : undefined,
    media,
    fileUris,
    raw,
  };
}

export async function createInteraction(deps: InteractionDeps, req: InteractionRequest): Promise<InteractionResult> {
  const sdkInteractions = (deps.ai as unknown as { interactions?: { create?: (r: unknown) => Promise<unknown> } }).interactions;

  if (typeof sdkInteractions?.create === "function") {
    const raw = await sdkInteractions.create({
      model: req.model,
      input: typeof req.input === "string" ? req.input : req.input.map((p) => ({
        type: p.type, text: p.text, mimeType: p.mimeType, data: p.data, uri: p.uri,
      })),
      previousInteractionId: req.previousInteractionId,
      responseFormat: req.responseFormat,
      generationConfig: req.generationConfig,
    });
    return normalize(raw);
  }

  // REST fallback
  const body: Record<string, unknown> = {
    model: req.model,
    input: typeof req.input === "string" ? req.input : req.input.map(toRestPart),
  };
  if (req.previousInteractionId) body.previous_interaction_id = req.previousInteractionId;
  if (req.responseFormat) body.response_format = req.responseFormat;
  if (req.generationConfig) body.generation_config = req.generationConfig;

  const resp = await fetch(`${REST_BASE}/interactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": deps.apiKey },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    throw new Error(`Interactions API HTTP ${resp.status}: ${await resp.text()}`);
  }
  return normalize(await resp.json());
}

/** Download a Files-API/interactions output URI (requires the API key header). */
export async function downloadFromUri(apiKey: string, uri: string): Promise<Buffer> {
  const resp = await fetch(uri, { headers: { "x-goog-api-key": apiKey } });
  if (!resp.ok) throw new Error(`Download HTTP ${resp.status}: ${await resp.text()}`);
  return Buffer.from(await resp.arrayBuffer());
}
```

- [ ] **Step 5: Implement `src/core/gemini/files.ts`** (Files API upload for video inputs — SPEC §2.4, §4.3):

```ts
import type { GoogleGenAI } from "@google/genai";

/** Upload a local file to the Files API and wait until it is ACTIVE (usable in requests). */
export async function uploadFileAndWait(
  ai: GoogleGenAI,
  filePath: string,
  mimeType: string,
  timeoutMs = 120_000
): Promise<{ uri: string; name: string; mimeType: string }> {
  const uploaded = await ai.files.upload({ file: filePath, config: { mimeType } });
  const name = uploaded.name ?? "";
  const deadline = Date.now() + timeoutMs;
  let file = uploaded;
  while (file.state && String(file.state) === "PROCESSING") {
    if (Date.now() > deadline) throw new Error(`Files API upload stuck in PROCESSING: ${name}`);
    await new Promise((r) => setTimeout(r, 2000));
    file = await ai.files.get({ name });
  }
  if (file.state && String(file.state) === "FAILED") {
    throw new Error(`Files API upload failed: ${name}`);
  }
  return { uri: file.uri ?? "", name, mimeType: file.mimeType ?? mimeType };
}
```

- [ ] **Step 6: Run tests** — `npx vitest run tests/interactions.test.ts` → PASS.
- [ ] **Step 7: Commit**

```bash
git add src/core/gemini tests/interactions.test.ts
git commit -m "feat: gemini client, interactions wrapper (SDK/REST fallback), files helper"
```

---

### Task 8: Image core (generate / edit / refs / refine)

**Files:**
- Create: `src/core/gemini/images.ts`

No unit tests — this is API glue; the smoke script (Task 10 Step 8) is its verification. Typecheck must pass.

- [ ] **Step 1: Implement `src/core/gemini/images.ts`**

```ts
import type { GenerateContentConfig } from "@google/genai";
import type { Deps, GenResult, MediaBlob } from "../../types.js";
import { classifyGeminiError } from "../errors.js";
import { createInteraction } from "./interactions.js";

export interface ImageCallOptions {
  model: string; // resolved model ID
  aspectRatio?: string;
  resolution?: string; // "512px" | "1K" | "2K" | "4K" (uppercase K required by API)
  thinkingLevel?: "minimal" | "high";
}

function buildConfig(opts: ImageCallOptions): GenerateContentConfig {
  const config: GenerateContentConfig = { responseModalities: ["TEXT", "IMAGE"] };
  if (opts.aspectRatio || opts.resolution) {
    config.imageConfig = {
      ...(opts.aspectRatio ? { aspectRatio: opts.aspectRatio } : {}),
      // Field name per SPEC §2.1 (image_size / imageSize). If the SDK rejects it, smoke reveals it; fix here only.
      ...(opts.resolution ? ({ imageSize: opts.resolution } as Record<string, unknown>) : {}),
    };
  }
  if (opts.thinkingLevel) {
    (config as Record<string, unknown>).thinkingConfig = { thinkingLevel: opts.thinkingLevel };
  }
  return config;
}

function extractResult(response: unknown, model: string, prompt: string): GenResult {
  const media: MediaBlob[] = [];
  let textResponse: string | undefined;
  const candidates = (response as { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> }).candidates;
  for (const part of candidates?.[0]?.content?.parts ?? []) {
    if (typeof part.text === "string") textResponse = (textResponse ?? "") + part.text;
    const inline = part.inlineData as { data?: string; mimeType?: string } | undefined;
    if (inline?.data) media.push({ base64Data: inline.data, mimeType: inline.mimeType ?? "image/png" });
  }
  if (media.length === 0) {
    return {
      success: false, model, prompt, media, textResponse,
      error: {
        kind: "safety",
        message: textResponse || "No image returned by the model.",
        guidance: "The prompt or an input may have been filtered. Rephrase and retry.",
      },
    };
  }
  return { success: true, model, prompt, media, textResponse };
}

/**
 * Single entry point for generate / edit / references / video-to-image via generateContent.
 * `images` order: they follow the prompt text as inline parts (v1-proven layout).
 */
export async function generateImageContent(
  deps: Deps,
  input: { prompt: string; images?: MediaBlob[]; videoFileUri?: string },
  opts: ImageCallOptions
): Promise<GenResult> {
  try {
    const parts: Array<Record<string, unknown>> = [{ text: input.prompt }];
    for (const img of input.images ?? []) {
      parts.push({ inlineData: { data: img.base64Data, mimeType: img.mimeType } });
    }
    if (input.videoFileUri) {
      parts.push({ fileData: { fileUri: input.videoFileUri, mimeType: "video/mp4" } });
    }
    const response = await deps.ai.models.generateContent({
      model: opts.model,
      contents: [{ role: "user", parts }],
      config: buildConfig(opts),
    });
    return extractResult(response, opts.model, input.prompt);
  } catch (err) {
    return { success: false, model: opts.model, prompt: input.prompt, media: [], error: classifyGeminiError(err) };
  }
}

function imageResponseFormat(opts: Pick<ImageCallOptions, "aspectRatio" | "resolution">): Record<string, unknown> {
  return {
    type: "image",
    ...(opts.aspectRatio ? { aspect_ratio: opts.aspectRatio } : {}),
    ...(opts.resolution ? { image_size: opts.resolution } : {}),
  };
}

/**
 * Multi-turn refinement via the Interactions API.
 * - sessionId → chain previous_interaction_id (no image re-send). Expired upstream → automatic
 *   fresh restart from the session's last output file (startedFresh: true).
 * - imagePath → start a new session from any local image.
 * Session store WRITES happen in the tool layer (which knows the saved output path);
 * this function only reads sessions.
 */
export async function refineImage(
  deps: Deps,
  args: { sessionId?: string; imagePath?: string; instruction: string; aspectRatio?: string; resolution?: string; model: string }
): Promise<{ result: GenResult; interactionModel: string; startedFresh: boolean }> {
  const fmt = imageResponseFormat({ aspectRatio: args.aspectRatio, resolution: args.resolution });

  const freshFrom = async (imagePath: string, model: string, note?: string): Promise<{ result: GenResult; interactionModel: string; startedFresh: boolean }> => {
    const img = await deps.storage.readFileAsBase64(imagePath);
    if (!img) {
      return {
        result: {
          success: false, model, prompt: args.instruction, media: [],
          error: { kind: "invalid_input", message: `Cannot read image at '${imagePath}'.`, guidance: "Check the path exists." },
        },
        interactionModel: model, startedFresh: true,
      };
    }
    try {
      const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
        model,
        input: [
          { type: "image", mimeType: img.mimeType, data: img.base64Data },
          { type: "text", text: args.instruction },
        ],
        responseFormat: fmt,
      });
      const result: GenResult = {
        success: ix.media.length > 0, model, prompt: args.instruction, media: ix.media,
        textResponse: note ? `${note}${ix.text ? ` ${ix.text}` : ""}` : ix.text,
        interactionId: ix.id,
        error: ix.media.length === 0 ? { kind: "safety", message: ix.text ?? "No image returned.", guidance: "Rephrase the instruction." } : undefined,
      };
      return { result, interactionModel: model, startedFresh: true };
    } catch (err) {
      return { result: { success: false, model, prompt: args.instruction, media: [], error: classifyGeminiError(err) }, interactionModel: model, startedFresh: true };
    }
  };

  if (args.sessionId) {
    const session = deps.sessions.get(args.sessionId);
    if (!session) {
      return {
        result: {
          success: false, model: args.model, prompt: args.instruction, media: [],
          error: { kind: "invalid_input", message: `Unknown session '${args.sessionId}'.`, guidance: "Use the session_id returned by a previous refine call, or pass image_path to start fresh." },
        },
        interactionModel: args.model, startedFresh: false,
      };
    }
    try {
      const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
        model: session.model,
        input: [{ type: "text", text: args.instruction }],
        previousInteractionId: session.lastInteractionId,
        responseFormat: fmt,
      });
      const result: GenResult = {
        success: ix.media.length > 0, model: session.model, prompt: args.instruction, media: ix.media,
        textResponse: ix.text, interactionId: ix.id,
        error: ix.media.length === 0 ? { kind: "safety", message: ix.text ?? "No image returned.", guidance: "Rephrase the instruction." } : undefined,
      };
      return { result, interactionModel: session.model, startedFresh: false };
    } catch (err) {
      const classified = classifyGeminiError(err);
      if (classified.kind === "expired_session") {
        return freshFrom(session.lastOutputPath, session.model, "(Upstream session expired — restarted from the last output image.)");
      }
      return { result: { success: false, model: session.model, prompt: args.instruction, media: [], error: classified }, interactionModel: session.model, startedFresh: false };
    }
  }

  if (args.imagePath) return freshFrom(args.imagePath, args.model);

  return {
    result: {
      success: false, model: args.model, prompt: args.instruction, media: [],
      error: { kind: "invalid_input", message: "Provide either session_id or image_path.", guidance: "session_id continues a refinement chain; image_path starts one from any image." },
    },
    interactionModel: args.model, startedFresh: false,
  };
}
```

- [ ] **Step 2: Typecheck compiles the new module** — `npx tsc --noEmit src/core/gemini/images.ts 2>/dev/null || npm run typecheck` — expect only pre-existing v1 `src/index.ts`/`src/services/*` errors (they die in Task 10); no errors in `core/**`.

- [ ] **Step 3: Commit**

```bash
git add src/core/gemini/images.ts
git commit -m "feat: image core — generateContent path + interactions-based refinement with expiry fallback"
```

---

### Task 9: Prompt enhancer

**Files:**
- Create: `src/core/gemini/prompt-enhancer.ts`

- [ ] **Step 1: Implement**

```ts
import type { Deps } from "../../types.js";
import { ENHANCER_MODEL_ID } from "../../constants.js";

const SYSTEMS = {
  image: `You expand terse image prompts into rich generation prompts. Describe the scene narratively: subject, composition, camera angle and lens, lighting, materials and textures, mood, style. Keep the user's intent and any exact text they want rendered. Output ONLY the expanded prompt, no preamble, under 150 words.`,
  video: `You expand terse video prompts into rich generation prompts. Describe: subject and action, camera movement (dolly, pan, static), shot framing, lighting, mood, pacing, and ambient audio cues. Keep the user's intent. Output ONLY the expanded prompt, no preamble, under 120 words.`,
} as const;

/** Expand a prompt via flash-lite. Never blocks generation: any failure returns the original. */
export async function enhancePrompt(
  deps: Deps,
  prompt: string,
  kind: keyof typeof SYSTEMS
): Promise<{ prompt: string; enhanced: boolean }> {
  try {
    const response = await deps.ai.models.generateContent({
      model: ENHANCER_MODEL_ID,
      contents: prompt,
      config: { systemInstruction: SYSTEMS[kind], maxOutputTokens: 500 },
    });
    const text = (response as { text?: string }).text?.trim();
    if (text && text.length >= 20) return { prompt: text, enhanced: true };
    return { prompt, enhanced: false };
  } catch {
    return { prompt, enhanced: false };
  }
}
```

(`response.text` is the @google/genai convenience getter; if the installed SDK exposes it as a method or not at all, fall back to reading `candidates[0].content.parts[0].text` — same extraction as images.ts.)

- [ ] **Step 2: Commit**

```bash
git add src/core/gemini/prompt-enhancer.ts
git commit -m "feat: flash-lite prompt enhancer (fail-open)"
```

---

### Task 10: Tool layer (images), server assembly, entry point — THE REPAIR LANDS HERE

**Files:**
- Create: `src/tools/shared.ts`, `src/tools/images.ts`, `src/server.ts`, `scripts/smoke.ts`
- Modify: `src/index.ts` (full rewrite), `.gitignore`
- Delete: `src/services/gemini-client.ts`, `src/services/image-storage.ts`

- [ ] **Step 1: Implement `src/tools/shared.ts`**

```ts
import type { Deps, GenResult, MediaKind, SavedMedia } from "../types.js";
import { SAFE_TIMEOUT_MS } from "../constants.js";
import { formatCost } from "../core/cost.js";
import { isRetryable } from "../core/errors.js";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ContentBlock[];
  isError?: boolean;
}

export function jsonBlock(obj: unknown): ContentBlock {
  return { type: "text", text: JSON.stringify(obj, null, 2) };
}

export function errorResult(message: string, guidance?: string): ToolResult {
  return { content: [{ type: "text", text: guidance ? `Error: ${message}\nWhat to do: ${guidance}` : `Error: ${message}` }], isError: true };
}

export function genErrorResult(result: GenResult): ToolResult {
  return errorResult(result.error?.message ?? "Generation failed.", result.error?.guidance);
}

/** Race a promise against a deadline; loser keeps running (background save picks it up). */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = SAFE_TIMEOUT_MS
): Promise<{ completed: true; result: T } | { completed: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ completed: false }>((resolve) => {
    timer = setTimeout(() => resolve({ completed: false }), timeoutMs);
  });
  return Promise.race([
    promise.then((r) => {
      clearTimeout(timer);
      return { completed: true as const, result: r };
    }),
    timeout,
  ]);
}

const BACKOFF_MS = [5_000, 15_000, 45_000];

/** Retry a GenResult-returning call on retryable classified errors (overload/quota/network). */
export async function withRetries(
  deps: Deps,
  fn: () => Promise<GenResult>,
  onAttempt?: (attempt: number) => void
): Promise<GenResult> {
  let last: GenResult | undefined;
  for (let attempt = 0; attempt < Math.max(1, deps.config.retryMaxAttempts); attempt++) {
    onAttempt?.(attempt + 1);
    last = await fn();
    if (last.success || !last.error || !isRetryable(last.error.kind)) return last;
    if (attempt < deps.config.retryMaxAttempts - 1) {
      await new Promise((r) => setTimeout(r, BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]));
    }
  }
  return last as GenResult;
}

/** Save every media blob in a result + sidecars. Returns saved files. */
export async function saveResult(
  deps: Deps,
  result: GenResult,
  opts: {
    kind: MediaKind; prefix: string; outputDir?: string;
    params: Record<string, unknown>; estimatedCost: number;
    jobId?: string; sessionId?: string; sourceFiles?: string[]; variantIndex?: number;
  }
): Promise<SavedMedia[]> {
  const saved: SavedMedia[] = [];
  for (let i = 0; i < result.media.length; i++) {
    const blob = result.media[i];
    const file = await deps.storage.saveMedia({
      bytes: Buffer.from(blob.base64Data, "base64"),
      mimeType: blob.mimeType,
      kind: opts.kind,
      prefix: opts.prefix,
      outputDir: opts.outputDir,
      index: opts.variantIndex ?? (result.media.length > 1 ? i : undefined),
    });
    await deps.storage.writeSidecar(file.filePath, {
      prompt: result.prompt,
      model: result.model,
      params: opts.params,
      estimated_cost: opts.estimatedCost,
      created: new Date().toISOString(),
      job_id: opts.jobId,
      session_id: opts.sessionId,
      source_files: opts.sourceFiles,
    });
    saved.push(file);
  }
  return saved;
}

export function completeResponse(
  deps: Deps,
  opts: {
    result: GenResult; saved: SavedMedia[]; estimatedCost: number;
    inlineImages?: boolean; extra?: Record<string, unknown>;
  }
): ToolResult {
  const content: ContentBlock[] = [
    jsonBlock({
      status: "complete",
      model: opts.result.model,
      files: opts.saved.map((f) => ({ filename: f.filename, filePath: f.filePath, url: f.url })),
      estimated_cost: opts.estimatedCost,
      estimated_cost_display: formatCost(opts.estimatedCost, deps.config),
      textResponse: opts.result.textResponse || undefined,
      ...opts.extra,
    }),
  ];
  if (opts.inlineImages !== false) {
    for (const blob of opts.result.media) {
      if (blob.mimeType.startsWith("image/")) {
        content.push({ type: "image", data: blob.base64Data, mimeType: blob.mimeType });
      }
    }
  }
  return { content };
}

/**
 * Interactive image flow: ledger job for every call, retries inside the promise,
 * 50s race; on timeout the work continues and finalizes in the background.
 */
export async function runInteractiveImage(
  deps: Deps,
  opts: {
    makePromise: () => Promise<GenResult>;
    prefix: string; outputDir?: string; prompt: string; model: string;
    estimatedCost: number; params: Record<string, unknown>; sourceFiles?: string[];
    /** After success: create/update session, return session_id for the response. */
    sessionAfter?: (result: GenResult, saved: SavedMedia[]) => Promise<string | undefined>;
  }
): Promise<ToolResult> {
  const job = await deps.registry.create({
    kind: "image-bg", model: opts.model, prompt: opts.prompt, estimatedCost: opts.estimatedCost,
    meta: { prefix: opts.prefix, outputDir: opts.outputDir, params: opts.params },
  });
  await deps.registry.update(job.id, { state: "running" });

  const work = withRetries(deps, opts.makePromise, (attempt) => {
    if (attempt > 1) void deps.registry.update(job.id, { state: "retrying", attempts: attempt });
  });

  const outcome = await withTimeout(work);

  if (!outcome.completed) {
    // Continue in the background; finalize when done.
    void work
      .then(async (result) => {
        if (result.success) {
          const saved = await saveResult(deps, result, { kind: "image", ...opts, jobId: job.id, estimatedCost: opts.estimatedCost });
          const sessionId = await opts.sessionAfter?.(result, saved);
          await deps.registry.update(job.id, { state: "complete", outputs: saved.map((s) => s.filePath), meta: { ...job.meta, sessionId } });
          console.error(`[background] ${job.id} saved: ${saved.map((s) => s.filename).join(", ")}`);
        } else {
          await deps.registry.update(job.id, { state: "failed", error: result.error });
          console.error(`[background] ${job.id} failed: ${result.error?.message}`);
        }
      })
      .catch(async (err) => {
        await deps.registry.update(job.id, { state: "failed", error: { kind: "unknown", message: String(err), guidance: "Re-run the generation." } });
      });
    return {
      content: [jsonBlock({
        status: "pending",
        job_id: job.id,
        message: "Generation is taking longer than the interactive window. It continues in the background and will save to disk (with auto-retry on overload).",
        estimated_cost: opts.estimatedCost,
        tip: "Check gemini_get_job or gemini_list_media in ~30-60s.",
      })],
    };
  }

  const result = outcome.result;
  if (!result.success) {
    await deps.registry.update(job.id, { state: "failed", error: result.error });
    return genErrorResult(result);
  }
  const saved = await saveResult(deps, result, { kind: "image", ...opts, jobId: job.id, estimatedCost: opts.estimatedCost });
  const sessionId = await opts.sessionAfter?.(result, saved);
  await deps.registry.update(job.id, { state: "complete", outputs: saved.map((s) => s.filePath) });
  return completeResponse(deps, {
    result, saved, estimatedCost: opts.estimatedCost,
    extra: { job_id: job.id, ...(sessionId ? { session_id: sessionId } : {}) },
  });
}
```

- [ ] **Step 2: Implement `src/tools/images.ts`** — all five image tools. Shared param-shape helpers keep this compact:

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, MediaBlob } from "../types.js";
import { ASPECT_RATIOS, MAX_REFERENCE_IMAGES, resolveModel } from "../constants.js";
import { applyBrand } from "../config.js";
import { checkBudget, estimateCost, fitCountToBudget, formatCost } from "../core/cost.js";
import { generateImageContent, refineImage } from "../core/gemini/images.js";
import { enhancePrompt } from "../core/gemini/prompt-enhancer.js";
import { uploadFileAndWait } from "../core/gemini/files.js";
import { completeResponse, errorResult, genErrorResult, jsonBlock, runInteractiveImage, saveResult, withRetries } from "./shared.js";
import type { ImageResolution } from "../constants.js";

const RESOLUTIONS = ["512px", "1K", "2K", "4K"] as const;

const common = {
  model: z.string().optional().describe("Model: 'nano-banana-2' (default), 'nano-banana-2-lite' (drafts, ~4s, cheapest), 'nano-banana-pro' (hero images, text rendering), or a raw model ID."),
  aspect_ratio: z.string().optional().describe(`Aspect ratio: ${ASPECT_RATIOS.join(", ")}. E.g. '4:5' Instagram portrait, '9:16' story/reel.`),
  resolution: z.enum(RESOLUTIONS).optional().describe("Output resolution (uppercase K): 512px, 1K (default), 2K, 4K. Higher costs more — don't pay 4K for social-media output."),
  brand: z.string().optional().describe("Brand kit name from brands.json — merges reference folder, style prefix, and defaults. Explicit args win."),
  prefix: z.string().optional().describe("Filename prefix, e.g. 'product-hero-001'."),
  output_dir: z.string().optional().describe("Absolute directory to save into (bypasses the default images/ folder)."),
  confirm_cost: z.boolean().optional().describe("Set true to approve calls whose estimate exceeds the confirmation threshold."),
};

/** brand → merged params, or an error string listing available kits. */
function mergeBrand<T extends { prompt: string; aspect_ratio?: string; model?: string; resolution?: string; reference_folder?: string }>(
  deps: Deps, params: T, brand: string | undefined
): T | string {
  if (!brand) return params;
  const kit = deps.brands[brand];
  if (!kit) return `Unknown brand kit '${brand}'. Available: ${Object.keys(deps.brands).join(", ") || "(none — create brands.json in the media dir)"}`;
  return applyBrand(params, kit);
}

async function readImages(deps: Deps, paths: string[]): Promise<MediaBlob[] | string> {
  const blobs: MediaBlob[] = [];
  for (const p of paths) {
    const img = await deps.storage.readFileAsBase64(p);
    if (!img) return `Could not read image: '${p}'.`;
    blobs.push({ base64Data: img.base64Data, mimeType: img.mimeType });
  }
  return blobs;
}

export function registerImageTools(server: McpServer, deps: Deps): void {
  // ── gemini_generate_image ──────────────────────────────────────────────────
  server.registerTool("gemini_generate_image", {
    title: "Generate Image with Gemini",
    description: `Generate an image from a text prompt (Nano Banana family). Also does video-to-image: pass video_path to pull a styled still/cover from a video.

Saves to disk + returns the image inline. Cost appears in every response (estimated_cost). Draft cheaply with model:'nano-banana-2-lite', finalize with the default or 'nano-banana-pro'.
If generation exceeds ~50s you get status:"pending" with a job_id — the image still saves in the background (with auto-retry on overload). Check gemini_get_job.
Prompting: describe the scene narratively (subject, camera, lighting, mood); state any exact text to render. Or set enhance_prompt:true to have a cheap text model expand your prompt (the expansion is returned so you can learn/reuse it).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000).describe("Descriptive generation prompt."),
      enhance_prompt: z.boolean().optional().describe("Expand a terse prompt via flash-lite before generating (~free)."),
      video_path: z.string().optional().describe("Local video file — generate an image FROM this video (cover frames, style pulls). Uses nano-banana-2."),
      thinking_level: z.enum(["minimal", "high"]).optional().describe("nano-banana-2 only. 'minimal' (default) is the cost saver."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const model = resolveModel(merged.model, "image");
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let prompt = merged.prompt;
    let promptNote: Record<string, unknown> = {};
    if (params.enhance_prompt) {
      const e = await enhancePrompt(deps, prompt, "image");
      prompt = e.prompt;
      if (e.enhanced) promptNote = { enhanced_prompt: prompt };
    }

    let videoFileUri: string | undefined;
    if (params.video_path) {
      try {
        videoFileUri = (await uploadFileAndWait(deps.ai, params.video_path, "video/mp4")).uri;
      } catch (err) {
        return errorResult(`Video upload failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, thinkingLevel: params.thinking_level };
    return runInteractiveImage(deps, {
      makePromise: () => generateImageContent(deps, { prompt, videoFileUri }, opts),
      prefix: merged.prefix ?? "gemini",
      outputDir: merged.output_dir,
      prompt, model, estimatedCost: est,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, brand: params.brand, video_path: params.video_path, ...promptNote },
    });
  });

  // ── gemini_edit_image ──────────────────────────────────────────────────────
  server.registerTool("gemini_edit_image", {
    title: "Edit Image with Gemini",
    description: `Edit existing image(s) with a text instruction: background swaps, lighting, object add/remove, style transfer, combining multiple inputs.

SKETCH-OVER WORKFLOW: draw arrows/circles/notes on a copy of the image (any tool), pass the annotated image here with an instruction like "apply the annotated changes: replace the circled lamp with a plant; brighten the area marked by the arrow" — the model interprets the markup. Works because Nano Banana reads annotations as semantic instructions.
Multiple image_paths let you combine/compose (e.g. put product from image 1 into scene of image 2). For iterative refinement chains, prefer gemini_refine_image (no image re-send per turn).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000).describe("What to change."),
      image_paths: z.array(z.string()).max(MAX_REFERENCE_IMAGES).optional().describe("Source image path(s). First is the primary edit target."),
      image_path: z.string().optional().describe("Back-compat alias for a single source image."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const paths = params.image_paths ?? (params.image_path ? [params.image_path] : []);
    if (paths.length === 0) return errorResult("Provide image_paths (or image_path).");
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const images = await readImages(deps, paths);
    if (typeof images === "string") return errorResult(images);
    const model = resolveModel(merged.model, "image");
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution };
    return runInteractiveImage(deps, {
      makePromise: () => generateImageContent(deps, { prompt: merged.prompt, images }, opts),
      prefix: merged.prefix ?? "edited",
      outputDir: merged.output_dir,
      prompt: merged.prompt, model, estimatedCost: est, sourceFiles: paths,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, brand: params.brand, source_images: paths },
    });
  });

  // ── gemini_generate_with_references ───────────────────────────────────────
  server.registerTool("gemini_generate_with_references", {
    title: "Generate Image with Reference Images",
    description: `Generate keeping a character/mascot/product consistent with reference images (up to 14; nano-banana-pro strongest: 6 object + 5 character refs).

Give 3-5 clean refs from different angles/expressions. Describe the NEW scene referencing "this character"/"this product". Combine with brand kits: brand:'tiny-leaves' auto-attaches that kit's reference folder.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000).describe("What to generate, referencing the subject in the reference images."),
      reference_folder: z.string().optional().describe("Folder of reference images (all loaded, newest first, up to max_references)."),
      reference_paths: z.array(z.string()).optional().describe("Explicit reference image paths (instead of a folder)."),
      max_references: z.number().int().min(1).max(MAX_REFERENCE_IMAGES).optional().describe("Default 5."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const maxRefs = params.max_references ?? 5;
    let refs: MediaBlob[];
    if (merged.reference_folder) {
      const loaded = await deps.storage.loadReferenceImages(merged.reference_folder, maxRefs);
      if (loaded.length === 0) return errorResult(`No images found in reference folder '${merged.reference_folder}'.`, "Check gemini_list_references for available folders.");
      refs = loaded;
    } else if (params.reference_paths?.length) {
      const read = await readImages(deps, params.reference_paths.slice(0, maxRefs));
      if (typeof read === "string") return errorResult(read);
      refs = read;
    } else {
      return errorResult("Provide reference_folder or reference_paths (or a brand with a reference_folder).");
    }
    const model = resolveModel(merged.model, "image");
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution };
    return runInteractiveImage(deps, {
      makePromise: () => generateImageContent(deps, { prompt: merged.prompt, images: refs }, opts),
      prefix: merged.prefix ?? "ref-gen",
      outputDir: merged.output_dir,
      prompt: merged.prompt, model, estimatedCost: est,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, brand: params.brand, references_used: refs.length },
    });
  });

  // ── gemini_generate_variants ──────────────────────────────────────────────
  server.registerTool("gemini_generate_variants", {
    title: "Generate Multiple Image Variants",
    description: `Fire 2-4 parallel generations of the same prompt (background jobs) and pick the best. All save to disk as they finish; returns job ids immediately.
max_budget (USD) trims the count to fit — e.g. 10 lite drafts under $0.30. For big non-urgent runs use gemini_batch_generate instead (50% cheaper).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(5000),
      count: z.number().int().min(2).max(4).optional().describe("How many variants (default 3)."),
      max_budget: z.number().positive().optional().describe("USD cap across all variants — count is trimmed to fit."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, params, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const model = resolveModel(merged.model, "image");
    const unit = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    let count = params.count ?? 3;
    let trimNote: string | undefined;
    if (params.max_budget !== undefined) {
      const fit = fitCountToBudget(unit, count, params.max_budget);
      count = fit.count;
      trimNote = fit.message;
      if (count === 0) return errorResult(`max_budget $${params.max_budget} does not cover even one image at ${formatCost(unit, deps.config)}.`);
    }
    const total = unit * count;
    const budget = checkBudget(total, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    const opts = { model, aspectRatio: merged.aspect_ratio, resolution: merged.resolution };
    const jobIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const job = await deps.registry.create({
        kind: "image-bg", model, prompt: merged.prompt, estimatedCost: unit,
        meta: { prefix: `${merged.prefix ?? "variant"}`, variantIndex: i, outputDir: merged.output_dir },
      });
      jobIds.push(job.id);
      void deps.registry.update(job.id, { state: "running" }).then(() =>
        withRetries(deps, () => generateImageContent(deps, { prompt: merged.prompt }, opts))
          .then(async (result) => {
            if (result.success) {
              const saved = await saveResult(deps, result, {
                kind: "image", prefix: merged.prefix ?? "variant", outputDir: merged.output_dir,
                params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, variant: i + 1 },
                estimatedCost: unit, jobId: job.id, variantIndex: i,
              });
              await deps.registry.update(job.id, { state: "complete", outputs: saved.map((s) => s.filePath) });
            } else {
              await deps.registry.update(job.id, { state: "failed", error: result.error });
            }
          })
          .catch(async (err) => { await deps.registry.update(job.id, { state: "failed", error: { kind: "unknown", message: String(err), guidance: "Re-run." } }); })
      );
    }
    return {
      content: [jsonBlock({
        status: "generating",
        variants: count,
        job_ids: jobIds,
        estimated_total_cost: total,
        estimated_cost_display: formatCost(total, deps.config),
        note: trimNote,
        tip: "Variants save as they finish. Check gemini_list_jobs or gemini_list_media in 30-90s.",
      })],
    };
  });

  // ── gemini_refine_image ───────────────────────────────────────────────────
  server.registerTool("gemini_refine_image", {
    title: "Refine Image (multi-turn session)",
    description: `Iteratively refine an image across turns WITHOUT re-sending it each time (Interactions API sessions).
Start: pass image_path (any local image) + instruction → returns session_id.
Continue: pass session_id + the next instruction ("make the sky warmer", "now add the logo top-right").
If the upstream session expires, the tool automatically restarts from the last output and tells you.`,
    inputSchema: z.object({
      instruction: z.string().min(1).max(2000).describe("The refinement instruction for this turn."),
      session_id: z.string().optional().describe("Continue an existing refinement session."),
      image_path: z.string().optional().describe("Start a new session from this image."),
      ...common,
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const merged = mergeBrand(deps, { ...params, prompt: params.instruction }, params.brand);
    if (typeof merged === "string") return errorResult(merged);
    const model = resolveModel(merged.model, "image");
    const est = estimateCost({ kind: "image", model, resolution: merged.resolution as ImageResolution | undefined });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    const job = await deps.registry.create({ kind: "image-bg", model, prompt: params.instruction, estimatedCost: est });
    await deps.registry.update(job.id, { state: "running" });
    const { result, interactionModel, startedFresh } = await refineImage(deps, {
      sessionId: params.session_id, imagePath: params.image_path,
      instruction: merged.prompt, aspectRatio: merged.aspect_ratio, resolution: merged.resolution, model,
    });
    if (!result.success) {
      await deps.registry.update(job.id, { state: "failed", error: result.error });
      return genErrorResult(result);
    }
    const saved = await saveResult(deps, result, {
      kind: "image", prefix: merged.prefix ?? "refined", outputDir: merged.output_dir,
      params: { aspect_ratio: merged.aspect_ratio, resolution: merged.resolution, refinement: true },
      estimatedCost: est, jobId: job.id,
    });
    let sessionId = params.session_id;
    if (result.interactionId) {
      if (sessionId && !startedFresh) {
        await deps.sessions.update(sessionId, { lastInteractionId: result.interactionId, lastOutputPath: saved[0].filePath });
      } else {
        sessionId = (await deps.sessions.create({
          model: interactionModel, mediaKind: "image",
          lastInteractionId: result.interactionId, lastOutputPath: saved[0].filePath,
        })).sessionId;
      }
    }
    await deps.registry.update(job.id, { state: "complete", outputs: saved.map((s) => s.filePath) });
    return completeResponse(deps, {
      result, saved, estimatedCost: est,
      extra: { job_id: job.id, session_id: sessionId, started_fresh: startedFresh || undefined },
    });
  });
}
```

- [ ] **Step 3: Implement `src/server.ts`**

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Deps } from "./types.js";
import { registerImageTools } from "./tools/images.js";

export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "gemini-media-mcp", version: "2.0.0" });
  registerImageTools(server, deps);
  // Later tasks add: registerVideoTools, registerAudioTools, registerBatchTools, registerJobTools, registerInfoTools
  return server;
}
```

- [ ] **Step 4: Rewrite `src/index.ts`**

```ts
#!/usr/bin/env node
/**
 * gemini-media-mcp — Gemini media generation MCP server (stdio entry).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadBrandKits, loadConfig } from "./config.js";
import { makeGeminiClient } from "./core/gemini/client.js";
import { JobRegistry } from "./core/jobs/registry.js";
import { SessionStore } from "./core/sessions.js";
import { LocalDiskStorage } from "./core/storage/local-disk.js";
import { buildServer } from "./server.js";
import type { Deps } from "./types.js";

/** Interactive image promises don't survive a restart; mark them failed honestly.
 *  (Task 11 extends this into full resume for video/batch jobs, which have remote refs.) */
async function reconcileJobsOnStartup(deps: Deps): Promise<void> {
  for (const job of deps.registry.incomplete()) {
    if (job.kind === "image-bg") {
      await deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted while this generation was in flight.", guidance: "Re-run the generation." },
      });
    }
  }
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
  const storage = new LocalDiskStorage(config.mediaDir);
  const registry = await JobRegistry.load(storage);
  const sessions = await SessionStore.load(storage);
  const ai = makeGeminiClient(config.apiKey);
  const brands = await loadBrandKits(storage);
  const deps: Deps = { config, storage, registry, sessions, ai, brands };

  await reconcileJobsOnStartup(deps);

  const server = buildServer(deps);
  await server.connect(new StdioServerTransport());
  console.error("gemini-media-mcp v2 running (stdio)");
  console.error(`Media dir: ${config.mediaDir} | brand kits: ${Object.keys(brands).join(", ") || "none"}`);
}

main().catch((err) => {
  console.error("Fatal server error:", err);
  process.exit(1);
});
```

- [ ] **Step 5: Delete superseded v1 services + ignore smoke output**

```bash
git rm src/services/gemini-client.ts src/services/image-storage.ts
printf '\nsmoke-output/\n' >> .gitignore
```

- [ ] **Step 6: Full typecheck + tests + build**

```bash
npm run typecheck && npm test && npm run build
```

Expected: all pass. If typecheck flags SDK type mismatches (`imageConfig`, `thinkingConfig`, `files.upload` shapes), fix ONLY with narrow casts at the call site and a comment — do not loosen tsconfig.

- [ ] **Step 7: Create `scripts/smoke.ts`** (image sections now; later tasks append sections):

```ts
/**
 * Gated real-API smoke test. Spends real money (~$0.10 for the image sections).
 * Usage:  npm run smoke            (all sections)
 *         npm run smoke -- images  (one section)
 * Requires GEMINI_API_KEY in env or in a local .env file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { loadBrandKits, loadConfig } from "../src/config.js";
import { makeGeminiClient } from "../src/core/gemini/client.js";
import { JobRegistry } from "../src/core/jobs/registry.js";
import { SessionStore } from "../src/core/sessions.js";
import { LocalDiskStorage } from "../src/core/storage/local-disk.js";
import { generateImageContent, refineImage } from "../src/core/gemini/images.js";
import type { Deps } from "../src/types.js";

// Minimal .env loader (no dependency)
if (fs.existsSync(".env")) {
  for (const line of fs.readFileSync(".env", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const only = process.argv[2];
let failures = 0;

async function section(name: string, fn: (deps: Deps) => Promise<void>, deps: Deps): Promise<void> {
  if (only && only !== name) return;
  const t0 = Date.now();
  try {
    await fn(deps);
    console.log(`PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const config = { ...loadConfig(process.env), mediaDir: path.resolve("smoke-output") };
  const storage = new LocalDiskStorage(config.mediaDir);
  const deps: Deps = {
    config, storage,
    registry: await JobRegistry.load(storage),
    sessions: await SessionStore.load(storage),
    ai: makeGeminiClient(config.apiKey),
    brands: await loadBrandKits(storage),
  };

  await section("images", async (d) => {
    // 1. Cheap draft generation (lite, 1K)
    const gen = await generateImageContent(d, { prompt: "A single ripe mango on a white plate, soft daylight, minimal." },
      { model: "gemini-3.1-flash-lite-image", resolution: "1K", aspectRatio: "1:1" });
    assert(gen.success, `generate failed: ${gen.error?.message}`);
    const bytes = Buffer.from(gen.media[0].base64Data, "base64");
    const saved = await d.storage.saveMedia({ bytes, mimeType: gen.media[0].mimeType, kind: "image", prefix: "smoke-gen" });
    assert(fs.existsSync(saved.filePath), "generated file missing on disk");

    // 2. Edit the generated image
    const edit = await generateImageContent(d, {
      prompt: "Change the plate to a dark slate board. Keep everything else identical.",
      images: [{ base64Data: gen.media[0].base64Data, mimeType: gen.media[0].mimeType }],
    }, { model: "gemini-3.1-flash-lite-image", resolution: "1K" });
    assert(edit.success, `edit failed: ${edit.error?.message}`);
  }, deps);

  await section("refine", async (d) => {
    // Interactions API end-to-end — THE step that verifies the new surface.
    const gen = await generateImageContent(d, { prompt: "A tiny cartoon robot waving, flat colors." },
      { model: "gemini-3.1-flash-lite-image", resolution: "1K" });
    assert(gen.success, `seed generation failed: ${gen.error?.message}`);
    const seed = await d.storage.saveMedia({
      bytes: Buffer.from(gen.media[0].base64Data, "base64"), mimeType: gen.media[0].mimeType, kind: "image", prefix: "smoke-seed",
    });
    const r1 = await refineImage(d, { imagePath: seed.filePath, instruction: "Make the robot red.", model: "gemini-3.1-flash-image" });
    assert(r1.result.success, `refine start failed: ${r1.result.error?.message} | RAW: ${JSON.stringify(r1.result.error)}`);
    assert(r1.result.interactionId, "no interactionId returned — check interactions.ts normalize() against the live response shape");
  }, deps);

  console.log(failures ? `\n${failures} section(s) FAILED` : "\nAll smoke sections passed.");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
```

- [ ] **Step 8: RUN the smoke — the repair is proven here**

```bash
npm run smoke
```

Expected: `PASS images`, `PASS refine`, exit 0, files in `smoke-output/images/`.
- If `images` fails with invalid_model → re-check current IDs at ai.google.dev/gemini-api/docs/models and fix `constants.ts`.
- If `refine` fails → print shows the raw error; adjust `interactions.ts` (`normalize()`, `response_format` key casing, or endpoint path) — that file is the single place interactions shapes live. Re-run until green.

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "feat: v2 image tools live — repaired GA models, refine sessions, brand kits, cost gates"
```

---

### Task 11: Video — Veo + Omni cores, tools, background runners, startup resume

**Files:**
- Create: `src/core/gemini/video-veo.ts`, `src/core/gemini/video-omni.ts`, `src/tools/poster.ts`, `src/tools/video.ts`
- Modify: `src/server.ts`, `src/index.ts`

Video is ALWAYS async (SPEC §3.3): tools validate → cost-gate → register job → launch a background runner → return the job id immediately. Runners live in `src/tools/video.ts` (tool-layer orchestration, same layer that owns the image background continuation). No unit tests — smoke + E2E verify.

- [ ] **Step 1: Implement `src/core/gemini/video-veo.ts`**

```ts
import type { GoogleGenAI } from "@google/genai";
import type { MediaBlob } from "../../types.js";

export interface VeoParams {
  model: string;
  prompt: string;
  firstFrame?: MediaBlob;
  lastFrame?: MediaBlob;
  referenceImages?: MediaBlob[]; // max 3, asset type (SPEC §2.2)
  extendVideoUri?: string;       // remote uri of a prior Veo-generated video
  negativePrompt?: string;
  aspectRatio?: string;   // "16:9" | "9:16"
  resolution?: string;    // "720p" | "1080p" | "4k"
  durationSeconds?: number; // 4 | 6 | 8
}

function toImage(blob: MediaBlob): Record<string, unknown> {
  return { imageBytes: blob.base64Data, mimeType: blob.mimeType };
}

/** Start a Veo long-running generation. Returns the operation (poll with getVeoOperation). */
export async function startVeoGeneration(ai: GoogleGenAI, p: VeoParams): Promise<{ name: string; operation: unknown }> {
  const config: Record<string, unknown> = {
    ...(p.aspectRatio ? { aspectRatio: p.aspectRatio } : {}),
    ...(p.resolution ? { resolution: p.resolution } : {}),
    ...(p.durationSeconds ? { durationSeconds: p.durationSeconds } : {}),
    ...(p.negativePrompt ? { negativePrompt: p.negativePrompt } : {}),
    ...(p.lastFrame ? { lastFrame: toImage(p.lastFrame) } : {}),
    ...(p.referenceImages?.length
      ? { referenceImages: p.referenceImages.map((r) => ({ image: toImage(r), referenceType: "asset" })) }
      : {}),
  };
  const operation = await (ai.models as unknown as {
    generateVideos: (req: Record<string, unknown>) => Promise<{ name?: string }>;
  }).generateVideos({
    model: p.model,
    prompt: p.prompt,
    ...(p.firstFrame ? { image: toImage(p.firstFrame) } : {}),
    ...(p.extendVideoUri ? { video: { uri: p.extendVideoUri } } : {}),
    ...(Object.keys(config).length ? { config } : {}),
  });
  return { name: operation.name ?? "", operation };
}

export interface VeoOperationStatus {
  done: boolean;
  operation: unknown;
  /** Set when done && success. */
  video?: { uri?: string; name?: string };
  error?: string;
}

/** One poll step. `operation` is the object from startVeoGeneration — or `{ name }` when resuming after restart. */
export async function getVeoOperation(ai: GoogleGenAI, operation: unknown): Promise<VeoOperationStatus> {
  const fresh = await (ai.operations as unknown as {
    getVideosOperation: (req: { operation: unknown }) => Promise<Record<string, unknown>>;
  }).getVideosOperation({ operation });
  const done = fresh.done === true;
  if (!done) return { done, operation: fresh };
  const error = fresh.error as { message?: string } | undefined;
  if (error) return { done, operation: fresh, error: error.message ?? JSON.stringify(error) };
  const generated = (fresh.response as { generatedVideos?: Array<{ video?: { uri?: string; name?: string } }> } | undefined)?.generatedVideos;
  const video = generated?.[0]?.video;
  if (!video) return { done, operation: fresh, error: "Operation finished but returned no video (possibly filtered)." };
  return { done, operation: fresh, video };
}
```

- [ ] **Step 2: Implement `src/core/gemini/video-omni.ts`**

```ts
import type { Deps, MediaBlob } from "../../types.js";
import { VIDEO_MODELS } from "../../constants.js";
import { createInteraction, type InteractionInputPart } from "./interactions.js";

export type OmniTask = "text_to_video" | "image_to_video" | "reference_to_video" | "edit";

export interface OmniParams {
  prompt: string;
  task: OmniTask;
  images?: MediaBlob[];        // first frame (image_to_video) or refs (reference_to_video; address as <IMAGE_REF_0>… in prompt)
  inputVideoUri?: string;      // Files API uri of the video to edit
  previousInteractionId?: string; // conversational video editing chain
  aspectRatio?: string;        // "16:9" | "9:16"
}

export interface OmniResult {
  interactionId: string;
  media: MediaBlob[];   // inline (≤4MB clips)
  fileUris: string[];   // uri-delivered larger clips
  text?: string;
}

export async function generateOmniVideo(deps: Deps, p: OmniParams): Promise<OmniResult> {
  const input: InteractionInputPart[] = [];
  for (const img of p.images ?? []) input.push({ type: "image", mimeType: img.mimeType, data: img.base64Data });
  if (p.inputVideoUri) input.push({ type: "video", mimeType: "video/mp4", uri: p.inputVideoUri });
  input.push({ type: "text", text: p.prompt });

  const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
    model: VIDEO_MODELS.omni.id,
    input,
    previousInteractionId: p.previousInteractionId,
    generationConfig: { video_config: { task: p.task } },
    responseFormat: {
      type: "video",
      delivery: "uri",
      ...(p.aspectRatio ? { aspect_ratio: p.aspectRatio } : {}),
    },
  });
  return { interactionId: ix.id, media: ix.media, fileUris: ix.fileUris, text: ix.text };
}
```

- [ ] **Step 3: Implement `src/tools/poster.ts`** (soft ffmpeg dependency):

```ts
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
```

- [ ] **Step 4: Implement `src/tools/video.ts`** — three tools + runners + resume:

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord, MediaBlob } from "../types.js";
import { VEO_DURATIONS, VEO_MAX_REFERENCE_IMAGES, VEO_POLL_INTERVAL_MS, VIDEO_ASPECT_RATIOS, VIDEO_MODELS, resolveModel } from "../constants.js";
import type { VideoResolution } from "../constants.js";
import { applyBrand } from "../config.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { classifyGeminiError, isRetryable } from "../core/errors.js";
import { uploadFileAndWait } from "../core/gemini/files.js";
import { downloadFromUri } from "../core/gemini/interactions.js";
import { generateOmniVideo } from "../core/gemini/video-omni.js";
import { getVeoOperation, startVeoGeneration, type VeoParams } from "../core/gemini/video-veo.js";
import { enhancePrompt } from "../core/gemini/prompt-enhancer.js";
import { errorResult, jsonBlock, type ToolResult } from "./shared.js";
import { extractPoster } from "./poster.js";

const OMNI_ID = VIDEO_MODELS.omni.id;
const VEO_API_MODELS = new Set([VIDEO_MODELS.veo.id, VIDEO_MODELS["veo-fast"].id, VIDEO_MODELS["veo-lite"].id]);

/** Throwing retry helper for non-GenResult async work (start/poll/download). */
async function retrying<T>(deps: Deps, jobId: string, fn: () => Promise<T>): Promise<T> {
  const delays = [5_000, 15_000, 45_000];
  let lastErr: unknown;
  for (let attempt = 0; attempt < Math.max(1, deps.config.retryMaxAttempts); attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isRetryable(classifyGeminiError(err).kind) || attempt === deps.config.retryMaxAttempts - 1) throw err;
      await deps.registry.update(jobId, { state: "retrying", attempts: attempt + 2 });
      await new Promise((r) => setTimeout(r, delays[Math.min(attempt, delays.length - 1)]));
    }
  }
  throw lastErr;
}

async function saveVideoOutput(
  deps: Deps, job: JobRecord, bytes: Buffer,
  extra: { remoteVideoUri?: string; interactionId?: string; sessionId?: string }
): Promise<string> {
  const meta = (job.meta ?? {}) as { prefix?: string; outputDir?: string; params?: Record<string, unknown> };
  const saved = await deps.storage.saveMedia({
    bytes, mimeType: "video/mp4", kind: "video",
    prefix: meta.prefix ?? "video", outputDir: meta.outputDir,
  });
  await deps.storage.writeSidecar(saved.filePath, {
    prompt: job.prompt, model: job.model,
    params: { ...(meta.params ?? {}), remote_video: extra.remoteVideoUri, interaction_id: extra.interactionId },
    estimated_cost: job.estimatedCost, created: new Date().toISOString(),
    job_id: job.id, session_id: extra.sessionId,
  });
  await deps.registry.update(job.id, { state: "complete", outputs: [saved.filePath] });
  console.error(`[background] ${job.id} video saved: ${saved.filename}`);
  return saved.filePath;
}

async function failJob(deps: Deps, jobId: string, err: unknown): Promise<void> {
  const classified = classifyGeminiError(err);
  await deps.registry.update(jobId, { state: "failed", error: classified });
  console.error(`[background] ${jobId} failed: ${classified.message}`);
}

/** Background runner: Veo LRO → poll → download → save. Also used by resume (pass a {name} operation). */
export function runVeoJob(deps: Deps, job: JobRecord, start: () => Promise<{ name: string; operation: unknown }>): void {
  void (async () => {
    try {
      await deps.registry.update(job.id, { state: "running" });
      const { name, operation } = await retrying(deps, job.id, start);
      if (name) await deps.registry.update(job.id, { remoteRef: name });
      let op: unknown = operation;
      // Veo generation: 11s to ~6min (SPEC §2.2)
      for (;;) {
        await new Promise((r) => setTimeout(r, VEO_POLL_INTERVAL_MS));
        const status = await retrying(deps, job.id, () => getVeoOperation(deps.ai, op));
        op = status.operation;
        if (!status.done) continue;
        if (status.error || !status.video) throw new Error(status.error ?? "No video in finished operation.");
        const uri = status.video.uri;
        if (!uri) throw new Error("Finished operation has no downloadable uri.");
        const bytes = await retrying(deps, job.id, () => downloadFromUri(deps.config.apiKey, uri));
        await saveVideoOutput(deps, job, bytes, { remoteVideoUri: uri });
        return;
      }
    } catch (err) {
      await failJob(deps, job.id, err);
    }
  })();
}

/** Background runner: Omni interaction → (inline | uri download) → save (+ session for edits). */
export function runOmniJob(
  deps: Deps, job: JobRecord,
  make: () => Promise<{ interactionId: string; media: MediaBlob[]; fileUris: string[]; text?: string }>,
  sessionSeed?: { existingSessionId?: string }
): void {
  void (async () => {
    try {
      await deps.registry.update(job.id, { state: "running" });
      const result = await retrying(deps, job.id, make);
      let bytes: Buffer;
      if (result.media[0]) {
        bytes = Buffer.from(result.media[0].base64Data, "base64");
      } else if (result.fileUris[0]) {
        bytes = await retrying(deps, job.id, () => downloadFromUri(deps.config.apiKey, result.fileUris[0]));
      } else {
        throw new Error(result.text ?? "Omni returned no video (possibly filtered).");
      }
      let sessionId = sessionSeed?.existingSessionId;
      const savedPath = await saveVideoOutput(deps, job, bytes, {
        interactionId: result.interactionId, sessionId,
      });
      if (result.interactionId) {
        if (sessionId && deps.sessions.get(sessionId)) {
          await deps.sessions.update(sessionId, { lastInteractionId: result.interactionId, lastOutputPath: savedPath });
        } else {
          sessionId = (await deps.sessions.create({
            model: OMNI_ID, mediaKind: "video",
            lastInteractionId: result.interactionId, lastOutputPath: savedPath,
          })).sessionId;
          await deps.registry.update(job.id, { meta: { ...job.meta, sessionId } });
        }
      }
    } catch (err) {
      await failJob(deps, job.id, err);
    }
  })();
}

/** Startup resume: re-attach pollers to Veo jobs (operation name survives); Omni jobs cannot resume. */
export function resumeVideoJobs(deps: Deps): void {
  for (const job of deps.registry.incomplete()) {
    if (job.kind === "video-veo" && job.remoteRef) {
      console.error(`[resume] re-attaching Veo poller for ${job.id} (${job.remoteRef})`);
      runVeoJob(deps, job, async () => ({ name: job.remoteRef as string, operation: { name: job.remoteRef } }));
    } else if (job.kind === "video-veo" || job.kind === "video-omni") {
      void deps.registry.update(job.id, {
        state: "failed",
        error: { kind: "unknown", message: "Server restarted before the video job got a resumable reference.", guidance: "Re-run the generation." },
      });
    }
  }
}

const generatingResponse = (deps: Deps, jobId: string, est: number, extra?: Record<string, unknown>): ToolResult => ({
  content: [jsonBlock({
    status: "generating",
    job_id: jobId,
    estimated_cost: est,
    estimated_cost_display: formatCost(est, deps.config),
    expected_time: "11s to ~6min depending on load",
    tip: "Poll gemini_get_job with this job_id. The mp4 saves to the videos/ folder automatically.",
    ...extra,
  })],
});

export function registerVideoTools(server: McpServer, deps: Deps): void {
  // ── gemini_generate_video ─────────────────────────────────────────────────
  server.registerTool("gemini_generate_video", {
    title: "Generate Video (Omni / Veo)",
    description: `Text-to-video and image-to-video. Returns a job_id immediately; the mp4 saves in the background (11s-6min). Native audio on all models.

MODELS & COST/SEC: omni (default, ~$0.10/s 720p, 3-10s clips, fastest+cheapest) | veo-lite ($0.05/s 720p) | veo-fast ($0.10-0.30/s, up to 4K) | veo ($0.40-0.60/s, highest quality).
VEO-ONLY FEATURES: last_frame (first→last interpolation), reference_paths (≤3 asset refs for character/product consistency), negative_prompt, resolution 1080p/4k, exact duration_seconds (4|6|8; 1080p/4k require 8). Longer sequences: generate clips and chain via gemini_extend_video (Veo) or feed clip N's final frame as clip N+1's first_frame.
9:16 for reels/stories, 16:9 for landscape. Prompt with subject+action, camera movement, lighting, mood, audio cues (or enhance_prompt:true).`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(4000),
      model: z.string().optional().describe("omni (default) | veo | veo-fast | veo-lite | raw ID."),
      first_frame: z.string().optional().describe("Image path used as the first frame (image-to-video)."),
      last_frame: z.string().optional().describe("Veo only: image path for the final frame — generates the transition."),
      reference_paths: z.array(z.string()).max(VEO_MAX_REFERENCE_IMAGES).optional().describe("Veo: up to 3 reference images (character/product consistency). Omni: refs addressed as <IMAGE_REF_0>… in the prompt."),
      negative_prompt: z.string().optional().describe("Veo only. For omni, put negatives in the prompt itself."),
      aspect_ratio: z.enum(VIDEO_ASPECT_RATIOS).optional(),
      resolution: z.enum(["720p", "1080p", "4k"]).optional().describe("Veo only (omni is 720p). 1080p/4k need duration_seconds 8; veo-lite has no 4k."),
      duration_seconds: z.union([z.literal(4), z.literal(6), z.literal(8)]).optional().describe("Veo only (omni chooses 3-10s itself)."),
      enhance_prompt: z.boolean().optional(),
      brand: z.string().optional().describe("Brand kit — merges style prefix + defaults."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const kit = params.brand ? deps.brands[params.brand] : undefined;
    if (params.brand && !kit) return errorResult(`Unknown brand kit '${params.brand}'.`);
    const merged = applyBrand({ prompt: params.prompt, model: params.model, aspect_ratio: params.aspect_ratio }, kit);
    const model = resolveModel(merged.model, "video");
    const isVeo = VEO_API_MODELS.has(model);
    const isOmni = model === OMNI_ID;
    if (!isVeo && !isOmni) return errorResult(`'${model}' is not a known video model.`, "Use omni, veo, veo-fast, veo-lite, or a valid raw video model ID.");

    // Feature validation
    if (!isVeo && (params.last_frame || params.negative_prompt || params.duration_seconds || (params.resolution && params.resolution !== "720p"))) {
      return errorResult("last_frame / negative_prompt / duration_seconds / 1080p/4k are Veo-only features.", "Set model to 'veo', 'veo-fast', or 'veo-lite' — or drop those params for omni.");
    }
    if (model === VIDEO_MODELS["veo-lite"].id && params.resolution === "4k") {
      return errorResult("veo-lite has no 4k.", "Use veo or veo-fast for 4k.");
    }
    const duration = params.duration_seconds ?? 8;
    if (isVeo && (params.resolution === "1080p" || params.resolution === "4k") && duration !== 8) {
      return errorResult("1080p/4k require duration_seconds: 8.");
    }

    const est = estimateCost({
      kind: "video", model,
      resolution: (params.resolution ?? "720p") as VideoResolution,
      durationSeconds: isVeo ? duration : undefined, // omni: assumed max 10s inside estimateCost
    });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let prompt = merged.prompt;
    if (params.enhance_prompt) prompt = (await enhancePrompt(deps, prompt, "video")).prompt;

    // Load local image inputs
    const readBlob = async (p: string | undefined): Promise<MediaBlob | undefined | string> => {
      if (!p) return undefined;
      const img = await deps.storage.readFileAsBase64(p);
      return img ? { base64Data: img.base64Data, mimeType: img.mimeType } : `Could not read image: '${p}'`;
    };
    const first = await readBlob(params.first_frame);
    if (typeof first === "string") return errorResult(first);
    const last = await readBlob(params.last_frame);
    if (typeof last === "string") return errorResult(last);
    const refs: MediaBlob[] = [];
    for (const p of params.reference_paths ?? []) {
      const b = await readBlob(p);
      if (typeof b === "string") return errorResult(b);
      if (b) refs.push(b);
    }

    const jobParams = {
      aspect_ratio: params.aspect_ratio, resolution: params.resolution, duration_seconds: isVeo ? duration : undefined,
      first_frame: params.first_frame, last_frame: params.last_frame, reference_paths: params.reference_paths, brand: params.brand,
    };
    const job = await deps.registry.create({
      kind: isVeo ? "video-veo" : "video-omni", model, prompt, estimatedCost: est,
      meta: { prefix: params.prefix ?? "video", outputDir: params.output_dir, params: jobParams },
    });

    if (isVeo) {
      const veoParams: VeoParams = {
        model, prompt, firstFrame: first, lastFrame: last,
        referenceImages: refs.length ? refs : undefined,
        negativePrompt: params.negative_prompt, aspectRatio: params.aspect_ratio,
        resolution: params.resolution, durationSeconds: duration,
      };
      runVeoJob(deps, job, () => startVeoGeneration(deps.ai, veoParams));
    } else {
      const task = first ? "image_to_video" : refs.length ? "reference_to_video" : "text_to_video";
      runOmniJob(deps, job, () => generateOmniVideo(deps, {
        prompt, task, images: first ? [first] : refs, aspectRatio: params.aspect_ratio,
      }));
    }
    return generatingResponse(deps, job.id, est, { model });
  });

  // ── gemini_extend_video ───────────────────────────────────────────────────
  server.registerTool("gemini_extend_video", {
    title: "Extend Video (Veo)",
    description: `Extend a Veo-GENERATED video by 7 seconds per call (up to 20 extensions, ~148s total, 720p only). The input must be a video this server generated with a veo model within the last 2 days (Google retains the remote copy 48h) — provenance is read from the video's sidecar. Cost: 7s at the model's per-second rate (veo: $2.80 → needs confirm_cost).`,
    inputSchema: z.object({
      video_path: z.string().describe("Path to a Veo-generated mp4 from this server (sidecar required)."),
      prompt: z.string().min(1).max(2000).describe("What happens in the next 7 seconds."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const sidecar = await deps.storage.readSidecar(params.video_path);
    if (!sidecar) return errorResult("No sidecar found next to that video.", "Only videos generated by this server can be extended (the sidecar carries the remote reference).");
    const remoteUri = (sidecar.params as { remote_video?: string }).remote_video;
    const model = sidecar.model;
    if (!remoteUri || !VEO_API_MODELS.has(model) || model === VIDEO_MODELS["veo-lite"].id) {
      return errorResult("This video can't be extended.", "Extension needs a veo/veo-fast-generated video with a remote reference (veo-lite and omni don't support extension). Note: remote copies expire after ~2 days.");
    }
    const est = estimateCost({ kind: "video", model, resolution: "720p", durationSeconds: 7 });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);
    const job = await deps.registry.create({
      kind: "video-veo", model, prompt: params.prompt, estimatedCost: est,
      meta: { prefix: params.prefix ?? "extended", outputDir: params.output_dir, params: { extends: params.video_path } },
    });
    runVeoJob(deps, job, () => startVeoGeneration(deps.ai, { model, prompt: params.prompt, extendVideoUri: remoteUri, resolution: "720p" }));
    return generatingResponse(deps, job.id, est);
  });

  // ── gemini_edit_video ─────────────────────────────────────────────────────
  server.registerTool("gemini_edit_video", {
    title: "Edit Video conversationally (Omni)",
    description: `Edit a video with a text instruction via Gemini Omni — change elements, restyle, adjust audio — preserving unedited content.
Start: video_path (a local mp4 ≤10s; >3s works best) + instruction → returns session_id.
Continue: session_id + next instruction (no re-upload). ~$1.00/edit (10s at $0.10/s). Input uploads via the Files API; source videos ≤3s are rejected upstream.`,
    inputSchema: z.object({
      instruction: z.string().min(1).max(2000),
      video_path: z.string().optional().describe("Start a session: local mp4 to edit (4-10s)."),
      session_id: z.string().optional().describe("Continue an existing video-edit session."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    if (!params.video_path && !params.session_id) return errorResult("Provide video_path (start) or session_id (continue).");
    const est = estimateCost({ kind: "video", model: OMNI_ID, resolution: "720p" });
    const budget = checkBudget(est, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    let previousInteractionId: string | undefined;
    let inputVideoUri: string | undefined;
    if (params.session_id) {
      const session = deps.sessions.get(params.session_id);
      if (!session) return errorResult(`Unknown session '${params.session_id}'.`, "Use the session_id returned by a previous edit, or pass video_path to start fresh.");
      previousInteractionId = session.lastInteractionId;
    } else {
      try {
        inputVideoUri = (await uploadFileAndWait(deps.ai, params.video_path as string, "video/mp4")).uri;
      } catch (err) {
        return errorResult(`Video upload failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const job = await deps.registry.create({
      kind: "video-omni", model: OMNI_ID, prompt: params.instruction, estimatedCost: est,
      meta: { prefix: params.prefix ?? "video-edit", outputDir: params.output_dir, params: { source: params.video_path, session: params.session_id } },
    });
    runOmniJob(deps, job, () => generateOmniVideo(deps, {
      prompt: params.instruction, task: "edit", inputVideoUri, previousInteractionId,
    }), { existingSessionId: params.session_id });
    return generatingResponse(deps, job.id, est, { note: "The response of gemini_get_job will include the session_id for follow-up edits." });
  });
}
```

Poster frames: `gemini_get_job` (Task 14) attaches `extractPoster()` output for completed video jobs — that's where the user actually looks at results.

- [ ] **Step 5: Wire into `src/server.ts` and `src/index.ts`**

server.ts — add:

```ts
import { registerVideoTools } from "./tools/video.js";
// inside buildServer, after registerImageTools:
registerVideoTools(server, deps);
```

index.ts — replace the image-only reconcile with video-aware resume:

```ts
import { resumeVideoJobs } from "./tools/video.js";
// in main(), replacing `await reconcileJobsOnStartup(deps);`:
await reconcileJobsOnStartup(deps); // still fails orphaned image-bg jobs
resumeVideoJobs(deps);              // re-attaches Veo pollers via remoteRef
```

(Keep `reconcileJobsOnStartup` filtering `kind === "image-bg"` only — `resumeVideoJobs` owns the video kinds. Batch resume arrives in Task 13.)

- [ ] **Step 6: Typecheck + tests + build** — `npm run typecheck && npm test && npm run build` → all pass.

- [ ] **Step 7: Extend smoke with a video section** — append to `scripts/smoke.ts` before the final `console.log`:

```ts
  await section("video-omni", async (d) => {
    const { generateOmniVideo } = await import("../src/core/gemini/video-omni.js");
    const { downloadFromUri } = await import("../src/core/gemini/interactions.js");
    const r = await generateOmniVideo(d, { prompt: "A paper boat drifting on a puddle, gentle rain, close-up.", task: "text_to_video", aspectRatio: "16:9" });
    assert(r.interactionId || r.media.length || r.fileUris.length, "omni returned nothing");
    const bytes = r.media[0]
      ? Buffer.from(r.media[0].base64Data, "base64")
      : await downloadFromUri(d.config.apiKey, r.fileUris[0]);
    assert(bytes.length > 10_000, `video suspiciously small: ${bytes.length}B`);
    const saved = await d.storage.saveMedia({ bytes, mimeType: "video/mp4", kind: "video", prefix: "smoke-omni" });
    console.log(`  omni video: ${saved.filePath} (${(bytes.length / 1e6).toFixed(1)}MB)`);
  }, deps);
```

Run: `npm run smoke -- video-omni` — expect PASS and a playable mp4 (~$0.30-1.00 spend). If the interactions request shape is off (task field name, response_format), the error text says so — fix in `video-omni.ts`/`interactions.ts` and re-run. A Veo smoke is deliberately NOT included ($0.40+/s) — Veo is verified in interactive E2E (Task 17) with the user's consent.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat: video generation — omni + veo, extension, conversational editing, resumable jobs"
```

---

### Task 12: Music (Lyria 3) + speech (TTS)

**Files:**
- Create: `src/core/gemini/music.ts`, `src/core/gemini/tts.ts`, `src/tools/audio.ts`
- Modify: `src/server.ts`
- Test: `tests/wav.test.ts` (pure WAV-header logic only)

- [ ] **Step 1: DOC-CHECK (do not skip):** fetch https://ai.google.dev/gemini-api/docs/music and https://ai.google.dev/gemini-api/docs/speech-generation (WebFetch or curl). Confirm: (a) the request surface for `lyria-3-clip-preview` (interactions vs generateContent vs dedicated method), (b) the TTS config shape (`speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName`) and current voice names, (c) TTS output format (historically raw 24kHz 16-bit mono PCM needing a WAV wrapper). The code below implements Lyria via the interactions wrapper and TTS via generateContent per SPEC §2.3 — adjust ONLY the affected core file if docs differ, then note the deviation in the commit message.

- [ ] **Step 2: Write failing WAV test** — `tests/wav.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { wavFromPcm } from "../src/core/gemini/tts.js";

describe("wavFromPcm", () => {
  it("wraps PCM in a valid RIFF/WAVE header", () => {
    const pcm = Buffer.alloc(1000, 7);
    const wav = wavFromPcm(pcm, 24000, 1, 16);
    expect(wav.length).toBe(44 + 1000);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + 1000);
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(24000);          // sample rate
    expect(wav.readUInt32LE(28)).toBe(24000 * 2);      // byte rate
    expect(wav.readUInt16LE(34)).toBe(16);             // bits per sample
    expect(wav.readUInt32LE(40)).toBe(1000);           // data size
    expect(wav.subarray(44).equals(pcm)).toBe(true);
  });
});
```

Run `npx vitest run tests/wav.test.ts` → FAIL.

- [ ] **Step 3: Implement `src/core/gemini/tts.ts`**

```ts
import type { Deps } from "../../types.js";
import { TTS_MODEL_ID } from "../../constants.js";
import { classifyGeminiError } from "../errors.js";
import type { ClassifiedError } from "../../types.js";

export function wavFromPcm(pcm: Buffer, sampleRate = 24000, channels = 1, bitDepth = 16): Buffer {
  const byteRate = (sampleRate * channels * bitDepth) / 8;
  const blockAlign = (channels * bitDepth) / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);           // fmt chunk size
  header.writeUInt16LE(1, 20);            // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export interface TtsResult {
  success: boolean;
  bytes?: Buffer;      // ready-to-save audio (wav-wrapped if the API returned raw PCM)
  mimeType?: string;
  error?: ClassifiedError;
}

export async function generateSpeech(deps: Deps, text: string, voice: string): Promise<TtsResult> {
  try {
    const response = await deps.ai.models.generateContent({
      model: TTS_MODEL_ID,
      contents: [{ role: "user", parts: [{ text }] }],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      } as Record<string, unknown>,
    });
    const candidates = (response as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } }> }).candidates;
    const inline = candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
    if (!inline?.data) return { success: false, error: { kind: "unknown", message: "TTS returned no audio.", guidance: "Shorten the text or try a different voice." } };
    const raw = Buffer.from(inline.data, "base64");
    const mime = inline.mimeType ?? "";
    if (mime.includes("wav") || mime.includes("mpeg") || mime.includes("mp3")) {
      return { success: true, bytes: raw, mimeType: mime.includes("wav") ? "audio/wav" : "audio/mpeg" };
    }
    // Default Gemini TTS output: raw PCM (e.g. audio/L16;rate=24000) → wrap as WAV
    const rateMatch = mime.match(/rate=(\d+)/);
    return { success: true, bytes: wavFromPcm(raw, rateMatch ? Number(rateMatch[1]) : 24000), mimeType: "audio/wav" };
  } catch (err) {
    return { success: false, error: classifyGeminiError(err) };
  }
}
```

- [ ] **Step 4: Implement `src/core/gemini/music.ts`**

```ts
import type { Deps, MediaBlob } from "../../types.js";
import { createInteraction, downloadFromUri } from "./interactions.js";

export interface MusicResult {
  success: boolean;
  bytes?: Buffer;
  mimeType?: string;
  text?: string;
  errorMessage?: string;
}

/** Lyria 3 via the interactions wrapper (doc-check in Task 12 Step 1 confirms/adjusts the surface). */
export async function generateMusic(deps: Deps, prompt: string, modelId: string): Promise<MusicResult> {
  const ix = await createInteraction({ ai: deps.ai, apiKey: deps.config.apiKey }, {
    model: modelId,
    input: prompt,
    responseFormat: { type: "audio" },
  });
  const inline: MediaBlob | undefined = ix.media[0];
  if (inline) {
    return { success: true, bytes: Buffer.from(inline.base64Data, "base64"), mimeType: inline.mimeType || "audio/mpeg", text: ix.text };
  }
  if (ix.fileUris[0]) {
    return { success: true, bytes: await downloadFromUri(deps.config.apiKey, ix.fileUris[0]), mimeType: "audio/mpeg", text: ix.text };
  }
  return { success: false, errorMessage: ix.text ?? "Lyria returned no audio." };
}
```

- [ ] **Step 5: Implement `src/tools/audio.ts`**

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps } from "../types.js";
import { MUSIC_MODELS, TTS_MODEL_ID, resolveModel } from "../constants.js";
import { estimateCost, formatCost } from "../core/cost.js";
import { classifyGeminiError } from "../core/errors.js";
import { generateMusic } from "../core/gemini/music.js";
import { generateSpeech } from "../core/gemini/tts.js";
import { errorResult, jsonBlock } from "./shared.js";

export function registerAudioTools(server: McpServer, deps: Deps): void {
  // ── gemini_generate_music ────────────────────────────────────────────────
  server.registerTool("gemini_generate_music", {
    title: "Generate Music (Lyria 3)",
    description: `Generate music from a text prompt. 'lyria-clip' (default): clips up to 30s, $0.04 — reel/short background music. 'lyria-pro': full-length songs, $0.08.
Prompt with genre, mood, tempo, instrumentation — e.g. "warm lo-fi hip hop, 80 BPM, vinyl crackle, mellow Rhodes chords, soft rain ambience". Runs as a background job; poll gemini_get_job.`,
    inputSchema: z.object({
      prompt: z.string().min(1).max(2000),
      model: z.string().optional().describe("lyria-clip (default) | lyria-pro"),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const model = resolveModel(params.model, "music");
    const est = estimateCost({ kind: "music", model });
    const job = await deps.registry.create({
      kind: "music", model, prompt: params.prompt, estimatedCost: est,
      meta: { prefix: params.prefix ?? "music", outputDir: params.output_dir },
    });
    void (async () => {
      try {
        await deps.registry.update(job.id, { state: "running" });
        const r = await generateMusic(deps, params.prompt, model);
        if (!r.success || !r.bytes) throw new Error(r.errorMessage ?? "No audio returned.");
        const saved = await deps.storage.saveMedia({ bytes: r.bytes, mimeType: r.mimeType ?? "audio/mpeg", kind: "audio", prefix: params.prefix ?? "music", outputDir: params.output_dir });
        await deps.storage.writeSidecar(saved.filePath, { prompt: params.prompt, model, params: {}, estimated_cost: est, created: new Date().toISOString(), job_id: job.id });
        await deps.registry.update(job.id, { state: "complete", outputs: [saved.filePath] });
      } catch (err) {
        await deps.registry.update(job.id, { state: "failed", error: classifyGeminiError(err) });
      }
    })();
    return { content: [jsonBlock({ status: "generating", job_id: job.id, estimated_cost: est, estimated_cost_display: formatCost(est, deps.config), tip: "Poll gemini_get_job." })] };
  });

  // ── gemini_generate_speech ───────────────────────────────────────────────
  server.registerTool("gemini_generate_speech", {
    title: "Generate Speech (TTS)",
    description: `Text-to-speech voiceover via ${TTS_MODEL_ID}. Saves a .wav. Steer delivery with bracketed style cues in the text, e.g. "[warm, conversational] Welcome back...". Voices include Kore (firm), Puck (upbeat), Charon (informative), Fenrir (excitable), Aoede (breezy), Leda (youthful) — full list in the speech-generation docs. Cost ≈ $0.02-0.05 per few hundred words (estimate returned).`,
    inputSchema: z.object({
      text: z.string().min(1).max(8000).describe("What to say. Bracketed style cues allowed."),
      voice: z.string().optional().describe("Prebuilt voice name (default Kore)."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const est = estimateCost({ kind: "tts", textChars: params.text.length });
    const r = await generateSpeech(deps, params.text, params.voice ?? "Kore");
    if (!r.success || !r.bytes) return errorResult(r.error?.message ?? "TTS failed.", r.error?.guidance);
    const saved = await deps.storage.saveMedia({ bytes: r.bytes, mimeType: r.mimeType ?? "audio/wav", kind: "audio", prefix: params.prefix ?? "speech", outputDir: params.output_dir });
    await deps.storage.writeSidecar(saved.filePath, { prompt: params.text.slice(0, 500), model: TTS_MODEL_ID, params: { voice: params.voice ?? "Kore" }, estimated_cost: est, created: new Date().toISOString() });
    return { content: [jsonBlock({ status: "complete", file: saved.filePath, voice: params.voice ?? "Kore", estimated_cost: est, estimated_cost_display: formatCost(est, deps.config) })] };
  });
}
```

- [ ] **Step 6: Wire into server.ts** (`import { registerAudioTools } ...; registerAudioTools(server, deps);`), then `npm run typecheck && npm test && npm run build` → pass (wav test now green).

- [ ] **Step 7: Extend smoke** — append sections `music` (lyria-clip, assert bytes > 50KB saved to audio/) and `tts` (say "Gemini media MCP smoke test passed.", assert .wav saved, header bytes "RIFF"). Run `npm run smoke -- music` and `npm run smoke -- tts` → PASS (~$0.05 total). If `music` fails with an interactions shape error, apply the doc-check findings from Step 1 to `music.ts` only.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat: audio — lyria music jobs + tts with wav wrapping"
```

---

### Task 13: Batch generation (50% off)

**Files:**
- Create: `src/core/gemini/batch.ts`, `src/tools/batch.ts`
- Modify: `src/server.ts`, `src/index.ts`

- [ ] **Step 1: DOC-CHECK:** fetch https://ai.google.dev/gemini-api/docs/batch-mode — confirm `ai.batches.create` inline-request shape for image models (SPEC §2.4 verified it exists with JS examples) and the state names (`JOB_STATE_SUCCEEDED`, `JOB_STATE_FAILED`, `JOB_STATE_RUNNING`…). Adjust `batch.ts` if field names differ.

- [ ] **Step 2: Implement `src/core/gemini/batch.ts`**

```ts
import type { GoogleGenAI } from "@google/genai";
import type { MediaBlob } from "../../types.js";

export interface BatchItem {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
}

export async function submitImageBatch(
  ai: GoogleGenAI, model: string, items: BatchItem[], displayName: string
): Promise<{ name: string }> {
  const batches = (ai as unknown as { batches: { create: (req: Record<string, unknown>) => Promise<{ name?: string }> } }).batches;
  const job = await batches.create({
    model,
    src: items.map((it) => ({
      contents: [{ role: "user", parts: [{ text: it.prompt }] }],
      config: {
        responseModalities: ["TEXT", "IMAGE"],
        ...(it.aspectRatio || it.resolution
          ? { imageConfig: { ...(it.aspectRatio ? { aspectRatio: it.aspectRatio } : {}), ...(it.resolution ? { imageSize: it.resolution } : {}) } }
          : {}),
      },
    })),
    config: { displayName },
  });
  if (!job.name) throw new Error("Batch API returned no job name.");
  return { name: job.name };
}

export interface BatchStatus {
  state: string; // JOB_STATE_PENDING | RUNNING | SUCCEEDED | FAILED | CANCELLED
  done: boolean;
  succeeded: boolean;
  raw: unknown;
}

export async function getBatchStatus(ai: GoogleGenAI, name: string): Promise<BatchStatus> {
  const batches = (ai as unknown as { batches: { get: (req: { name: string }) => Promise<Record<string, unknown>> } }).batches;
  const raw = await batches.get({ name });
  const state = String(raw.state ?? "");
  return {
    state,
    done: ["JOB_STATE_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED"].includes(state),
    succeeded: state === "JOB_STATE_SUCCEEDED",
    raw,
  };
}

/** Pull per-item images out of a succeeded batch (inlined responses). */
export function extractBatchImages(raw: unknown): Array<{ index: number; media: MediaBlob[]; error?: string }> {
  const dest = (raw as { dest?: { inlinedResponses?: Array<Record<string, unknown>> } }).dest;
  const responses = dest?.inlinedResponses ?? [];
  return responses.map((entry, index) => {
    const err = entry.error as { message?: string } | undefined;
    if (err) return { index, media: [], error: err.message ?? JSON.stringify(err) };
    const resp = (entry.response ?? entry) as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } }> };
    const media: MediaBlob[] = [];
    for (const part of resp.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) media.push({ base64Data: part.inlineData.data, mimeType: part.inlineData.mimeType ?? "image/png" });
    }
    return { index, media, error: media.length ? undefined : "No image in batch response (possibly filtered)." };
  });
}
```

- [ ] **Step 3: Implement `src/tools/batch.ts`**

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord } from "../types.js";
import { BATCH_POLL_INTERVAL_MS, resolveModel, type ImageResolution } from "../constants.js";
import { checkBudget, estimateCost, formatCost } from "../core/cost.js";
import { classifyGeminiError } from "../core/errors.js";
import { extractBatchImages, getBatchStatus, submitImageBatch, type BatchItem } from "../core/gemini/batch.js";
import { errorResult, jsonBlock } from "./shared.js";

/** Background poller: check every minute, save all images on success. Resumable via remoteRef. */
export function runBatchJob(deps: Deps, job: JobRecord): void {
  void (async () => {
    try {
      const name = job.remoteRef;
      if (!name) throw new Error("Batch job has no remote name.");
      for (;;) {
        await new Promise((r) => setTimeout(r, BATCH_POLL_INTERVAL_MS));
        const status = await getBatchStatus(deps.ai, name);
        if (!status.done) continue;
        if (!status.succeeded) throw new Error(`Batch ended in ${status.state}.`);
        const meta = (job.meta ?? {}) as { prefix?: string; outputDir?: string; prompts?: string[] };
        const outputs: string[] = [];
        for (const item of extractBatchImages(status.raw)) {
          if (!item.media.length) {
            console.error(`[batch] item ${item.index} failed: ${item.error}`);
            continue;
          }
          const saved = await deps.storage.saveMedia({
            bytes: Buffer.from(item.media[0].base64Data, "base64"),
            mimeType: item.media[0].mimeType, kind: "image",
            prefix: `${meta.prefix ?? "batch"}-${String(item.index + 1).padStart(2, "0")}`,
            outputDir: meta.outputDir,
          });
          await deps.storage.writeSidecar(saved.filePath, {
            prompt: meta.prompts?.[item.index] ?? job.prompt, model: job.model,
            params: { batch: true, batch_index: item.index },
            estimated_cost: job.estimatedCost / Math.max(1, meta.prompts?.length ?? 1),
            created: new Date().toISOString(), job_id: job.id,
          });
          outputs.push(saved.filePath);
        }
        await deps.registry.update(job.id, { state: "complete", outputs });
        console.error(`[batch] ${job.id} complete: ${outputs.length} images.`);
        return;
      }
    } catch (err) {
      await deps.registry.update(job.id, { state: "failed", error: classifyGeminiError(err) });
    }
  })();
}

export function resumeBatchJobs(deps: Deps): void {
  for (const job of deps.registry.incomplete()) {
    if (job.kind !== "batch") continue;
    if (job.remoteRef) {
      console.error(`[resume] re-attaching batch poller for ${job.id}`);
      runBatchJob(deps, job);
    } else {
      void deps.registry.update(job.id, { state: "failed", error: { kind: "unknown", message: "Server restarted before batch submission completed.", guidance: "Re-submit the batch." } });
    }
  }
}

export function registerBatchTools(server: McpServer, deps: Deps): void {
  server.registerTool("gemini_batch_generate", {
    title: "Batch Generate Images (50% off)",
    description: `Submit up to 100 image prompts as one Batch API job at HALF the per-image price. Target turnaround ≤24h, usually much faster (often minutes). Perfect for non-urgent volume: mascot template sets, carousel backgrounds, content-calendar batches.
Each prompt can be a plain string or {prompt, aspect_ratio}. max_budget trims the list from the END to fit. Results save as <prefix>-01, -02, … Poll gemini_get_job.`,
    inputSchema: z.object({
      prompts: z.array(z.union([
        z.string(),
        z.object({ prompt: z.string(), aspect_ratio: z.string().optional() }).strict(),
      ])).min(1).max(100),
      model: z.string().optional().describe("Default nano-banana-2. Lite is cheapest ($0.0168/image batched)."),
      resolution: z.enum(["512px", "1K", "2K", "4K"]).optional(),
      aspect_ratio: z.string().optional().describe("Default for items that don't set their own."),
      max_budget: z.number().positive().optional().describe("USD cap — prompt list is trimmed from the end to fit."),
      prefix: z.string().optional(),
      output_dir: z.string().optional(),
      confirm_cost: z.boolean().optional(),
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    const model = resolveModel(params.model, "image");
    const unit = estimateCost({ kind: "image", model, resolution: params.resolution as ImageResolution | undefined, batch: true });
    let items: BatchItem[] = params.prompts.map((p) =>
      typeof p === "string"
        ? { prompt: p, aspectRatio: params.aspect_ratio, resolution: params.resolution }
        : { prompt: p.prompt, aspectRatio: p.aspect_ratio ?? params.aspect_ratio, resolution: params.resolution }
    );
    let trimNote: string | undefined;
    if (params.max_budget !== undefined && unit > 0) {
      const affordable = Math.floor(params.max_budget / unit);
      if (affordable === 0) return errorResult(`max_budget $${params.max_budget} doesn't cover one batched image at ${formatCost(unit, deps.config)}.`);
      if (affordable < items.length) {
        trimNote = `Trimmed from ${items.length} to ${affordable} prompts to fit max_budget $${params.max_budget}.`;
        items = items.slice(0, affordable);
      }
    }
    const total = unit * items.length;
    const budget = checkBudget(total, params.confirm_cost ?? false, deps.config);
    if (!budget.ok) return errorResult(budget.message);

    const job = await deps.registry.create({
      kind: "batch", model, prompt: `[batch of ${items.length}] ${items[0].prompt.slice(0, 80)}…`, estimatedCost: total,
      meta: { prefix: params.prefix ?? "batch", outputDir: params.output_dir, prompts: items.map((i) => i.prompt) },
    });
    try {
      const { name } = await submitImageBatch(deps.ai, model, items, `gemini-media-mcp ${job.id}`);
      await deps.registry.update(job.id, { state: "running", remoteRef: name });
    } catch (err) {
      const classified = classifyGeminiError(err);
      await deps.registry.update(job.id, { state: "failed", error: classified });
      return errorResult(classified.message, classified.guidance);
    }
    runBatchJob(deps, deps.registry.get(job.id) as JobRecord);
    return {
      content: [jsonBlock({
        status: "submitted",
        job_id: job.id,
        images: items.length,
        estimated_total_cost: total,
        estimated_cost_display: formatCost(total, deps.config),
        savings_vs_interactive: formatCost(total, deps.config) + " (50% off standard)",
        note: trimNote,
        tip: "Batches usually land within minutes to a few hours (≤24h worst case). Poll gemini_get_job.",
      })],
    };
  });
}
```

- [ ] **Step 4: Wire in** — server.ts: `registerBatchTools(server, deps);` · index.ts: `import { resumeBatchJobs } from "./tools/batch.js";` and call `resumeBatchJobs(deps);` after `resumeVideoJobs(deps);`.

- [ ] **Step 5: Typecheck + tests + build** → pass.

- [ ] **Step 6: Extend smoke** — append a `batch` section: submit 2 lite prompts, assert a job `name` comes back and `getBatchStatus` returns a valid state, then print "submitted — completion verified in E2E" WITHOUT waiting (batches can take a while; the poller finishes it — `smoke-output/.state/jobs.json` will show completion later). Run `npm run smoke -- batch` → PASS (~$0.04).

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat: batch image generation at 50% pricing with resumable polling"
```

---

### Task 14: Jobs, status, and info tools

**Files:**
- Create: `src/tools/jobs.ts`, `src/tools/info.ts`
- Modify: `src/server.ts`

- [ ] **Step 1: Implement `src/tools/jobs.ts`**

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps, JobRecord } from "../types.js";
import { IMAGE_MODELS } from "../constants.js";
import { estimateCost, formatCost } from "../core/cost.js";
import { generateImageContent } from "../core/gemini/images.js";
import { errorResult, jsonBlock, type ContentBlock } from "./shared.js";
import { extractPoster, ffmpegAvailable } from "./poster.js";

function jobJson(deps: Deps, job: JobRecord): Record<string, unknown> {
  return {
    job_id: job.id, kind: job.kind, state: job.state, model: job.model,
    prompt: job.prompt.length > 120 ? `${job.prompt.slice(0, 120)}…` : job.prompt,
    attempts: job.attempts, outputs: job.outputs,
    estimated_cost: job.estimatedCost,
    estimated_cost_display: formatCost(job.estimatedCost, deps.config),
    created: job.created, updated: job.updated,
    session_id: (job.meta as { sessionId?: string } | undefined)?.sessionId,
    error: job.error,
  };
}

export function registerJobTools(server: McpServer, deps: Deps): void {
  // ── gemini_get_job ────────────────────────────────────────────────────────
  server.registerTool("gemini_get_job", {
    title: "Get Job Status/Result",
    description: `Status and result of one background job (video, batch, music, or a pending image). Completed image jobs return the image inline; completed video jobs return a poster frame when ffmpeg is installed.`,
    inputSchema: z.object({ job_id: z.string() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (params) => {
    const job = deps.registry.get(params.job_id);
    if (!job) return errorResult(`Unknown job '${params.job_id}'.`, "See gemini_list_jobs for recent job ids.");
    const content: ContentBlock[] = [jsonBlock(jobJson(deps, job))];
    if (job.state === "complete") {
      for (const out of job.outputs.slice(0, 2)) {
        if (/\.(png|jpe?g|webp)$/i.test(out)) {
          const img = await deps.storage.readFileAsBase64(out);
          if (img) content.push({ type: "image", data: img.base64Data, mimeType: img.mimeType });
        } else if (/\.(mp4|webm)$/i.test(out)) {
          const poster = extractPoster(out);
          if (poster) content.push({ type: "image", data: poster.base64Data, mimeType: poster.mimeType });
        }
      }
    }
    return { content };
  });

  // ── gemini_list_jobs ──────────────────────────────────────────────────────
  server.registerTool("gemini_list_jobs", {
    title: "List Jobs",
    description: "Recent background jobs (all kinds), newest first, with states, costs, and outputs.",
    inputSchema: z.object({
      state: z.enum(["pending", "running", "retrying", "complete", "failed"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (params) => {
    const jobs = deps.registry.list({ state: params.state, limit: params.limit ?? 20 });
    const spend = deps.registry.spendSummary();
    return {
      content: [jsonBlock({
        jobs: jobs.map((j) => jobJson(deps, j)),
        spend_today: formatCost(spend.todayUsd, deps.config),
        spend_total: formatCost(spend.totalUsd, deps.config),
      })],
    };
  });

  // ── gemini_status ─────────────────────────────────────────────────────────
  server.registerTool("gemini_status", {
    title: "Service Health + Spend Dashboard",
    description: `One-call dashboard: Gemini API reachability (free ping), recent failure rates from YOUR job history (detects "model overloaded" streaks), in-flight jobs, and the spend ledger (today/total).
deep:true additionally runs one real Lite image generation (~$0.03) as a true end-to-end probe — use when generations have been failing and you want to know if Gemini recovered. Note: a stdio server cannot push "it's back online" notifications; failed jobs auto-retry with backoff instead, so re-check here or via gemini_list_jobs.`,
    inputSchema: z.object({ deep: z.boolean().optional() }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (params) => {
    // Free reachability ping
    let reachable = false;
    let pingMs = -1;
    try {
      const t0 = Date.now();
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=1`, {
        headers: { "x-goog-api-key": deps.config.apiKey },
      });
      reachable = resp.ok;
      pingMs = Date.now() - t0;
    } catch { /* unreachable */ }

    const stats = deps.registry.recentFailureStats(20);
    const verdict =
      !reachable ? "API unreachable — network or key problem."
      : stats.overloaded >= 2 ? `Likely overloaded: ${stats.overloaded} of the last ${stats.total} finished jobs failed with overload/quota errors. Background jobs auto-retry.`
      : stats.failed > 0 ? `Mostly healthy: ${stats.failed}/${stats.total} recent jobs failed (last: ${stats.lastError?.kind}).`
      : "Healthy: API reachable, no recent failures.";

    let deepProbe: Record<string, unknown> | undefined;
    if (params.deep) {
      const model = IMAGE_MODELS["nano-banana-2-lite"].id;
      const est = estimateCost({ kind: "image", model, resolution: "1K" });
      const t0 = Date.now();
      const r = await generateImageContent(deps, { prompt: "A green circle on white." }, { model, resolution: "1K" });
      deepProbe = {
        passed: r.success,
        latency_ms: Date.now() - t0,
        cost: formatCost(est, deps.config),
        ...(r.success ? {} : { error: r.error }),
      };
      const job = await deps.registry.create({ kind: "image-bg", model, prompt: "[health probe]", estimatedCost: est });
      await deps.registry.update(job.id, { state: r.success ? "complete" : "failed", error: r.error });
    }

    const pending = deps.registry.incomplete();
    const spend = deps.registry.spendSummary();
    return {
      content: [jsonBlock({
        verdict,
        api_reachable: reachable,
        ping_ms: pingMs,
        recent_jobs: { finished: stats.total, failed: stats.failed, overload_or_quota: stats.overloaded },
        in_flight: pending.map((j) => ({ job_id: j.id, kind: j.kind, state: j.state, since: j.created })),
        spend: { today: formatCost(spend.todayUsd, deps.config), total: formatCost(spend.totalUsd, deps.config), jobs_recorded: spend.jobs },
        ffmpeg_poster_frames: ffmpegAvailable(),
        deep_probe: deepProbe,
      })],
    };
  });
}
```

- [ ] **Step 2: Implement `src/tools/info.ts`**

```ts
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps } from "../types.js";
import { ASPECT_RATIOS, IMAGE_MODELS, MUSIC_MODELS, PRICING, TTS_MODEL_ID, VIDEO_MODELS } from "../constants.js";
import { loadBrandKits } from "../config.js";
import { jsonBlock } from "./shared.js";

export function registerInfoTools(server: McpServer, deps: Deps): void {
  // ── gemini_list_models ────────────────────────────────────────────────────
  server.registerTool("gemini_list_models", {
    title: "List Models & Pricing",
    description: "All models this server exposes (image, video, music, TTS) with friendly names, IDs, pricing, and supported options.",
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const lines = ["# gemini-media-mcp models\n"];
    lines.push("## Images (per image; batch = 50% off)\n");
    for (const [key, m] of Object.entries(IMAGE_MODELS)) {
      const tiers = Object.entries(PRICING.image[m.id] ?? {}).map(([r, p]) => `${r} $${p}`).join(" / ");
      lines.push(`- **${key}** \`${m.id}\` — ${m.description} — ${tiers}`);
    }
    lines.push("\n## Video (per second of output)\n");
    for (const [key, m] of Object.entries(VIDEO_MODELS)) {
      const tiers = Object.entries(PRICING.videoPerSecond[m.id] ?? {}).map(([r, p]) => `${r} $${p}/s`).join(" / ");
      lines.push(`- **${key}** \`${m.id}\` — ${m.description} — ${tiers}`);
    }
    lines.push("\n## Audio\n");
    for (const [key, m] of Object.entries(MUSIC_MODELS)) {
      lines.push(`- **${key}** \`${m.id}\` — ${m.description} — $${PRICING.music[m.id]}/song`);
    }
    lines.push(`- **tts** \`${TTS_MODEL_ID}\` — voiceover; ~$0.02-0.05 per few hundred words`);
    lines.push(`\nImage aspect ratios: ${ASPECT_RATIOS.join(", ")}. Video: 16:9, 9:16.`);
    lines.push("\n> Preview model IDs drift. On invalid_model errors check https://ai.google.dev/gemini-api/docs/models and pass the raw ID.");
    return { content: [{ type: "text", text: lines.join("\n") }] };
  });

  // ── gemini_list_media ─────────────────────────────────────────────────────
  server.registerTool("gemini_list_media", {
    title: "List Generated Media",
    description: "Generated images/videos/audio, newest first, with prompt snippets from sidecars. Replaces v1's gemini_list_images.",
    inputSchema: z.object({
      type: z.enum(["image", "video", "audio", "all"]).optional(),
      output_dir: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (params) => {
    const media = await deps.storage.listMedia({ outputDir: params.output_dir, type: params.type ?? "all", limit: params.limit ?? 20 });
    const pending = deps.registry.incomplete();
    const lines: string[] = [];
    if (pending.length) {
      lines.push(`# In-flight (${pending.length})\n`);
      for (const j of pending) lines.push(`- ${j.id} — ${j.kind} — ${j.state} — since ${j.created}`);
      lines.push("");
    }
    if (!media.length) {
      lines.push("No media found." + (pending.length ? " (Jobs above are still running.)" : ""));
    } else {
      lines.push(`# Media (${media.length})\n`);
      for (const m of media) {
        lines.push(`- **${m.filename}** [${m.kind}] — ${(m.size / 1024).toFixed(0)} KB — ${m.created.toISOString().slice(0, 16).replace("T", " ")}`);
        if (m.promptSnippet) lines.push(`  "${m.promptSnippet}"`);
        lines.push(`  \`${m.filePath}\``);
      }
    }
    return { content: [{ type: "text", text: lines.join("\n") }] };
  });

  // ── gemini_list_references ────────────────────────────────────────────────
  server.registerTool("gemini_list_references", {
    title: "List Reference Folders",
    description: "Reference-image folders (for gemini_generate_with_references and brand kits) with image counts. Default base: <media_dir>/references/.",
    inputSchema: z.object({ references_dir: z.string().optional() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (params) => {
    const folders = await deps.storage.listReferenceFolders(params.references_dir);
    if (!folders.length) {
      return { content: [{ type: "text", text: `No reference folders found. Create e.g. ${deps.storage.rootDir}/references/dwight/ and drop mascot images inside.` }] };
    }
    const lines = ["# Reference folders\n"];
    for (const f of folders) lines.push(`- **${f.name}** — ${f.imageCount} images — \`${f.path}\``);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  });

  // ── gemini_brand_kits ─────────────────────────────────────────────────────
  server.registerTool("gemini_brand_kits", {
    title: "List Brand Kits",
    description: "Brand kits from brands.json at the media root (re-read on every call — edits apply without restart). A kit bundles reference_folder, style_prefix, and defaults; use via the `brand` param on generation tools.",
    inputSchema: z.object({}).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    const fresh = await loadBrandKits(deps.storage);
    // refresh the live deps object so generation tools see edits immediately
    for (const k of Object.keys(deps.brands)) delete deps.brands[k];
    Object.assign(deps.brands, fresh);
    if (!Object.keys(fresh).length) {
      return { content: [jsonBlock({
        brands: {},
        setup: `Create ${deps.storage.rootDir}/brands.json — example: {"tiny-leaves": {"reference_folder": "${deps.storage.rootDir}/references/tiny-leaves", "style_prefix": "Soft natural light, earthy greens.", "default_aspect_ratio": "4:5", "default_model": "nano-banana-2", "default_resolution": "2K"}}`,
      })] };
    }
    return { content: [jsonBlock({ brands: fresh, usage: "Pass brand:'<name>' on generate/edit/reference/video tools. Explicit args always win over kit defaults." })] };
  });
}
```

- [ ] **Step 3: Wire into server.ts** — final assembly:

```ts
import { registerJobTools } from "./tools/jobs.js";
import { registerInfoTools } from "./tools/info.js";
// inside buildServer:
registerJobTools(server, deps);
registerInfoTools(server, deps);
```

- [ ] **Step 4: Typecheck + tests + build** → pass. Tool count check: start the server and confirm 16 tools register (5 image, 3 video, 2 audio, 1 batch, 3 jobs/status, 4 info — minus 2: get_job/list_jobs/status are the 3 jobs tools, info is 4 → total 18... count them in the startup log). Add to index.ts main() after connect: `console.error("Tools registered: 18");` — keep the literal in sync.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat: job inspection, health/spend dashboard, media/model/brand info tools"
```

---

### Task 15: Full smoke run + hardening

**Files:**
- Modify: `scripts/smoke.ts` (only if fixes are needed)

- [ ] **Step 1: Full gate** — `npm run typecheck && npm test && npm run build` → all green.
- [ ] **Step 2: Full smoke** — `npm run smoke` (sections: images, refine, video-omni, music, tts, batch). Expected: all PASS, total spend ≤ ~$1.50. Fix any flaky section at its source (interactions shapes → `interactions.ts`; model IDs → `constants.ts`).
- [ ] **Step 3: Verify job registry after smoke** — inspect `smoke-output/.state/jobs.json`: the batch job from the batch section should eventually flip to `complete` with saved outputs (the poller finishes it while smoke runs other sections, or check after). `spendSummary` totals should be > 0.
- [ ] **Step 4: Commit any fixes** — `git add -A && git commit -m "fix: smoke-revealed adjustments"` (skip if clean).

---

### Task 16: Docs — README, CHANGELOG, workflows, .env.example

**Files:**
- Modify: `README.md` (full rewrite), `.env.example`
- Create: `CHANGELOG.md`, `docs/workflows.md`

- [ ] **Step 1: Rewrite `README.md`** with these sections (write real prose, keep the v1 voice — direct, hook-first):
  1. **Title + hook**: gemini-media-mcp — images, video, music, and speech from any MCP client, with persistent background jobs (nothing is lost to a timeout or restart), cost guardrails, and brand kits. One paragraph on the v1→v2 story (image-only server grew into a media server).
  2. **Feature list**: 18 tools; models table (copy from `gemini_list_models` output in Task 14 — image/video/audio with prices); timeout-safe images + always-async video; persistent job registry with startup resume + auto-retry; cost system (estimates on every call, confirm_cost gate > $1, max_budget, spend ledger, optional INR display); multi-turn refine sessions; sketch-over editing pattern; brand kits; batch at 50%; poster frames with ffmpeg (optional).
  3. **Install**: clone, `npm install`, `npm run build`; API key from aistudio.google.com/apikey; **paid tier required** (no free tier on media models).
  4. **MCP configuration**: Claude Desktop JSON + `claude mcp add` one-liner (same shape as v1 README lines 27-54, with `gemini-media` as the server name and the new env vars).
  5. **Environment variables table**: `GEMINI_API_KEY` (required) · `MEDIA_OUTPUT_DIR` (default `~/gemini-media`; legacy `IMAGE_OUTPUT_DIR` honored) · `COST_CONFIRM_THRESHOLD_USD` (default 1.00) · `COST_DISPLAY_INR_RATE` (optional, e.g. 90) · `RETRY_MAX_ATTEMPTS` (default 3).
  6. **Tool reference table**: all 18 tools — name | what it does | key args (one row each, mirroring the registered descriptions).
  7. **File layout**: the §4.1 tree from the spec (images/videos/audio/references/.state, sidecars, brands.json), per-call `output_dir` override.
  8. **Cost controls**: worked example — "generate 10 drafts under $0.40" via variants max_budget or batch; spend visibility via gemini_status.
  9. **Troubleshooting**: pending status is normal (jobs continue; gemini_get_job); confirm_cost errors are the guardrail working; invalid_model → preview IDs drift (same caveat block as v1 README line 83); no free tier; extension needs a ≤2-day-old Veo video; SynthID note (all Google-generated media is watermarked).
  10. **License** MIT.
- [ ] **Step 2: Create `CHANGELOG.md`**

```markdown
# Changelog

## 2.0.0 — 2026-07-XX

Repo renamed: gemini-image-mcp → **gemini-media-mcp**.

### Fixed
- Dead model IDs: `gemini-3.1-flash-image-preview` / `gemini-3-pro-image-preview` were shut down by Google on 2026-06-25. Migrated to GA IDs `gemini-3.1-flash-image` / `gemini-3-pro-image`.

### Added
- Video: gemini_generate_video (Omni default; Veo 3.1 for first/last frame, refs, 1080p/4K), gemini_extend_video, gemini_edit_video (conversational).
- Audio: gemini_generate_music (Lyria 3), gemini_generate_speech (TTS).
- Batch: gemini_batch_generate at 50% pricing.
- Multi-turn image refinement sessions: gemini_refine_image.
- Persistent job registry with startup resume, auto-retry, and a spend ledger; gemini_get_job / gemini_list_jobs / gemini_status.
- Cost system: per-call estimates, confirm_cost gate, max_budget caps, optional INR display.
- Brand kits (brands.json), metadata sidecars, resolution + thinking_level controls, nano-banana-2-lite, prompt enhancer, video-to-image, poster frames (ffmpeg optional).

### Breaking
- `gemini_list_images` → `gemini_list_media`.
- Default output dir: `~/gemini-images` → `~/gemini-media` with type subfolders (`IMAGE_OUTPUT_DIR` still honored as the root override).
- Node package renamed to `gemini-media-mcp`.
```

(Fill the release date at push time.)
- [ ] **Step 3: Create `docs/workflows.md`** — six recipes, each with a short intro and a concrete example tool call (JSON args):
  1. **Consistent mascot** — folder setup under `references/dwight/`, `gemini_generate_with_references` call, tip: 3-5 refs, nano-banana-pro for finals.
  2. **Sketch-over editing** — annotate a copy (arrows/circles/text), `gemini_edit_image` with "apply the annotated changes: …", note the annotations are interpreted, not kept.
  3. **Reel B-roll pipeline** — `gemini_generate_video` (omni, 9:16) → `gemini_get_job` → optional `gemini_extend_video` chain for longer sequences → `gemini_generate_music` (lyria-clip) → `gemini_generate_speech` VO → assemble in your editor/ffmpeg.
  4. **Batch template run under budget** — 10 prompts via `gemini_batch_generate` with `max_budget`, why batch beats variants for volume.
  5. **Brand kits** — full `brands.json` example with two brands, before/after call comparison.
  6. **Iterative refinement** — `gemini_refine_image` session transcript (start from image_path, 3 turns), when to prefer it over edit_image.
- [ ] **Step 4: Update `.env.example`**

```bash
# Required — get yours at https://aistudio.google.com/apikey (paid tier needed for media models)
GEMINI_API_KEY=your-api-key-here

# Optional — where media lands (default: ~/gemini-media)
# MEDIA_OUTPUT_DIR=E:/media/gemini

# Optional — cost guardrails
# COST_CONFIRM_THRESHOLD_USD=1.00
# COST_DISPLAY_INR_RATE=90
# RETRY_MAX_ATTEMPTS=3
```

- [ ] **Step 5: Commit**

```bash
git add README.md CHANGELOG.md docs/workflows.md .env.example
git commit -m "docs: v2 README, changelog, workflow recipes, env example"
```

---

### Task 17: Interactive E2E with the user (gate before Cloudflare + push)

No files — this is the live validation session. Prereq: user updates their Claude Code MCP config to `node E:/Repos/gemini-image-mcp/dist/index.js` (server name `gemini-media`), sets `GEMINI_API_KEY` (+ optionally `MEDIA_OUTPUT_DIR`, `COST_DISPLAY_INR_RATE=<current rate>`), restarts the client.

Walk through together, fixing anything that breaks (commit fixes as they land):

- [ ] 1. `gemini_status` (shallow) + `gemini_list_models` — server healthy, prices visible.
- [ ] 2. Draft→final image flow: lite draft, then nano-banana-2 final at 4:5 2K.
- [ ] 3. Sketch-over: user annotates an image, `gemini_edit_image` applies the markup.
- [ ] 4. `gemini_refine_image`: 2-3 turn session ("make it red" → "add soft shadow").
- [ ] 5. Mascot: references folder for Dwight + `gemini_generate_with_references`; set up `brands.json` with at least one real brand and test `brand:` param.
- [ ] 6. Video (omni): 9:16 clip for a reel; `gemini_get_job` shows poster frame (if ffmpeg present).
- [ ] 7. Video (veo-fast, WITH user cost consent ~$0.80): first_frame from a mascot image; then one `gemini_extend_video` hop.
- [ ] 8. `gemini_edit_video`: one conversational edit on the omni clip.
- [ ] 9. `gemini_generate_music` (lyria-clip) + `gemini_generate_speech` — audition outputs.
- [ ] 10. `gemini_batch_generate`: 5 lite prompts with max_budget; confirm all 5 land + ledger updates.
- [ ] 11. Resilience: kill/restart the MCP server mid-Veo-generation — job resumes and completes (check gemini_list_jobs).
- [ ] 12. Budget conversation: "generate N images, stay under ₹X" — confirm Claude plans with prices and the ledger proves the total.

Exit criteria: every scenario passes or has a committed fix. THEN (per spec §9): Cloudflare phase addendum in this same session → repo rename → push.

---

### Task 18: Rename + push (requires explicit user go-ahead)

- [ ] **Step 1:** Squash-review the branch: `git log --oneline main..feat/v2-media` — sensible history, no secrets (`git grep -iE "AIza[A-Za-z0-9_-]{30,}" -- . ':!node_modules'` → no hits; check `.env` is untracked).
- [ ] **Step 2:** Merge to main: `git checkout main && git merge --no-ff feat/v2-media -m "feat: v2 — gemini media MCP (images, video, audio, batch, jobs, cost system)"`.
- [ ] **Step 3:** Rename the GitHub repo (user action or `gh repo rename gemini-media-mcp`), update the local remote URL if gh didn't, set the CHANGELOG release date, commit.
- [ ] **Step 4:** `git push origin main`. GitHub auto-redirects the old repo URL.

---

## Plan self-review notes (kept for the executor)

- **Spec coverage**: §2 model facts → Task 1 constants; §3 architecture → Tasks 0-10 layout; §3.3 async model → Tasks 10/11/12/13 runners; §4 storage/sidecars/output_dir → Task 3 + saveResult; §5 all 18 tools → Tasks 10 (5 image), 11 (3 video), 12 (2 audio), 13 (1 batch), 14 (3 jobs + 4 info); §6.1 registry/ledger/resume → Tasks 6, 11, 13; §6.2 sessions + expiry fallback → Tasks 6, 8; §6.3 brand kits → Tasks 4, 14 (hot reload); §6.4 cost system → Task 2 + every tool; §6.5 health/retry → Tasks 5, 14, runners; §6.6 display → completeResponse + poster frames in get_job; §7 error handling → Task 5 + classified errors throughout; §8 testing → TDD Tasks 1-7, smoke Tasks 10-15, E2E Task 17; §9 build order honored; §10 risks → Task 0 probe, doc-checks in 12/13, interactions.ts as the single shape-fix point.
- **Known judgment calls** (documented, not accidents): refine sessions start via `image_path` on first call instead of every generation returning a session (spec §6.2 intent preserved — no image re-send after turn 1 — while keeping generateContent for plain generation, which is the proven-stable path). Poster frames attach in `gemini_get_job` rather than the initial (async) video response. Reference-folder loading lives on the StorageAdapter so the R2 adapter can implement it.
- **Interactions API is the highest-risk surface** (Omni video, refine, Lyria): every shape assumption is quarantined in `interactions.ts` + one core file per modality, each verified by its own smoke section before anything stacks on it.
