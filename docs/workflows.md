# Workflow recipes

Concrete, copy-pasteable recipes for the six patterns that come up most. Every call below uses real tool names and real argument names from the server's zod schemas — adjust paths and prompts, not the shape.

## 1. Consistent mascot across scenes

Reference-image generation is how you keep a mascot, character, or product on-model across many images. It works best with a small, clean set of reference photos.

**Setup:** create a folder and drop 3–5 clean reference images inside it (different angles/expressions, plain backgrounds help):

```
~/gemini-media/references/dwight/
  dwight-front.png
  dwight-side.png
  dwight-sitting.png
  dwight-closeup.png
```

**Generate:**

```json
{
  "tool": "gemini_generate_with_references",
  "arguments": {
    "prompt": "Dwight the golden retriever mascot sitting at a laptop wearing tiny reading glasses, cozy home office, warm afternoon light through the window",
    "reference_folder": "references/dwight",
    "max_references": 5,
    "model": "nano-banana-pro",
    "aspect_ratio": "4:5",
    "prefix": "dwight-office"
  }
}
```

**Tips:**
- 3–5 references is the sweet spot — more doesn't reliably improve consistency and costs more to send.
- Draft cheaply with `nano-banana-2-lite` to block out poses/scenes, then re-run the winning prompt on `nano-banana-pro` for the final (strongest reference consistency of the three models).
- If you have a `brands.json` entry for the mascot, pass `brand: "dwight-mascot"` instead of `reference_folder` — see recipe 5.
- `gemini_list_references` shows every folder under `references/` with its image count if you forget what's set up.

## 2. Sketch-over editing

Draw on a copy of an image — arrows, circles, text notes — using any tool (Preview, Paint, Excalidraw over a screenshot, a stylus app). `gemini_edit_image` reads the markup as semantic instructions, not as pixels to preserve.

1. Duplicate the source image, annotate the copy (e.g. circle a lamp, draw an arrow to a wall, write "make this blue" near a shirt).
2. Call `gemini_edit_image` with the annotated copy and an instruction that references the markup:

```json
{
  "tool": "gemini_edit_image",
  "arguments": {
    "prompt": "apply the annotated changes: replace the circled lamp with a potted plant; brighten the area the arrow points to",
    "image_paths": ["E:/media/gemini/images/hero_2026-07-10_14-02-01.png"],
    "prefix": "hero-edited"
  }
}
```

**Important:** the arrows/circles/notes are *interpreted*, not carried through to the output — the model reads them as instructions and returns a clean edited image with no markup visible. If a change didn't land, make the annotation and the instruction text redundant (e.g. circle AND describe in words what's circled) rather than relying on the drawing alone.

## 3. Reel B-roll pipeline

