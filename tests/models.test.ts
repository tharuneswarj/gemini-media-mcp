import { describe, it, expect } from "vitest";
import { resolveModel, unsupportedResolution, IMAGE_MODELS, VIDEO_MODELS, MUSIC_MODELS, PRICING } from "../src/constants.js";

describe("resolveModel", () => {
  it("resolves friendly image names", () => {
    expect(resolveModel("nano-banana-2", "image")).toBe("gemini-3.1-flash-image");
    expect(resolveModel("nano-banana-2-lite", "image")).toBe("gemini-3.1-flash-lite-image");
    expect(resolveModel("nano-banana-pro", "image")).toBe("gemini-3-pro-image");
  });
  it("resolves friendly video names, omni is default", () => {
    expect(resolveModel(undefined, "video")).toBe("gemini-omni-1.2-flash");
    expect(resolveModel("omni", "video")).toBe("gemini-omni-1.2-flash");
  });
  it("passes raw IDs through", () => {
    expect(resolveModel("gemini-9-experimental", "image")).toBe("gemini-9-experimental");
  });
  it("defaults image model to nano-banana-3", () => {
    expect(resolveModel(undefined, "image")).toBe("gemini-nano-banana-3");
  });
  it("normalizes case and whitespace in friendly names", () => {
    expect(resolveModel("Nano Banana 2", "image")).toBe("gemini-3.1-flash-image");
    expect(resolveModel("  OMNI  ", "video")).toBe("gemini-omni-1.2-flash");
  });
  it("passes prototype-property names through as raw IDs", () => {
    expect(resolveModel("constructor", "image")).toBe("constructor");
    expect(resolveModel("toString", "video")).toBe("toString");
  });
  it("resolves music and tts models", () => {
    expect(resolveModel("lyria-clip", "music")).toBe("lyria-3-clip-preview");
    expect(resolveModel("lyria-4", "music")).toBe("lyria-4");
    expect(resolveModel("lyria-pro", "music")).toBe("lyria-3-pro-preview");
    expect(resolveModel(undefined, "tts")).toBe("gemini-3.8-flash-tts");
  });
  it("has pricing for every registered model", () => {
    for (const m of Object.values(IMAGE_MODELS)) expect(PRICING.image[m.id]).toBeDefined();
    for (const m of Object.values(VIDEO_MODELS)) expect(PRICING.videoPerSecond[m.id]).toBeDefined();
    for (const m of Object.values(MUSIC_MODELS)) expect(PRICING.music[m.id]).toBeDefined();
  });
});

describe("unsupportedResolution", () => {
  it("rejects a size the model has no price for", () => {
    expect(unsupportedResolution("gemini-nano-banana-3", "512px")).toContain("does not support 512px");
    expect(unsupportedResolution("gemini-3.1-flash-lite-image", "2K")).toContain("Supported: 1K");
  });
  it("allows supported sizes, no size, and unknown models", () => {
    expect(unsupportedResolution("gemini-nano-banana-3", "4K")).toBeUndefined();
    expect(unsupportedResolution("gemini-nano-banana-3", undefined)).toBeUndefined();
    expect(unsupportedResolution("mystery-model", "512px")).toBeUndefined();
  });
});
