/**
 * Gemini API Client — Handles all communication with the Google GenAI SDK
 */

import { GoogleGenAI, type GenerateContentConfig } from "@google/genai";
import { DEFAULT_MODEL, IMAGE_MODELS } from "../constants.js";
import type { GenerationResult } from "../types.js";

let client: GoogleGenAI | null = null;

/**
 * Initialise the Gemini client. Called once at server startup.
 */
export function initGeminiClient(apiKey: string): void {
  client = new GoogleGenAI({ apiKey });
}

function getClient(): GoogleGenAI {
  if (!client) {
    throw new Error("Gemini client not initialised. Set GEMINI_API_KEY environment variable.");
  }
  return client;
}

/**
 * Resolve a friendly model name (like "nano-banana-2") to the actual model ID.
 */
export function resolveModelId(modelInput?: string): string {
  if (!modelInput) return DEFAULT_MODEL;

  // Check if it's a friendly name
  const friendly = modelInput.toLowerCase().replace(/\s+/g, "-");
  if (friendly in IMAGE_MODELS) {
    return IMAGE_MODELS[friendly as keyof typeof IMAGE_MODELS].id;
  }

  // Otherwise treat it as a raw model ID
  return modelInput;
}

/**
 * Generate an image from a text prompt.
 */
export async function generateImage(
  prompt: string,
  options: {
    model?: string;
    aspectRatio?: string;
  } = {}
): Promise<GenerationResult> {
  const genai = getClient();
  const modelId = resolveModelId(options.model);

  try {
    // Build the generation config
    const config: GenerateContentConfig = {
      responseModalities: ["TEXT", "IMAGE"],
    };

    // Add image config if aspect ratio specified
    if (options.aspectRatio) {
      config.imageConfig = {
        aspectRatio: options.aspectRatio,
      };
    }

    const response = await genai.models.generateContent({
      model: modelId,
      contents: prompt,
      config,
    });

    // Extract images and text from the response
    const images: Array<{ base64Data: string; mimeType: string }> = [];
    let textResponse: string | undefined;

    if (response.candidates && response.candidates.length > 0) {
      const parts = response.candidates[0].content?.parts || [];

      for (const part of parts) {
        if (part.text) {
          textResponse = (textResponse || "") + part.text;
        } else if (part.inlineData) {
          images.push({
            base64Data: part.inlineData.data || "",
            mimeType: part.inlineData.mimeType || "image/png",
          });
        }
      }
    }

    if (images.length === 0 && !textResponse) {
      return {
        success: false,
        model: modelId,
        prompt,
        images: [],
        error: "No images or text returned by the model. The prompt may have been filtered by safety settings. Try rephrasing.",
      };
    }

    return {
      success: true,
      model: modelId,
      prompt,
      images: images.map((img) => ({
        base64Data: img.base64Data,
        mimeType: img.mimeType,
        filePath: "", // filled in by the storage service
        filename: "", // filled in by the storage service
      })),
      textResponse,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      model: modelId,
      prompt,
      images: [],
      error: `Gemini API error: ${message}`,
    };
  }
}

/**
 * Edit an image using a text prompt and a reference image.
 */
export async function editImage(
  prompt: string,
  referenceImageBase64: string,
  referenceMimeType: string,
  options: {
    model?: string;
    aspectRatio?: string;
  } = {}
): Promise<GenerationResult> {
  const genai = getClient();
  const modelId = resolveModelId(options.model);

  try {
    const config: GenerateContentConfig = {
      responseModalities: ["TEXT", "IMAGE"],
    };

    if (options.aspectRatio) {
      config.imageConfig = {
        aspectRatio: options.aspectRatio,
      };
    }

    const response = await genai.models.generateContent({
      model: modelId,
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inlineData: {
                data: referenceImageBase64,
                mimeType: referenceMimeType,
              },
            },
          ],
        },
      ],
      config,
    });

    const images: Array<{ base64Data: string; mimeType: string }> = [];
    let textResponse: string | undefined;

    if (response.candidates && response.candidates.length > 0) {
      const parts = response.candidates[0].content?.parts || [];
      for (const part of parts) {
        if (part.text) {
          textResponse = (textResponse || "") + part.text;
        } else if (part.inlineData) {
          images.push({
            base64Data: part.inlineData.data || "",
            mimeType: part.inlineData.mimeType || "image/png",
          });
        }
      }
    }

    return {
      success: images.length > 0,
      model: modelId,
      prompt,
      images: images.map((img) => ({
        base64Data: img.base64Data,
        mimeType: img.mimeType,
        filePath: "",
        filename: "",
      })),
      textResponse,
      error: images.length === 0 ? "No edited image returned. Try rephrasing the edit instruction." : undefined,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      model: modelId,
      prompt,
      images: [],
      error: `Gemini API error: ${message}`,
    };
  }
}

/**
 * Generate an image using a text prompt with multiple reference images for context.
 * This is the key function for mascot/character consistency — pass in existing
 * images of a character and the model will maintain the likeness.
 *
 * Supports up to 14 reference images per Gemini API limits.
 */
export async function generateWithReferences(
  prompt: string,
  referenceImages: Array<{ base64Data: string; mimeType: string }>,
  options: {
    model?: string;
    aspectRatio?: string;
  } = {}
): Promise<GenerationResult> {
  const genai = getClient();
  const modelId = resolveModelId(options.model);

  try {
    const config: GenerateContentConfig = {
      responseModalities: ["TEXT", "IMAGE"],
    };

    if (options.aspectRatio) {
      config.imageConfig = {
        aspectRatio: options.aspectRatio,
      };
    }

    // Build parts array: prompt text first, then all reference images
    const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [
      { text: prompt },
    ];

    for (const ref of referenceImages) {
      parts.push({
        inlineData: {
          data: ref.base64Data,
          mimeType: ref.mimeType,
        },
      });
    }

    const response = await genai.models.generateContent({
      model: modelId,
      contents: [
        {
          role: "user",
          parts,
        },
      ],
      config,
    });

    const images: Array<{ base64Data: string; mimeType: string }> = [];
    let textResponse: string | undefined;

    if (response.candidates && response.candidates.length > 0) {
      const responseParts = response.candidates[0].content?.parts || [];
      for (const part of responseParts) {
        if (part.text) {
          textResponse = (textResponse || "") + part.text;
        } else if (part.inlineData) {
          images.push({
            base64Data: part.inlineData.data || "",
            mimeType: part.inlineData.mimeType || "image/png",
          });
        }
      }
    }

    return {
      success: images.length > 0,
      model: modelId,
      prompt,
      images: images.map((img) => ({
        base64Data: img.base64Data,
        mimeType: img.mimeType,
        filePath: "",
        filename: "",
      })),
      textResponse,
      error: images.length === 0
        ? "No image returned. The prompt or reference images may have been filtered. Try rephrasing."
        : undefined,
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      model: modelId,
      prompt,
      images: [],
      error: `Gemini API error: ${message}`,
    };
  }
}
