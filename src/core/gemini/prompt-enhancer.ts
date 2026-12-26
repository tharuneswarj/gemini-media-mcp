/**
 * media-mcp — prompt enhancer.
 *
 * Expands terse prompts into richer generation prompts via a cheap text model
 * (ENHANCER_MODEL_ID, gemini-3.1-flash-lite). FAIL-OPEN is the contract: any
 * error, or a suspiciously short/empty response, falls back to the original
 * prompt — enhancement must never block generation.
 *
 * Wire-format note: `GenerateContentResponse.text` (confirmed in the installed
 * @google/genai .d.ts) is a getter returning `string | undefined` directly on
 * the response object — no cast or parts-walking needed to read it.
 */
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
  if (deps.enhancedPrompt) return { prompt: deps.enhancedPrompt, enhanced: true };
  try {
    const response = await deps.ai.models.generateContent({
      model: ENHANCER_MODEL_ID,
      contents: prompt,
      config: {
        systemInstruction: SYSTEMS[kind],
        maxOutputTokens: 500,
        // Prompt expansion needs no reasoning — and default thinking could eat the
        // 500-token cap, leaving empty text (the MAX_TOKENS failure mode images.ts hit).
        thinkingConfig: { thinkingBudget: 0 },
      },
    });
    const text = response.text?.trim();
    // <20 chars is noise, not an expansion — fail open.
    if (text && text.length >= 20) return { prompt: text, enhanced: true };
    console.error(`[enhancer] thin output (${text?.length ?? 0} chars) — using original prompt`);
    return { prompt, enhanced: false };
  } catch (err) {
    console.error(`[enhancer] failed, using original prompt: ${err instanceof Error ? err.message : String(err)}`);
    return { prompt, enhanced: false };
  }
}
