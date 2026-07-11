# gemini-media-mcp v2 — Design Spec

**Date:** 2026-07-11
**Status:** Approved design, pending implementation
**Repo:** `gemini-image-mcp` → renamed to **`gemini-media-mcp`** at push time

---

## 1. Context & goals

The v1 server (7 image tools, stdio, timeout-safe background saves) is **currently broken**: both hardcoded model IDs (`gemini-3.1-flash-image-preview`, `gemini-3-pro-image-preview`) were shut down by Google on 2026-06-25. Meanwhile Google shipped a new generation of media models (Gemini Omni video, Veo 3.1, Nano Banana 2 Lite, Lyria 3 music, new TTS) and a new API surface (Interactions API).

v2 goals, in priority order:

1. **Repair** — migrate to GA image model IDs; the server must generate again.
2. **Expand** — video (Omni + Veo 3.1), music (Lyria 3), speech (TTS).
3. **Workflow depth** — multi-turn refinement, sketch-over editing, reference/mascot consistency, brand kits, prompt enhancement.
4. **Cost system** — batch (50% off), draft-model routing, per-call estimates, budget caps, spend ledger.
5. **Reliability** — persistent job registry that survives restarts, auto-retry on overload, health/status visibility.
6. **Cloud-readiness** — architecture that ports to Cloudflare Workers + R2 without a rewrite. Local stdio remains the primary mode; the Cloudflare phase happens in the same working session after local validation.

Primary user workflows: on-demand images from Claude Code (UI mockups, logos, icons, photos), Instagram content for multiple brands (Tharun personal, Tiny Leaves, Waves, Koodu), mascot-consistent generations (Dwight + templates), reel B-roll video, background music, and voiceover TTS (no ElevenLabs subscription).

## 2. Verified API facts (as of 2026-07-11)

All claims verified against ai.google.dev docs/changelog by research agents on 2026-07-11.

### 2.1 Image models (all GA, all support Batch API at 50% off)

| Friendly name | Model ID | Price (standard) | Notes |
|---|---|---|---|
| `nano-banana-2` (default) | `gemini-3.1-flash-image` | $0.045 (0.5K) / $0.067 (1K) / $0.101 (2K) / $0.151 (4K) | `thinking_level: minimal\|high`; search grounding; **video-to-image** input |
| `nano-banana-2-lite` | `gemini-3.1-flash-lite-image` | $0.0336 (1K only) | ~4 s generations; the draft/iteration model |
| `nano-banana-pro` | `gemini-3-pro-image` | $0.134 (1K/2K) / $0.24 (4K) | Thinking always on; best text rendering & consistency; 6 object + 5 character refs |

- Up to **14 reference images** per request (Pro: 6 object + 5 character).
- Resolution param values: `512px | 1K | 2K | 4K` (uppercase K required).
- Aspect ratios: `1:1, 3:2, 2:3, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9`.
- **No mask-based inpainting** on the Gemini API (Vertex/GEAP only). "Semantic masking" via text works. **Sketch-over editing works** by passing an annotated image as a normal image input — no dedicated parameter; document as a pattern.
- Multi-turn editing via **Interactions API** `previous_interaction_id`.
- Imagen 4: deprecated, shutdown 2026-08-17. Do not use.
- Legacy `gemini-2.5-flash-image` ($0.039) still live; not exposed as a friendly name.
- **No free tier on any image/video model.** Paid Tier 1 required.

### 2.2 Video models

| Friendly name | Model ID | Price | Capabilities |
|---|---|---|---|
| `omni` (default) | `gemini-omni-flash-preview` | ~$0.10/s (720p) | 3–10 s, 720p/24fps, 16:9 & 9:16, native audio; text→video, image→video, reference→video, **conversational video editing**; near-synchronous via Interactions API; no interpolation/extension; preview status |
| `veo` | `veo-3.1-generate-preview` | $0.40/s (720p/1080p), $0.60/s (4K) | 4/6/8 s; native audio; first frame (`image`) + last frame (`config.lastFrame`) interpolation; ≤3 `referenceImages` (`asset` type); extension +7 s/hop, ≤20 hops, ≤148 s total (720p only, Veo-source video only); 1080p/4K require 8 s |
| `veo-fast` | `veo-3.1-fast-generate-preview` | $0.10/s (720p), $0.12/s (1080p), $0.30/s (4K) | Same features as `veo` |
| `veo-lite` | `veo-3.1-lite-generate-preview` | $0.05/s (720p), $0.08/s (1080p) | No 4K, no extension |

