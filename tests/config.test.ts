import { describe, it, expect, vi, afterEach } from "vitest";
import { loadConfig, loadBrandKits, applyBrand, type BrandKit } from "../src/config.js";

describe("loadConfig", () => {
  it("requires GEMINI_API_KEY", () => {
    expect(() => loadConfig({})).toThrow(/GEMINI_API_KEY/);
  });
  it("applies defaults", () => {
    const c = loadConfig({ GEMINI_API_KEY: "k" });
    expect(c.mediaDir).toContain("gemini-media");
    expect(c.costConfirmThresholdUsd).toBe(1.0);
    expect(c.inrRate).toBeNull();
    expect(c.retryMaxAttempts).toBe(3);
  });
  it("honors env overrides including legacy IMAGE_OUTPUT_DIR", () => {
    const c = loadConfig({
      GEMINI_API_KEY: "k",
      IMAGE_OUTPUT_DIR: "/legacy/dir",
      COST_CONFIRM_THRESHOLD_USD: "2.5",
      COST_DISPLAY_INR_RATE: "88",
      RETRY_MAX_ATTEMPTS: "5",
    });
    expect(c.mediaDir).toBe("/legacy/dir");
    expect(c.costConfirmThresholdUsd).toBe(2.5);
    expect(c.inrRate).toBe(88);
    expect(c.retryMaxAttempts).toBe(5);
  });
  it("prefers MEDIA_OUTPUT_DIR over IMAGE_OUTPUT_DIR", () => {
    const c = loadConfig({ GEMINI_API_KEY: "k", MEDIA_OUTPUT_DIR: "/new", IMAGE_OUTPUT_DIR: "/old" });
    expect(c.mediaDir).toBe("/new");
  });
  it("rejects non-positive or unparseable INR rates as null", () => {
    expect(loadConfig({ GEMINI_API_KEY: "k", COST_DISPLAY_INR_RATE: "-88" }).inrRate).toBeNull();
    expect(loadConfig({ GEMINI_API_KEY: "k", COST_DISPLAY_INR_RATE: "abc" }).inrRate).toBeNull();
  });
});

describe("loadBrandKits", () => {
  const stub = (json: unknown) => ({ readRootJson: async () => json }) as never;
  afterEach(() => vi.restoreAllMocks());
  it("returns {} when brands.json is absent or unreadable", async () => {
    expect(await loadBrandKits(stub(null))).toEqual({});
  });
  it("passes parsed kits through", async () => {
    const kits = { "tiny-leaves": { style_prefix: "Soft light." } };
    expect(await loadBrandKits(stub(kits))).toEqual(kits);
  });
  it("warns and drops invalid default_resolution / default_aspect_ratio, keeping the rest of the kit", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const kits = await loadBrandKits(stub({
      typo: { style_prefix: "Keep me.", default_resolution: "2k", default_aspect_ratio: "10:1" },
      fine: { default_resolution: "2K", default_aspect_ratio: "4:5" },
    }));
    expect(kits.typo).toEqual({ style_prefix: "Keep me." });
    expect(kits.fine).toEqual({ default_resolution: "2K", default_aspect_ratio: "4:5" });
    const output = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("typo");
    expect(output).toContain("default_resolution '2k'");
    expect(output).toContain("default_aspect_ratio '10:1'");
  });
});

describe("applyBrand", () => {
  const kit: BrandKit = {
    reference_folder: "references/tiny-leaves",
    style_prefix: "Soft natural light.",
    default_aspect_ratio: "4:5",
    default_model: "nano-banana-2",
    default_resolution: "2K",
  };
  it("fills gaps from the kit and prefixes style onto the prompt", () => {
    const merged = applyBrand({ prompt: "microgreens on a plate" }, kit);
    expect(merged.prompt).toBe("Soft natural light. microgreens on a plate");
    expect(merged.aspect_ratio).toBe("4:5");
    expect(merged.model).toBe("nano-banana-2");
    expect(merged.resolution).toBe("2K");
    expect(merged.reference_folder).toBe("references/tiny-leaves");
  });
  it("never overrides explicit args", () => {
    const merged = applyBrand(
      { prompt: "x", aspect_ratio: "1:1", model: "nano-banana-pro", resolution: "4K", reference_folder: "/mine" },
      kit
    );
    expect(merged.aspect_ratio).toBe("1:1");
    expect(merged.model).toBe("nano-banana-pro");
    expect(merged.resolution).toBe("4K");
    expect(merged.reference_folder).toBe("/mine");
  });
  it("no-ops without a kit", () => {
    expect(applyBrand({ prompt: "x" }, undefined)).toEqual({ prompt: "x" });
  });
});
