#!/usr/bin/env node
/**
 * Gemini Image MCP Server
 *
 * A Model Context Protocol server for generating and editing images
 * using Google's Gemini image models (Nano Banana 2, Nano Banana Pro).
 *
 * Works with any MCP client — Claude Desktop, Claude Code, and others.
 *
 * NOTE: Image generation can take 60-90+ seconds. To avoid MCP timeout issues,
 * the generate tools use a fire-and-save pattern — they kick off generation,
 * wait up to 50 seconds, and if not done, return a "pending" status. The image
 * still saves to disk when complete. Use gemini_list_images to check.
 */

import * as path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { ASPECT_RATIOS, IMAGE_MODELS, DEFAULT_MODEL, DEFAULT_OUTPUT_DIR, DEFAULT_REFERENCES_DIR } from "./constants.js";
import { initGeminiClient, generateImage, editImage, generateWithReferences, resolveModelId } from "./services/gemini-client.js";
import { saveImages, readImageAsBase64, listGeneratedImages, loadReferenceImages, listReferenceFolders } from "./services/image-storage.js";
import type { GenerationResult } from "./types.js";

// ─── Timeout-safe wrapper ────────────────────────────────────────────────────

const SAFE_TIMEOUT_MS = 50_000; // Return within 50s to stay under the 60s MCP timeout