- Veo flow: `ai.models.generateVideos(...)` → long-running operation → poll `ai.operations.getVideosOperation({operation})` every 10 s → `ai.files.download(...)`. Generation 11 s–6 min. Server-side results retained **2 days**.
- Omni flow: `ai.interactions.create(...)`; ≤4 MB clips return inline base64, larger via `delivery: "uri"` + Files API download. Video edit inputs uploaded via Files API (wait for `state === "ACTIVE"`); input ≤10 s; inputs ≤3 s misbehave (documented limitation).
- **Arbitrary in-between keyframes are not supported** by either model. Longer sequences: chain clips (clip N final frame → clip N+1 first frame) or Veo extension.
- Veo `referenceType: "style"` is Vertex-only; only `asset` on Gemini API.
- Veo 3.0/2.0: shut down 2026-06-30. Do not use.

### 2.3 Audio models

| Friendly name | Model ID | Price | Notes |
|---|---|---|---|
| `lyria-clip` | `lyria-3-clip-preview` | $0.04/song | Clips ≤30 s — reel background music |
| `lyria-pro` | `lyria-3-pro-preview` | $0.08/song | Full-length songs |
| `tts` | `gemini-3.1-flash-tts-preview` | $1.00/1M text-in, $20.00/1M audio-out | Streaming supported; multiple voices |

### 2.4 Supporting facts

- **Batch API**: images fully supported (50% off, JS SDK: `ai.batches.create/get`), target ≤24 h, usually much faster. **Veo/video not batchable.**
- **Context caching does not apply to image-generation models** — no lever there.
- **Files API**: 2 GB/file, 20 GB/project, 48 h TTL, free. Inline request limit now 100 MB total.
- **Prompt-enhancer text model**: `gemini-3.1-flash-lite` ($0.25/$1.50 per 1M) — has a free tier.
- SDK: `@google/genai` ≥ 2.11.0 (Interactions API support). **Exact Interactions API SDK method shapes must be verified against the installed SDK as implementation step 1.**
- All generated media carries SynthID watermarks (note in README).

## 3. Architecture

### 3.1 Layout

```
src/
  index.ts                 — stdio entry point (thin: env → config → server → transport)
  server.ts                — MCP server assembly; registers all tools (transport-agnostic)
  config.ts                — env parsing, brand-kit loading; produces a Config object
  constants.ts             — model registry, PRICING table, aspect ratios, limits
  types.ts                 — shared types
  core/
    gemini/
      client.ts            — GoogleGenAI singleton (API key injected)
      images.ts            — generate / edit / refs / refine via Interactions API
      video-omni.ts        — Omni generate + conversational edit (Interactions API)
      video-veo.ts         — Veo generate / extend (generateVideos LRO + polling)
      music.ts             — Lyria 3
      tts.ts               — Gemini TTS
      batch.ts             — Batch API submit/poll
      prompt-enhancer.ts   — flash-lite prompt expansion
    jobs/
      registry.ts          — persistent job store + spend ledger + session store
    cost.ts                — cost estimation, budget checks, currency display
    storage/
      types.ts             — StorageAdapter interface
      local-disk.ts        — disk implementation (v2 ships only this)
  tools/
    images.ts  video.ts  audio.ts  batch.ts  jobs.ts  info.ts
```

### 3.2 Cloud-readiness rules (enforced from day one)

1. `core/` never reads `process.env` — config is injected.
2. `core/gemini/` takes bytes/streams in and returns bytes/streams out; **no `fs` calls** outside `storage/` and `tools/` glue.
3. All persistence (media, sidecars, jobs.json, sessions.json) goes through `StorageAdapter`.
4. Tool results carry both `filePath` and a nullable `url` field (null locally; R2 presigned URL later).
5. Node-specific bits (stdio transport, disk storage, ffmpeg detection) live in adapters/entry only.

The Cloudflare phase later swaps: stdio → Streamable HTTP (`createMcpHandler`), local-disk → R2 adapter, in-process polling → Workflows/DO alarms. Core and tools are untouched.

### 3.3 Async model

