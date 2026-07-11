import { describe, it, expect } from "vitest";
import { estimateCost, checkBudget, fitCountToBudget, formatCost } from "../src/core/cost.js";

describe("estimateCost", () => {
  it("prices images by model and resolution", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-image", resolution: "1K" })).toBeCloseTo(0.067);
    expect(estimateCost({ kind: "image", model: "gemini-3-pro-image", resolution: "4K" })).toBeCloseTo(0.24);
  });
  it("multiplies by count and applies batch discount", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-lite-image", resolution: "1K", count: 10, batch: true }))
      .toBeCloseTo(0.168);
  });
  it("falls back to the most expensive tier for unknown resolution", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-image", resolution: undefined })).toBeCloseTo(0.067); // default 1K
  });
  it("returns 0 for unknown models (estimate unavailable, never blocks)", () => {
    expect(estimateCost({ kind: "image", model: "mystery-model", resolution: "1K" })).toBe(0);
  });
  it("prices video per second", () => {
    expect(estimateCost({ kind: "video", model: "veo-3.1-generate-preview", resolution: "4k", durationSeconds: 8 })).toBeCloseTo(4.8);
    expect(estimateCost({ kind: "video", model: "gemini-omni-flash-preview", resolution: "720p", durationSeconds: 10 })).toBeCloseTo(1.0);
  });
  it("prices music per song and tts by heuristic", () => {
    expect(estimateCost({ kind: "music", model: "lyria-3-clip-preview" })).toBeCloseTo(0.04);
    const tts = estimateCost({ kind: "tts", textChars: 1500 });
    expect(tts).toBeGreaterThan(0);
    expect(tts).toBeLessThan(0.2);
  });
  it("clamps negative inputs to zero cost rather than negative", () => {
    expect(estimateCost({ kind: "image", model: "gemini-3.1-flash-image", resolution: "1K", count: -5 })).toBe(0);
    expect(estimateCost({ kind: "tts", textChars: -100 })).toBe(0);
  });
});

describe("checkBudget", () => {
  const config = { costConfirmThresholdUsd: 1.0, inrRate: null } as never;
  it("passes cheap calls", () => {
    expect(checkBudget(0.067, false, config)).toEqual({ ok: true });
  });
  it("blocks expensive calls without confirm_cost", () => {
    const r = checkBudget(4.8, false, config);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("confirm_cost");
  });
  it("passes expensive calls with confirm_cost", () => {
    expect(checkBudget(4.8, true, config)).toEqual({ ok: true });
  });
  it("allows exactly-at-threshold calls without confirm", () => {
    expect(checkBudget(1.0, false, { costConfirmThresholdUsd: 1.0, inrRate: null } as never)).toEqual({ ok: true });
  });
});

describe("fitCountToBudget", () => {
  it("keeps count when it fits", () => {
    expect(fitCountToBudget(0.067, 3, 1.0)).toEqual({ count: 3 });
  });
  it("trims count to fit and explains", () => {
    const r = fitCountToBudget(0.067, 30, 0.5);
    expect(r.count).toBe(7);
    expect(r.message).toContain("trimmed");
  });
  it("returns 0 when even one does not fit", () => {
    expect(fitCountToBudget(4.8, 2, 1.0).count).toBe(0);
  });
  it("does not undercount on exact-multiple budgets (float precision)", () => {
    expect(fitCountToBudget(0.1, 3, 0.3).count).toBe(3);
    expect(fitCountToBudget(0.4, 3, 1.2).count).toBe(3);
  });
  it("passes count through when unit cost is 0 (unpriceable)", () => {
    expect(fitCountToBudget(0, 5, 0.01)).toEqual({ count: 5 });
  });
});

describe("formatCost", () => {
  it("formats USD", () => {
    expect(formatCost(0.067, { inrRate: null } as never)).toBe("$0.067");
  });
  it("appends INR when rate configured", () => {
    expect(formatCost(1.0, { inrRate: 90 } as never)).toBe("$1.00 (~₹90.00)");
  });
});
