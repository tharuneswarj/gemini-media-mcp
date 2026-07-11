import { describe, it, expect } from "vitest";
import { resolveModel, IMAGE_MODELS, VIDEO_MODELS, MUSIC_MODELS, PRICING } from "../src/constants.js";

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
  it("normalizes case and whitespace in friendly names", () => {
    expect(resolveModel("Nano Banana 2", "image")).toBe("gemini-3.1-flash-image");
    expect(resolveModel("  VEO FAST  ", "video")).toBe("veo-3.1-fast-generate-preview");
  });
  it("passes prototype-property names through as raw IDs", () => {
    expect(resolveModel("constructor", "image")).toBe("constructor");
    expect(resolveModel("toString", "video")).toBe("toString");
  });
  it("resolves music and tts models", () => {
    expect(resolveModel("lyria-clip", "music")).toBe("lyria-3-clip-preview");
    expect(resolveModel("lyria-pro", "music")).toBe("lyria-3-pro-preview");
    expect(resolveModel(undefined, "tts")).toBe("gemini-3.1-flash-tts-preview");
  });
  it("has pricing for every registered model", () => {
    for (const m of Object.values(IMAGE_MODELS)) expect(PRICING.image[m.id]).toBeDefined();
    for (const m of Object.values(VIDEO_MODELS)) expect(PRICING.videoPerSecond[m.id]).toBeDefined();
    for (const m of Object.values(MUSIC_MODELS)) expect(PRICING.music[m.id]).toBeDefined();
  });
});
