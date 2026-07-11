import { describe, it, expect } from "vitest";
import { resolveModel, IMAGE_MODELS, VIDEO_MODELS, PRICING } from "../src/constants.js";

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
  it("has pricing for every registered model", () => {
    for (const m of Object.values(IMAGE_MODELS)) expect(PRICING.image[m.id]).toBeDefined();
    for (const m of Object.values(VIDEO_MODELS)) expect(PRICING.videoPerSecond[m.id]).toBeDefined();
  });
});