- **Images**: race against a 50 s budget (unchanged pattern). Finish in time → inline result; otherwise → job id + background save.
- **Video, music, batch**: **always async** — the tool validates, estimates cost, registers a job, kicks off generation, and returns the job id immediately. A background poller (Veo: 10 s interval; batch: 60 s) downloads results to storage and finalizes the job.
- **TTS, prompt-enhance**: synchronous (fast).

## 4. File storage & handling

### 4.1 Directory layout (local adapter)

```
<MEDIA_OUTPUT_DIR>/                default: ~/gemini-media
  images/                          generated + edited images
  videos/                          mp4 outputs (+ poster frames if ffmpeg present)
  audio/                           music + speech
  references/<name>/               reference image folders (unchanged concept)
  .state/
    jobs.json                      job registry + spend ledger
    sessions.json                  interaction-session map
  brands.json                      brand kits (optional, user-authored)
```

- Env: `MEDIA_OUTPUT_DIR` (new); `IMAGE_OUTPUT_DIR` still honored as a fallback for back-compat.
- **Per-call override**: every generating tool keeps `output_dir` — an absolute path that receives the file directly (no type subfolder). This is how a caller routes an asset straight into a project folder.
- Naming: `<prefix>_<timestamp>[_optN|_vN].<ext>` (unchanged).

### 4.2 Metadata sidecars

Every generated file gets `<same-basename>.json` beside it: `{ prompt, model, params (aspect_ratio, resolution, references used, frames used), estimated_cost, created, job_id, session_id?, source_files? }`. `gemini_list_media` reads sidecars to show prompt snippets. This makes "regenerate that one but in 4:5" always possible and gives full provenance for published content.

### 4.3 Size & transfer rules

- Reference images/frames sent inline base64 (≤100 MB total request — never an issue for images).
- Video inputs to Omni edit go through the Files API (upload → poll `ACTIVE` → reference by URI).
- Veo outputs downloaded via `ai.files.download` streamed to disk. Google retains them 2 days server-side — the registry records the remote name so an interrupted download can be retried.
- No auto-cleanup of local files. (Cloud phase: R2 lifecycle rules instead.)

## 5. Tool catalog (18 tools)

All names keep the `gemini_` prefix. Existing v1 names are stable except `gemini_list_images` → **`gemini_list_media`** (breaking; repo is 5 days old, acceptable; noted in CHANGELOG).

### Images

| Tool | Purpose | Key params (new in bold) |
|---|---|---|
| `gemini_generate_image` | Text→image; also video→image | prompt, model, aspect_ratio, **resolution**, **thinking_level**, **enhance_prompt**, **brand**, **video_path** (video-to-image), prefix, output_dir, **confirm_cost** |
| `gemini_generate_variants` | 2–4 parallel takes, all background | + count, **max_budget** |
| `gemini_edit_image` | Instruction edit; sketch-over pattern documented in description | prompt, **image_paths[]** (≤14; `image_path` still accepted as a back-compat alias), model, aspect_ratio, **resolution**, **brand**, prefix, output_dir |
| `gemini_generate_with_references` | Character/mascot/style consistency | prompt, reference_folder \| reference_paths, max_references (≤14), model, aspect_ratio, **resolution**, **brand**, prefix, output_dir |
| `gemini_refine_image` | **New.** Multi-turn refinement of a prior generation without resending images | session_id, instruction, prefix, output_dir |

### Video

| Tool | Purpose | Key params |
|---|---|---|
| `gemini_generate_video` | **New.** Text→video / image→video. Returns job id immediately | prompt, model (omni default \| veo \| veo-fast \| veo-lite), first_frame, last_frame (Veo), reference_paths (≤3, Veo), aspect_ratio (16:9\|9:16), resolution (720p\|1080p\|4k, Veo), duration (4\|6\|8, Veo), negative_prompt (Veo), brand, prefix, output_dir, confirm_cost |
| `gemini_extend_video` | **New.** Veo extension, +7 s per hop | video_path (must be Veo-generated — provenance checked via sidecar), prompt, prefix, confirm_cost |
| `gemini_edit_video` | **New.** Omni conversational video editing | video_path \| session_id, instruction, prefix, confirm_cost |

### Audio

