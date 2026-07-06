/**
 * Gemini Image MCP Server — Constants
 */

import * as os from "node:os";
import * as path from "node:path";

// Default model for image generation
export const DEFAULT_MODEL = "gemini-3.1-flash-image-preview"; // Nano Banana 2

// Available models for image generation
export const IMAGE_MODELS = {
  "nano-banana-2": {
    id: "gemini-3.1-flash-image-preview",
    name: "Nano Banana 2",
    description: "Best balance of quality, speed, and cost. Supports 4K output. Default choice.",
    costPerImage: "$0.045"
  },
  "nano-banana-pro": {
    id: "gemini-3-pro-image-preview",
    name: "Nano Banana Pro",
    description: "Higher fidelity, better text rendering. Use for hero images and product shots.",
    costPerImage: "$0.134"
  }
} as const;

// Supported aspect ratios
export const ASPECT_RATIOS = [
  "1:1", "3:2", "2:3", "3:4", "4:3",
  "4:5", "5:4", "9:16", "16:9", "21:9",
  "1:4", "4:1", "1:8", "8:1"
] as const;

// Default output directory (override with the IMAGE_OUTPUT_DIR env var)
export const DEFAULT_OUTPUT_DIR = path.join(os.homedir(), "gemini-images");

// Default references directory (inside the output dir)
export const DEFAULT_REFERENCES_DIR = path.join(DEFAULT_OUTPUT_DIR, "references");