A full short-form video pipeline: generate a clip, poll for it, optionally extend it, add music and narration, then assemble outside the server (this MCP server doesn't do timeline editing).

**1. Generate the base clip** (Omni is the cheap/fast default for reels; use `veo-fast` instead if you plan to extend this clip in step 3):

```json
{
  "tool": "gemini_generate_video",
  "arguments": {
    "prompt": "Slow dolly-in on a pour-over coffee steaming on a wooden table, morning light through a window, soft ambient cafe sound",
    "model": "omni",
    "aspect_ratio": "9:16"
  }
}
```

Returns `job_id` immediately (video is always async — 11s to a few minutes for Omni).

**2. Poll for completion:**

```json
{ "tool": "gemini_get_job", "arguments": { "job_id": "<job_id from step 1>" } }
```

Once `state: "complete"`, the mp4 is in `videos/`; if `ffmpeg` is on PATH you also get a poster-frame image inline.

**3. Optional — extend for a longer sequence:** only videos generated with `veo` or `veo-fast` carry the remote reference `gemini_extend_video` needs (Omni clips can't be extended). If you generated the base clip with `veo-fast`:

```json
{
  "tool": "gemini_extend_video",
  "arguments": {
    "video_path": "E:/media/gemini/videos/video_2026-07-12_09-15-00.mp4",
    "prompt": "the camera continues past the cup to reveal a sunlit kitchen window"
  }
}
```

Each call adds ~7s (up to 20 hops). This is a paid Veo call above the default confirm threshold — expect a `confirm_cost: true` prompt.

**4. Background music bed:**

```json
{
  "tool": "gemini_generate_music",
  "arguments": {
    "prompt": "warm lo-fi hip hop, 80 BPM, vinyl crackle, mellow Rhodes chords, soft rain ambience",
    "model": "lyria-clip"
  }
}
```

**5. Narration voiceover:**

```json
{
  "tool": "gemini_generate_speech",
  "arguments": {
    "text": "[warm, conversational] Some mornings just need a slow start.",
    "voice": "Kore"
  }
}
```

**6. Assemble** the clip(s), music, and VO in your editor of choice or with ffmpeg directly — the server hands you finished files in `videos/` and `audio/`, not a timeline.

## 4. Batch template run under budget

For volume (a template applied to many prompts — a mascot pose set, carousel backgrounds, a content-calendar batch), `gemini_batch_generate` beats `gemini_generate_variants`: variants cap out at 2–4 parallel takes with no price discount, while batch takes up to 100 prompts in one job at **50% off** interactive pricing.

```json
{
  "tool": "gemini_batch_generate",
  "arguments": {
    "prompts": [
      "Minimalist product shot: bamboo toothbrush on white background, soft shadow, top angle",
      "Minimalist product shot: bamboo toothbrush on white background, soft shadow, 3/4 angle",
      "Minimalist product shot: bamboo toothbrush on white background, soft shadow, close-up on bristles",
      "... 7 more angle/variant prompts ..."
    ],
    "model": "nano-banana-2-lite",
    "resolution": "1K",
    "max_budget": 0.40,
    "prefix": "toothbrush-batch"
  }
}
```

10 lite images batched cost $0.0168 each (half the $0.0336 interactive price) — $0.168 total, well inside the $0.40 cap. If the prompt list didn't fit the budget, `max_budget` trims it from the end and says so in the response instead of failing outright. Results save as `toothbrush-batch-01`, `toothbrush-batch-02`, … Poll `gemini_get_job` — batch targets ≤24h turnaround but usually lands within minutes.

## 5. Brand kits

`brands.json` lives at the root of your media directory (e.g. `~/gemini-media/brands.json`) and bundles a reference folder, a one-line style prefix, and generation defaults under a name. It's mechanical wiring only — no voice/tone guidance belongs here.

```json
{
  "tiny-leaves": {
    "reference_folder": "references/tiny-leaves",
    "style_prefix": "Soft natural light, earthy greens, minimal composition.",
    "default_aspect_ratio": "4:5",
    "default_model": "nano-banana-2",
    "default_resolution": "2K"
  },
  "dwight-mascot": {
    "reference_folder": "references/dwight",
    "style_prefix": "Warm, cozy, golden-hour lighting, storybook illustration feel.",
    "default_aspect_ratio": "1:1",
    "default_model": "nano-banana-pro",
    "default_resolution": "2K"
  }
}
```

**Before** (every default spelled out by hand):

```json
{
  "tool": "gemini_generate_image",
  "arguments": {
    "prompt": "microgreens on a ceramic plate",
    "aspect_ratio": "4:5",
    "resolution": "2K",
    "model": "nano-banana-2"
  }
}
```

**After** (brand kit fills the gaps):

```json
{
  "tool": "gemini_generate_image",
  "arguments": {
    "prompt": "microgreens on a ceramic plate",
    "brand": "tiny-leaves"
  }
}
```

The second call is equivalent to the first, plus the style prefix gets prepended automatically — the prompt Gemini actually sees becomes *"Soft natural light, earthy greens, minimal composition. microgreens on a ceramic plate"*. Explicit call arguments always win over kit defaults (e.g. passing `resolution: "4K"` overrides the kit's `2K`). `gemini_brand_kits` re-reads `brands.json` on every call, so edits apply without restarting the server.

## 6. Iterative refinement session

`gemini_refine_image` keeps an image "open" across turns via the Interactions API — you send an instruction each turn, not the image. Prefer it over repeated `gemini_edit_image` calls when you're doing several small tweaks in a row; `edit_image` re-sends the full image every time, which costs more and requires you to track the current file path yourself.

**Turn 1 — start from an existing file:**

```json
{
  "tool": "gemini_refine_image",
  "arguments": {
    "instruction": "make the background a deep forest green",
    "image_path": "E:/media/gemini/images/logo_draft_2026-07-11_10-00-00.png"
  }
}
```

Response includes `session_id: "sess_abc123"`.

**Turn 2 — continue the session:**

```json
{
  "tool": "gemini_refine_image",
  "arguments": {
    "instruction": "add a soft drop shadow under the text",
    "session_id": "sess_abc123"
  }
}
```

**Turn 3:**

```json
{
  "tool": "gemini_refine_image",
  "arguments": {
    "instruction": "nudge the logo slightly left and increase contrast",
    "session_id": "sess_abc123"
  }
}
```

Each turn saves a new file and sidecar; the `model` param is ignored on continuation turns (the session keeps using whichever model it started with). If the upstream session has expired, the tool detects it, automatically restarts a fresh session from the last saved output, and tells you it did so (`started_fresh: true` in the response) — you don't lose the thread, you just pay for one extra image re-send.
