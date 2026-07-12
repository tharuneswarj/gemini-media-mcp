/**
 * gemini-media-mcp — thin factory for the @google/genai client.
 * Kept separate so callers (and tests) can construct/mock a GoogleGenAI instance
 * without pulling in the rest of the SDK's config surface.
 */
import { GoogleGenAI } from "@google/genai";

export function makeGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({ apiKey });
}
