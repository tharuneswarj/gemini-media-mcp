# Changelog

## 2.0.0 — 2026-07-12

Repo renamed: gemini-image-mcp → **gemini-media-mcp**.

### Fixed
- Dead model IDs: `gemini-3.1-flash-image-preview` / `gemini-3-pro-image-preview` were shut down by Google on 2026-06-25. Migrated to GA IDs `gemini-3.1-flash-image` / `gemini-3-pro-image`.

### Added
- Video: `gemini_generate_video` (Omni default; Veo 3.1 for first/last frame, refs, 1080p/4K), `gemini_extend_video`, `gemini_edit_video` (conversational).
- Audio: `gemini_generate_music` (Lyria 3), `gemini_generate_speech` (TTS).
- Batch: `gemini_batch_generate` at 50% pricing, up to 100 prompts per job, with per-item partial-failure reporting (failed/filtered items surfaced individually instead of failing the whole batch).
- Multi-turn image refinement sessions: `gemini_refine_image`, with automatic fallback to a fresh session (re-sending the last output) if the upstream interaction expires.
- Persistent job registry (`.state/jobs.json`) with startup resume: Veo and batch jobs re-attach their pollers via the remote operation/job name after a restart; a spend ledger accumulates per-job estimated cost. `gemini_get_job` / `gemini_list_jobs` / `gemini_status`.
- `gemini_status`: service-health dashboard combining a free reachability ping, recent job failure-rate analysis (detects overload streaks), in-flight jobs, and the spend ledger — plus an optional `deep: true` real end-to-end probe generation (~$0.03).
- Cost system: per-call `estimated_cost` on every generating response, `confirm_cost` gate above a configurable threshold (default $1.00), `max_budget` trimming on variants/batch, optional INR display via `COST_DISPLAY_INR_RATE`.
- Info tools: `gemini_list_models` (live pricing across all modalities), `gemini_list_media` (replaces `gemini_list_images`), `gemini_brand_kits` (hot-reloads `brands.json` on every call, no restart needed).
- Brand kits (`brands.json`) — reference folder + style prefix + generation defaults under a `brand` name; mechanical wiring only, explicit call args always win.
- Metadata sidecars next to every generated file (prompt, model, params, cost, job/session id, source files) for full provenance.
- Resolution control (`512px`/`1K`/`2K`/`4K`) and `thinking_level` on image generation; new `nano-banana-2-lite` draft model.
- `enhance_prompt` flag — routes a terse prompt through a cheap flash-lite pass and returns the expansion for transparency.
- Video-to-image: pull a styled still/cover frame from a local video via `video_path` on `gemini_generate_image`.
- Poster-frame extraction for completed videos via `gemini_get_job`, when `ffmpeg` is available on PATH (soft dependency, silently skipped otherwise).
- Reliability hardening: auto-retry with exponential backoff on overload/quota/network errors (`RETRY_MAX_ATTEMPTS`, default 3) shared across every background runner (image, video, music, batch); a session-busy guard on `gemini_edit_video` prevents a second concurrent edit from forking the session; inline media responses cap at ~4MB (image bytes) / ~5.6M base64 chars to avoid blowing client/context limits, falling back to a file-path note above that.

### Breaking
- `gemini_list_images` → `gemini_list_media`.
- Default output dir: `~/gemini-images` → `~/gemini-media`, with type subfolders (`images/`, `videos/`, `audio/`). `IMAGE_OUTPUT_DIR` is still honored as a fallback if the new `MEDIA_OUTPUT_DIR` is unset.
- Node package renamed to `gemini-media-mcp`.