/**
 * Race a generation promise against a timeout.
 * If the generation finishes in time, return the full result.
 * If not, let it continue in the background (it will still save to disk)
 * and return a "pending" status immediately.
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = SAFE_TIMEOUT_MS
): Promise<{ completed: true; result: T } | { completed: false }> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<{ completed: false }>((resolve) => {
    timer = setTimeout(() => resolve({ completed: false }), timeoutMs);
  });

  const result = await Promise.race([
    promise.then((r) => {
      clearTimeout(timer!);
      return { completed: true as const, result: r };
    }),
    timeout,
  ]);

  return result;
}

// ─── Background generation tracking ─────────────────────────────────────────

interface PendingJob {
  prompt: string;
  model: string;
  prefix: string;
  outputDir?: string;
  startTime: number;
}

const pendingJobs: PendingJob[] = [];

function trackBackgroundGeneration(
  promise: Promise<GenerationResult>,
  options: { prefix: string; outputDir?: string; prompt: string; model: string }
): void {
  const job: PendingJob = {
    prompt: options.prompt,
    model: options.model,
    prefix: options.prefix,
    outputDir: options.outputDir,
    startTime: Date.now(),
  };
  pendingJobs.push(job);

  promise
    .then((result) => {
      if (result.success) {
        saveImages(result, { prefix: options.prefix, outputDir: options.outputDir });
        console.error(`[Background] Image saved: ${options.prefix} (${result.images.length} images)`);
      } else {
        console.error(`[Background] Generation failed: ${result.error}`);
      }
    })
    .catch((err) => {
      console.error(`[Background] Unexpected error: ${err}`);
    })
    .finally(() => {
      const idx = pendingJobs.indexOf(job);
      if (idx >= 0) pendingJobs.splice(idx, 1);
    });
}

// ─── Server Setup ────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "gemini-image-mcp",
  version: "1.0.0",
});

// ─── Tool: gemini_generate_image ─────────────────────────────────────────────

const GenerateImageSchema = z.object({
  prompt: z.string()
    .min(1, "Prompt cannot be empty")
    .max(5000, "Prompt too long — 5000 characters max")
    .describe("The image generation prompt. Be descriptive — describe the scene, style, lighting, camera angle, and mood."),
  model: z.string()
    .optional()
    .describe("Model to use. Friendly names: 'nano-banana-2' (default, fast/good) or 'nano-banana-pro' (highest quality). Or pass the raw model ID."),
  aspect_ratio: z.string()
    .optional()
    .describe("Aspect ratio — e.g. '1:1' (square), '4:5' (Instagram portrait), '9:16' (story/reel), '16:9' (landscape), '3:4', '4:3'."),
  prefix: z.string()
    .optional()
    .default("gemini")
    .describe("Filename prefix for saved images. Use a project or content ID — e.g. 'product-hero-001' or 'blog-cover'."),
  output_dir: z.string()
    .optional()
    .describe("Override the default image save directory. Leave empty to use the configured default."),
}).strict();

server.registerTool(
  "gemini_generate_image",
  {
    title: "Generate Image with Gemini",
    description: `Generate an image from a text prompt using Google Gemini's image models.

Saves the generated image to disk and returns its file path plus base64 data (for embedding in Paper or other tools).

Default model is Nano Banana 2 (gemini-3.1-flash-image-preview) — good balance of quality and speed. Use 'nano-banana-pro' for hero images that need maximum fidelity or precise text rendering.

If generation takes longer than 50 seconds, returns a "pending" status — the image will still save to disk in the background. Use gemini_list_images to check when it's ready.

Prompting tips:
- Describe the scene narratively, not as a keyword list
- Specify camera angle, lens type, and lighting for photorealistic results
- For product photography: mention materials, textures, environment, mood
- For text in images: state the exact text clearly in the prompt

Args:
  - prompt (string, required): Descriptive image generation prompt
  - model (string, optional): Model name or ID (default: nano-banana-2)
  - aspect_ratio (string, optional): e.g. '1:1', '4:5', '9:16', '16:9'
  - prefix (string, optional): Filename prefix (default: 'gemini')
  - output_dir (string, optional): Override save directory

Returns: JSON with file path, filename, model used, and base64 image data. Or a "pending" status if still generating.`,
    inputSchema: GenerateImageSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (params) => {
    try {
      const modelId = resolveModelId(params.model);
      const genPromise = generateImage(params.prompt, {
        model: params.model,
        aspectRatio: params.aspect_ratio,
      });

      const outcome = await withTimeout(genPromise);

      if (!outcome.completed) {
        // Still generating — track it in the background so it saves when done
        trackBackgroundGeneration(
          genPromise,
          { prefix: params.prefix || "gemini", outputDir: params.output_dir, prompt: params.prompt, model: modelId }
        );

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              status: "pending",
              message: "Image generation is taking longer than expected. It will save to disk automatically when complete.",
              model: modelId,
              prompt: params.prompt,
              prefix: params.prefix || "gemini",
              tip: "Use gemini_list_images to check when the image appears in the output folder.",
            }, null, 2),
          }],
        };
      }

      const result = outcome.result;

      if (!result.success) {
        return {
          content: [{ type: "text", text: `Error: ${result.error}` }],
          isError: true,
        };
      }

      // Save images to disk
      const saved = saveImages(result, {
        prefix: params.prefix || "gemini",
        outputDir: params.output_dir,
      });

      // Build response with both text summary and image data
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];

      const summary = {
        status: "complete",
        model: saved.model,
        imagesGenerated: saved.images.length,
        files: saved.images.map((img) => ({
          filename: img.filename,
          filePath: img.filePath,
          mimeType: img.mimeType,
        })),
        textResponse: saved.textResponse || undefined,
      };

      content.push({ type: "text", text: JSON.stringify(summary, null, 2) });

      // Include image data so the caller can view or embed it
      for (const img of saved.images) {
        content.push({
          type: "image",
          data: img.base64Data,
          mimeType: img.mimeType,
        });
      }

      return { content };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Unexpected error: ${message}` }],
        isError: true,
      };
    }
  }
);

// ─── Tool: gemini_generate_variants ──────────────────────────────────────────

const GenerateVariantsSchema = z.object({
  prompt: z.string()
    .min(1)
    .max(5000)
    .describe("The image generation prompt."),
  count: z.number()
    .int()
    .min(2)
    .max(4)
    .default(3)
    .describe("Number of variants to generate (2-4). Each is a separate API call with the same prompt."),
  model: z.string()
    .optional()
    .describe("Model to use. Default: 'nano-banana-2'."),
  aspect_ratio: z.string()
    .optional()
    .describe("Aspect ratio for all variants."),
  prefix: z.string()
    .optional()
    .default("variant")
    .describe("Filename prefix. Variants are numbered automatically — e.g. 'product-hero-001_opt1', 'product-hero-001_opt2'."),
  output_dir: z.string()
    .optional()
    .describe("Override the default save directory."),
}).strict();

server.registerTool(
  "gemini_generate_variants",
  {
    title: "Generate Multiple Image Variants",
    description: `Generate multiple image variants from the same prompt — useful for creating 2-3 options to choose from.

Each variant is a separate generation call. All images are saved to disk.

Because generating multiple images can take 2-4 minutes total, this tool kicks off ALL generations in the background and returns immediately. The images save to disk as they complete. Use gemini_list_images to check progress.

Args:
  - prompt (string, required): Image generation prompt
  - count (number, optional): How many variants, 2-4 (default: 3)
  - model (string, optional): Model name (default: nano-banana-2)
  - aspect_ratio (string, optional): Aspect ratio for all variants
  - prefix (string, optional): Filename prefix (default: 'variant')
  - output_dir (string, optional): Override save directory

Returns: Confirmation that generation has started. Use gemini_list_images to see results.`,
    inputSchema: GenerateVariantsSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (params) => {
    try {
      const count = params.count;
      const modelId = resolveModelId(params.model);

      // Fire off all generations in background — don't wait for any of them
      for (let i = 0; i < count; i++) {
        const genPromise = generateImage(params.prompt, {
          model: params.model,
          aspectRatio: params.aspect_ratio,
        });

        trackBackgroundGeneration(genPromise, {
          prefix: `${params.prefix || "variant"}_opt${i + 1}`,
          outputDir: params.output_dir,
          prompt: params.prompt,
          model: modelId,
        });
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            status: "generating",
            message: `${count} image variants are being generated in the background. They will save to disk as they complete.`,
            model: modelId,
            prompt: params.prompt,
            variants: count,
            prefixes: Array.from({ length: count }, (_, i) => `${params.prefix || "variant"}_opt${i + 1}`),
            tip: "Use gemini_list_images in 60-90 seconds to see the results.",
          }, null, 2),
        }],
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Unexpected error: ${message}` }],
        isError: true,
      };
    }
  }
);

// ─── Tool: gemini_edit_image ─────────────────────────────────────────────────

const EditImageSchema = z.object({
  prompt: z.string()
    .min(1)
    .max(5000)
    .describe("Edit instruction — describe what to change, e.g. 'change the background to a dark wooden desk' or 'make the lighting warmer'."),
  image_path: z.string()
    .min(1)
    .describe("Full file path to the source image to edit."),
  model: z.string()
    .optional()
    .describe("Model to use. Default: 'nano-banana-2'. Nano Banana Pro recommended for precise edits."),
  aspect_ratio: z.string()
    .optional()
    .describe("Output aspect ratio (optional — defaults to matching the input)."),
  prefix: z.string()
    .optional()
    .default("edited")
    .describe("Filename prefix for the edited image."),
  output_dir: z.string()
    .optional()
    .describe("Override save directory."),
}).strict();

server.registerTool(
  "gemini_edit_image",
  {
    title: "Edit Image with Gemini",
    description: `Edit an existing image using a text instruction. Provide a source image path and describe the desired change.

Supports: background changes, colour adjustments, object addition/removal, lighting changes, style transfer.

If editing takes longer than 50 seconds, returns a "pending" status — the edited image will still save to disk.

Args:
  - prompt (string, required): What to change in the image
  - image_path (string, required): Path to the source image file
  - model (string, optional): Model to use (default: nano-banana-2)
  - aspect_ratio (string, optional): Output aspect ratio
  - prefix (string, optional): Filename prefix (default: 'edited')
  - output_dir (string, optional): Override save directory

Returns: JSON with file path and base64 of the edited image, or "pending" status.`,
    inputSchema: EditImageSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (params) => {
    try {
      // Read the source image
      const sourceImage = readImageAsBase64(params.image_path);
      if (!sourceImage) {
        return {
          content: [{ type: "text", text: `Error: Could not read image at '${params.image_path}'. Check that the file exists.` }],
          isError: true,
        };
      }

      const modelId = resolveModelId(params.model);
      const editPromise = editImage(
        params.prompt,
        sourceImage.base64Data,
        sourceImage.mimeType,
        {
          model: params.model,
          aspectRatio: params.aspect_ratio,
        }
      );

      const outcome = await withTimeout(editPromise);

      if (!outcome.completed) {
        trackBackgroundGeneration(
          editPromise,
          { prefix: params.prefix || "edited", outputDir: params.output_dir, prompt: params.prompt, model: modelId }
        );

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              status: "pending",
              message: "Image editing is taking longer than expected. The result will save to disk when complete.",
              model: modelId,
              editPrompt: params.prompt,
              sourceImage: params.image_path,
              tip: "Use gemini_list_images to check when the edited image appears.",
            }, null, 2),
          }],
        };
      }

      const result = outcome.result;

      if (!result.success) {
        return {
          content: [{ type: "text", text: `Error: ${result.error}` }],
          isError: true,
        };
      }

      const saved = saveImages(result, {
        prefix: params.prefix || "edited",
        outputDir: params.output_dir,
      });

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];

      content.push({
        type: "text",
        text: JSON.stringify({
          status: "complete",
          model: saved.model,
          sourceImage: params.image_path,
          editPrompt: params.prompt,
          files: saved.images.map((img) => ({
            filename: img.filename,
            filePath: img.filePath,
          })),
        }, null, 2),
      });

      for (const img of saved.images) {
        content.push({
          type: "image",
          data: img.base64Data,
          mimeType: img.mimeType,
        });
      }

      return { content };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Unexpected error: ${message}` }],
        isError: true,
      };
    }
  }
);

// ─── Tool: gemini_generate_with_references ───────────────────────────────────

const GenerateWithRefsSchema = z.object({
  prompt: z.string()
    .min(1)
    .max(5000)
    .describe("Image generation prompt. Describe what you want, referencing the character/object from the reference images. E.g. 'Generate this character sitting at a desk looking thoughtful, same art style and proportions'."),
  reference_folder: z.string()
    .optional()
    .describe("Path to a folder containing reference images. All images in the folder will be loaded as context (up to max_references). E.g. './references/brand-mascot'"),
  reference_paths: z.array(z.string())
    .optional()
    .describe("Array of specific image file paths to use as references. Use this instead of reference_folder when you want to pick specific images. Max 14 images."),
  max_references: z.number()
    .int()
    .min(1)
    .max(14)
    .optional()
    .default(5)
    .describe("Maximum number of reference images to include (default: 5, max: 14). More references = stronger consistency but slower generation."),
  model: z.string()
    .optional()
    .describe("Model to use. 'nano-banana-pro' recommended for best character consistency. Default: 'nano-banana-2'."),
  aspect_ratio: z.string()
    .optional()
    .describe("Aspect ratio for the output image."),
  prefix: z.string()
    .optional()
    .default("ref-gen")
    .describe("Filename prefix for saved images."),
  output_dir: z.string()
    .optional()
    .describe("Override save directory."),
}).strict();

server.registerTool(
  "gemini_generate_with_references",
  {
    title: "Generate Image with Reference Images",
    description: `Generate an image using reference images for character/mascot/style consistency.

This is the key tool for maintaining consistent characters across different poses and scenes. Pass in a folder of reference images (e.g. existing mascot illustrations) and describe the new scene — Gemini will maintain the character's likeness, proportions, and style.

Supports up to 14 reference images per call (Gemini API limit). More references = stronger consistency.

Two ways to provide references:
1. reference_folder — point to a folder and all images are loaded automatically
2. reference_paths — pass specific file paths for finer control

Best practices for reference images:
- Include 3-5 images showing the character from different angles
- Include images with different expressions/poses
- Keep reference images clean with the character clearly visible
- Use 'nano-banana-pro' model for best character consistency

Args:
  - prompt (string, required): What to generate, referencing the character from the images
  - reference_folder (string, optional): Path to folder of reference images
  - reference_paths (string[], optional): Specific image paths to use as references
  - max_references (number, optional): Max reference images to load (default: 5, max: 14)
  - model (string, optional): Model to use (default: nano-banana-2, recommend nano-banana-pro)
  - aspect_ratio (string, optional): Output aspect ratio
  - prefix (string, optional): Filename prefix (default: 'ref-gen')
  - output_dir (string, optional): Override save directory

Returns: Generated image with file path and base64 data, or "pending" status if still generating.`,
    inputSchema: GenerateWithRefsSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  async (params) => {
    try {
      // Load reference images from folder or specific paths
      let references: Array<{ base64Data: string; mimeType: string; filename?: string }> = [];
      const maxRefs = params.max_references || 5;

      if (params.reference_folder) {
        const loaded = loadReferenceImages(params.reference_folder, maxRefs);
        if (loaded.length === 0) {
          return {
            content: [{
              type: "text",
              text: `Error: No images found in reference folder '${params.reference_folder}'. Make sure it contains .png, .jpg, or .webp files.`,
            }],
            isError: true,
          };
        }
        references = loaded;
      } else if (params.reference_paths && params.reference_paths.length > 0) {
        for (const refPath of params.reference_paths.slice(0, maxRefs)) {
          const img = readImageAsBase64(refPath);
          if (img) {
            references.push({ ...img, filename: refPath });
          } else {
            console.error(`[Warning] Could not read reference image: ${refPath}`);
          }
        }
        if (references.length === 0) {
          return {
            content: [{
              type: "text",
              text: "Error: None of the provided reference image paths could be read. Check that the files exist.",
            }],
            isError: true,
          };
        }
      } else {
        return {
          content: [{
            type: "text",
            text: "Error: Provide either 'reference_folder' or 'reference_paths'. At least one reference image is required for character consistency.",
          }],
          isError: true,
        };
      }

      const modelId = resolveModelId(params.model);
      const genPromise = generateWithReferences(
        params.prompt,
        references.map((r) => ({ base64Data: r.base64Data, mimeType: r.mimeType })),
        {
          model: params.model,
          aspectRatio: params.aspect_ratio,
        }
      );

      const outcome = await withTimeout(genPromise);

      if (!outcome.completed) {
        trackBackgroundGeneration(
          genPromise,
          { prefix: params.prefix || "ref-gen", outputDir: params.output_dir, prompt: params.prompt, model: modelId }
        );

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              status: "pending",
              message: "Image generation with references is in progress. It will save to disk when complete.",
              model: modelId,
              referenceImagesUsed: references.length,
              prompt: params.prompt,
              tip: "Use gemini_list_images to check when the image appears.",
            }, null, 2),
          }],
        };
      }

      const result = outcome.result;

      if (!result.success) {
        return {
          content: [{ type: "text", text: `Error: ${result.error}` }],
          isError: true,
        };
      }

      const saved = saveImages(result, {
        prefix: params.prefix || "ref-gen",
        outputDir: params.output_dir,
      });

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];

      content.push({
        type: "text",
        text: JSON.stringify({
          status: "complete",
          model: saved.model,
          referenceImagesUsed: references.length,
          imagesGenerated: saved.images.length,
          files: saved.images.map((img) => ({
            filename: img.filename,
            filePath: img.filePath,
          })),
          textResponse: saved.textResponse || undefined,
        }, null, 2),
      });

      for (const img of saved.images) {
        content.push({
          type: "image",
          data: img.base64Data,
          mimeType: img.mimeType,
        });
      }

      return { content };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: "text", text: `Unexpected error: ${message}` }],
        isError: true,
      };
    }
  }
);

// ─── Tool: gemini_list_references ────────────────────────────────────────────

const ListReferencesSchema = z.object({
  references_dir: z.string()
    .optional()
    .describe("Base directory containing reference subfolders. Defaults to 'references' inside the output directory."),
}).strict();

server.registerTool(
  "gemini_list_references",
  {
    title: "List Reference Image Folders",
    description: `List all reference image folders and how many images each contains.

Reference folders are used with gemini_generate_with_references for character/mascot consistency.

Expected folder structure:
  <output_dir>/references/brand-mascot/    (mascot/character images)
  <output_dir>/references/product-shots/   (product photos for context)

Args:
  - references_dir (string, optional): Base directory to scan. Defaults to 'references' inside the configured output dir.

Returns: List of folders with image counts.`,
    inputSchema: ListReferencesSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async (params) => {
    const baseDir = params.references_dir
      || (process.env.IMAGE_OUTPUT_DIR
        ? path.join(process.env.IMAGE_OUTPUT_DIR, "references")
        : DEFAULT_REFERENCES_DIR);

    const folders = listReferenceFolders(baseDir);

    if (folders.length === 0) {
      return {
        content: [{
          type: "text",
          text: `No reference folders found in '${baseDir}'.\n\nTo set up references, create subfolders with images:\n  ${path.join(baseDir, "brand-mascot")}\n  ${path.join(baseDir, "product-shots")}\n\nThen add your existing mascot/character images to each folder.`,
        }],
      };
    }

    const lines = ["# Reference Image Folders\n"];
    lines.push(`Base directory: \`${baseDir}\`\n`);

    for (const folder of folders) {
      lines.push(`- **${folder.name}** — ${folder.imageCount} images`);
      lines.push(`  Path: \`${folder.path}\``);
    }

    lines.push("\n## Usage");
    lines.push("Use these folders with `gemini_generate_with_references`:");
    lines.push("```");
    lines.push(`reference_folder: "${folders[0].path}"`);
    lines.push("```");

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }
);

// ─── Tool: gemini_list_models ────────────────────────────────────────────────

server.registerTool(
  "gemini_list_models",
  {
    title: "List Available Image Models",
    description: `List all available Gemini image generation models with their IDs, descriptions, and costs.

Takes no parameters. Returns a markdown table of available models.`,
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async () => {
    const lines = ["# Available Image Generation Models\n"];
    lines.push(`**Default model:** ${DEFAULT_MODEL}\n`);
    lines.push("| Friendly Name | Model ID | Description | Cost/Image |");
    lines.push("|---|---|---|---|");

    for (const [key, model] of Object.entries(IMAGE_MODELS)) {
      const isDefault = model.id === DEFAULT_MODEL ? " (default)" : "";
      lines.push(`| ${key}${isDefault} | \`${model.id}\` | ${model.description} | ${model.costPerImage} |`);
    }

    lines.push("\n## Supported Aspect Ratios\n");
    lines.push(ASPECT_RATIOS.join(", "));

    // Show pending jobs
    if (pendingJobs.length > 0) {
      lines.push("\n## Currently Generating\n");
      for (const job of pendingJobs) {
        const elapsed = Math.round((Date.now() - job.startTime) / 1000);
        lines.push(`- **${job.prefix}** — ${job.model} — ${elapsed}s elapsed`);
      }
    }

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }
);

// ─── Tool: gemini_list_images ────────────────────────────────────────────────

const ListImagesSchema = z.object({
  output_dir: z.string()
    .optional()
    .describe("Directory to list images from. Defaults to the configured output directory."),
  limit: z.number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(20)
    .describe("Maximum number of images to list (default: 20)."),
}).strict();

server.registerTool(
  "gemini_list_images",
  {
    title: "List Generated Images",
    description: `List recently generated images in the output directory, sorted newest first.

Also shows any currently pending background generations.

Args:
  - output_dir (string, optional): Directory to scan (defaults to configured output dir)
  - limit (number, optional): Max results (default: 20)

Returns: Markdown list of images with filenames, sizes, and creation dates.`,
    inputSchema: ListImagesSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async (params) => {
    const lines: string[] = [];

    // Show pending jobs first
    if (pendingJobs.length > 0) {
      lines.push(`# Pending Generations (${pendingJobs.length})\n`);
      for (const job of pendingJobs) {
        const elapsed = Math.round((Date.now() - job.startTime) / 1000);
        lines.push(`- **${job.prefix}** — ${job.model} — generating for ${elapsed}s`);
        const promptPreview = job.prompt.length > 80 ? `${job.prompt.slice(0, 80)}...` : job.prompt;
        lines.push(`  Prompt: "${promptPreview}"`);
      }
      lines.push("");
    }

    // List saved images
    const images = listGeneratedImages(params.output_dir);
    const limited = images.slice(0, params.limit || 20);

    if (limited.length === 0 && pendingJobs.length === 0) {
      return {
        content: [{ type: "text", text: "No generated images found in the output directory, and no pending generations." }],
      };
    }

    if (limited.length > 0) {
      lines.push(`# Generated Images (${limited.length} of ${images.length})\n`);
      for (const img of limited) {
        const sizeKb = (img.size / 1024).toFixed(1);
        const date = img.created.toISOString().slice(0, 19).replace("T", " ");
        lines.push(`- **${img.filename}** — ${sizeKb} KB — ${date}`);
        lines.push(`  Path: \`${img.filePath}\``);
      }
    }

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }
);

// ─── Server Start ────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    console.error("ERROR: GEMINI_API_KEY environment variable is required.");
    console.error("Get your API key from https://aistudio.google.com/apikey");
    process.exit(1);
  }

  // Initialise the Gemini client
  initGeminiClient(apiKey);

  // Start the MCP server via stdio
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Gemini Image MCP Server running via stdio");
  console.error(`Default model: ${DEFAULT_MODEL}`);
  console.error(`Output directory: ${process.env.IMAGE_OUTPUT_DIR || DEFAULT_OUTPUT_DIR}`);
}

main().catch((error) => {
  console.error("Fatal server error:", error);
  process.exit(1);
});