| Tool | Purpose | Key params |
|---|---|---|
| `gemini_generate_music` | **New.** Lyria 3 | prompt, model (lyria-clip default \| lyria-pro), prefix, output_dir |
| `gemini_generate_speech` | **New.** TTS voiceover | text, voice, model, prefix, output_dir |

### Batch

| Tool | Purpose | Key params |
|---|---|---|
| `gemini_batch_generate` | **New.** N image prompts at 50% price; lands in job registry | prompts[] (each with optional per-item aspect_ratio/prefix), model, resolution, **max_budget**, brand |

### Jobs & info

| Tool | Purpose | Key params |
|---|---|---|
| `gemini_get_job` | **New.** One job's status/result | job_id |
| `gemini_list_jobs` | **New.** Recent + pending jobs | status_filter, limit |
| `gemini_status` | **New.** Service health + spend dashboard: API reachability (free models.list ping), recent failure rates per model family (from registry), pending jobs, today/total spend | deep (runs one $0.03 Lite generation to truly verify) |
| `gemini_list_media` | Replaces list_images; images+video+audio, shows sidecar prompt snippets | output_dir, type_filter, limit |
| `gemini_list_models` | All modalities with live pricing table | — |
| `gemini_list_references` | Unchanged | references_dir |
| `gemini_brand_kits` | **New.** List/inspect brand kits | — |

## 6. Mechanics

### 6.1 Job registry (replaces in-memory pendingJobs)

`.state/jobs.json` via StorageAdapter. Record: `{ id, kind (image-bg | video-veo | video-omni | music | batch), state (pending | running | retrying | complete | failed), model, prompt, remote_ref (Veo operation name / batch job name / file name), attempts, estimated_cost, created, updated, outputs[], error? }`.

- **Startup resume**: on boot, reload registry; re-attach pollers to any incomplete Veo/batch jobs (operation names remain valid; Veo files live 2 days). A server restart no longer loses work.
- **Spend ledger**: registry accumulates `estimated_cost` per job with timestamps; `gemini_status` reports today's and all-time totals.
- Registry writes are atomic (write temp + rename) to survive crashes.

### 6.2 Sessions (multi-turn refinement)

`.state/sessions.json`: `session_id → { model, last_interaction_id, media_kind, last_output_path, created }`. Image/video generations made via the Interactions API return a `session_id`; `gemini_refine_image` / `gemini_edit_video` chain `previous_interaction_id` so images/videos are not re-sent. Upstream interaction retention is unknown (flagged); on an expired-interaction error the tool falls back to a fresh edit re-sending the last output file, and says so in the response.

### 6.3 Brand kits (mechanical config only)

`brands.json`:

```json
{
  "tiny-leaves": {
    "reference_folder": "references/tiny-leaves",
    "style_prefix": "Soft natural light, earthy greens, minimal composition.",
    "default_aspect_ratio": "4:5",
    "default_model": "nano-banana-2",
    "default_resolution": "2K"
  }
}
```

`brand` param merges these defaults; explicit args always win. **Scope boundary (deliberate):** kits hold mechanical wiring only — folder paths and defaults, at most a one-line style prefix. Brand voice/ideology stays in the user's LLM-side brand skills; the kit exists so any MCP client gets the right references attached without re-specifying, even without those skills loaded.

### 6.4 Cost system

- `constants.ts` PRICING table (per model × resolution / per second / per song).
- Every generating response includes `estimated_cost` (USD; plus INR if `COST_DISPLAY_INR_RATE` env is set).
- Calls with estimate > `COST_CONFIRM_THRESHOLD_USD` (default 1.00 — e.g. Veo 4K 8 s = $4.80) return an error stating the estimate unless `confirm_cost: true` is passed.
- `max_budget` on variants/batch: server computes count × unit price and refuses or trims (stated in response) to stay under.
- Spend ledger + `gemini_status` dashboard close the loop ("generate 10 images, stay under ₹20" → Claude plans with the pricing table, the server enforces per-call, the ledger proves the total).
- `enhance_prompt: true` routes through `gemini-3.1-flash-lite` (negligible cost) and returns the expanded prompt in the response for transparency.

### 6.5 Reliability & health

