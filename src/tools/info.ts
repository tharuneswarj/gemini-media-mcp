import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Deps } from "../types.js";
import { ASPECT_RATIOS, IMAGE_MODELS, MUSIC_MODELS, PRICING, TTS_MODEL_ID, VIDEO_ASPECT_RATIOS, VIDEO_MODELS } from "../constants.js";
import { loadBrandKits } from "../config.js";
import { formatCost } from "../core/cost.js";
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
      const tiers = Object.entries(PRICING.image[m.id] ?? {}).map(([r, p]) => `${r} ${formatCost(p, deps.config)}`).join(" / ");
      lines.push(`- **${key}** \`${m.id}\` — ${m.description} — ${tiers}`);
    }
    lines.push("\n## Video (per second of output)\n");
    for (const [key, m] of Object.entries(VIDEO_MODELS)) {
      const tiers = Object.entries(PRICING.videoPerSecond[m.id] ?? {}).map(([r, p]) => `${r} ${formatCost(p, deps.config)}/s`).join(" / ");
      lines.push(`- **${key}** \`${m.id}\` — ${m.description} — ${tiers}`);
    }
    lines.push("\n## Audio\n");
    for (const [key, m] of Object.entries(MUSIC_MODELS)) {
      lines.push(`- **${key}** \`${m.id}\` — ${m.description} — ${formatCost(PRICING.music[m.id], deps.config)}/song`);
    }
    const ttsLo = formatCost(0.02, deps.config), ttsHi = formatCost(0.05, deps.config);
    lines.push(`- **tts** \`${TTS_MODEL_ID}\` — voiceover; ~${ttsLo}-${ttsHi} per few hundred words`);
    lines.push(`\nImage aspect ratios: ${ASPECT_RATIOS.join(", ")}. Video: ${VIDEO_ASPECT_RATIOS.join(", ")}.`);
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
      // brands.json can exist but parse to no kits (e.g. a hand-authored file with a JSON syntax
      // error, or one containing only comments/whitespace) — flag that distinctly from "never created".
      const fileExists = deps.storage.fileExistsAtRoot("brands.json");
      return { content: [jsonBlock({
        brands: {},
        setup: `Create ${deps.storage.rootDir}/brands.json — example: {"tiny-leaves": {"reference_folder": "${deps.storage.rootDir}/references/tiny-leaves", "style_prefix": "Soft natural light, earthy greens.", "default_aspect_ratio": "4:5", "default_model": "nano-banana-2", "default_resolution": "2K"}}`,
        ...(fileExists ? { note: "brands.json exists but parsed to no kits — check for JSON syntax errors." } : {}),
      })] };
    }
    return { content: [jsonBlock({ brands: fresh, usage: "Pass brand:'<name>' on generate/edit/reference/video tools. Explicit args always win over kit defaults." })] };
  });
}