- **Auto-retry**: 429/503/UNAVAILABLE failures retry with exponential backoff (default 3 attempts, `RETRY_MAX_ATTEMPTS` env) — inside background jobs, so an overloaded Gemini call becomes a delayed success on disk rather than a failure. Interactive image calls that exhaust the 50 s budget convert to background jobs which then retry.
- **`gemini_status`** synthesizes: free reachability ping, failure rate of last 20 registry jobs per model family ("3 of last 5 image jobs failed with 503 — likely overloaded"), pending jobs, spend. `deep: true` adds one minimal paid Lite generation as a true end-to-end check.
- **Push notification ("ping me when back") is not possible over stdio MCP** — documented; auto-retry + status polling is the designed equivalent.
- Error classification everywhere: safety block vs quota vs overload vs invalid model vs expired session — each with an actionable message.

### 6.6 Display

- Images: returned as MCP image content blocks (inline render in Claude Code/Desktop) + file path. Unchanged.
- Video: file path + sidecar; **poster frame** extracted and returned as an image block if `ffmpeg` is found on PATH (soft dependency, silently skipped otherwise).
- Audio: file path only. These are the protocol's limits.

## 7. Error handling

- All core functions return a typed result (`success | classified error`), never throw to the tool layer.
- Tool layer maps classifications to messages with next steps (e.g. quota → "check aistudio.google.com/rate-limit", safety → "rephrase; avoid X").
- Background jobs record errors in the registry (visible via `gemini_get_job`/`list_jobs`) instead of vanishing into stderr.
- Veo download failures retried from `remote_ref` within the 2-day retention window.

## 8. Testing & verification

1. **Unit (vitest)**: cost estimation + budget enforcement, brand-kit merging, registry persistence/resume/atomic writes, session fallback, filename/sidecar generation, model resolution. No API calls.
2. **Smoke (`scripts/smoke.ts`, gated by `SMOKE=1`)**: minimal real calls — one Lite 512px image, one edit, one 3 s Omni clip, one Lyria clip, one status deep-check (~$0.50 total budget).
3. **Interactive E2E**: exercised from Claude Code with the user — real workflow tests (mascot references, sketch-over, video, budget runs) before any push.
4. Push to GitHub only after all three pass.

## 9. Build order

| Step | Contents |
|---|---|
| 0 | Restructure skeleton (core/adapters/tools), config, constants+pricing, SDK bump; **verify Interactions API shapes against installed SDK first** |
| 1 | Image repair + modernization: GA IDs, Lite model, resolution/thinking params, Interactions migration, refine sessions, enhance_prompt, brand kits, sidecars |
| 2 | Job registry (+ resume, ledger, retry) + video: Omni gen/edit, Veo gen/extend, poster frames |
| 3 | Music + TTS |
| 4 | Batch tools |
| 5 | `gemini_status`, docs (README rewrite, CHANGELOG, `docs/workflows.md` recipes: mascot consistency, sketch-over, reel B-roll chaining, batch template runs, budget runs), smoke |
| 6 | Interactive E2E with user; fixes |
| 7 | **Same-session follow-on:** Cloudflare phase (R2 adapter, Streamable HTTP, Workflows, auth) — separate spec addendum when reached |
| 8 | Rename repo to `gemini-media-mcp`, commit, push |

## 10. Risks & flagged unknowns

1. **Interactions API SDK shapes** — new surface; method names verified in step 0 before anything builds on them.
2. **Preview model churn** — Omni, Veo 3.1, Lyria, TTS are previews; IDs centralized in `constants.ts`, README carries the same caveat as v1.
3. **Interaction retention TTL** undocumented — session fallback designed (§6.2).
4. **Omni regional limits** — editing *uploaded* videos unavailable in EEA/UK/CH; user is in India, unaffected, but documented.
5. **Veo 3.1 audio pricing** — single per-second price appears audio-inclusive; re-check pricing page during step 2 before hardcoding.
6. **Costs are estimates** — thinking tokens (Pro) add a variable overhead; ledger is labeled "estimated".

## 11. Out of scope (deliberate)

- Mask-based inpainting, style-reference video, dedicated upscaling — Vertex/GEAP-only; revisit if they reach the Gemini API.
- Background removal / transparency — other tools in the user's stack cover it.
- Arbitrary in-between video keyframes — not supported by any model; chaining pattern documented instead.
- Cloudflare implementation details — designed-for (§3.2) but specified in a follow-up addendum when that phase starts.
