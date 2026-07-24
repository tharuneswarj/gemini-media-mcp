import { describe, it, expect } from "vitest";
import { classifyGeminiError, isRetryable } from "../src/core/errors.js";

describe("classifyGeminiError", () => {
  it("classifies quota (429)", () => {
    const e = classifyGeminiError(new Error("got status: 429 . RESOURCE_EXHAUSTED: quota exceeded"));
    expect(e.kind).toBe("quota");
    expect(e.guidance).toContain("aistudio.google.com/rate-limit");
  });
  it("classifies overload (503)", () => {
    expect(classifyGeminiError(new Error("503 UNAVAILABLE: The model is overloaded")).kind).toBe("overloaded");
  });
  it("classifies safety blocks", () => {
    expect(classifyGeminiError(new Error("Response blocked: SAFETY")).kind).toBe("safety");
    expect(classifyGeminiError(new Error("PROHIBITED_CONTENT")).kind).toBe("safety");
  });
  it("classifies unknown models", () => {
    expect(classifyGeminiError(new Error("404 NOT_FOUND: models/gemini-9 is not found")).kind).toBe("invalid_model");
  });
  it("classifies expired interactions", () => {
    expect(classifyGeminiError(new Error("Interaction ix_123 not found or expired")).kind).toBe("expired_session");
  });
  it("classifies expired video/content sessions (403 content expired, no 'interaction' token)", () => {
    expect(classifyGeminiError(new Error("403: content expired")).kind).toBe("expired_session");
    expect(classifyGeminiError(new Error("Session expired")).kind).toBe("expired_session");
    expect(classifyGeminiError(new Error("got status: 403 . the requested content has expired")).kind).toBe("expired_session");
  });
  it("classifies network failures", () => {
    expect(classifyGeminiError(new Error("fetch failed: ECONNRESET")).kind).toBe("network");
  });
  it("falls back to unknown with the original message", () => {
    const e = classifyGeminiError(new Error("mystery"));
    expect(e.kind).toBe("unknown");
    expect(e.message).toContain("mystery");
  });
  it("handles non-Error throws", () => {
    expect(classifyGeminiError("string boom").kind).toBe("unknown");
  });
  it("classifies transient server errors as overloaded (retryable)", () => {
    expect(classifyGeminiError(new Error("got status: 500 Internal Server Error")).kind).toBe("overloaded");
    expect(classifyGeminiError(new Error('ApiError: {"error":{"code":500,"status":"INTERNAL"}}')).kind).toBe("overloaded");
    expect(classifyGeminiError(new Error("504 DEADLINE_EXCEEDED")).kind).toBe("overloaded");
  });
  it("classifies DNS and timeout failures as network (retryable)", () => {
    expect(classifyGeminiError(new Error("getaddrinfo ENOTFOUND generativelanguage.googleapis.com")).kind).toBe("network");
    expect(classifyGeminiError(new Error("Request timed out after 30000ms")).kind).toBe("network");
  });
  it("does not misroute rate-limit 'blocked' phrasing to safety", () => {
    expect(classifyGeminiError(new Error("429: requests are being blocked due to rate limiting")).kind).toBe("quota");
    expect(classifyGeminiError(new Error("blocked by upstream proxy, ECONNRESET")).kind).toBe("network");
  });
  it("classifies recitation blocks as safety", () => {
    expect(classifyGeminiError(new Error("Response blocked due to RECITATION")).kind).toBe("safety");
  });
});

describe("isRetryable", () => {
  it("retries overload, quota, network only", () => {
    expect(isRetryable("overloaded")).toBe(true);
    expect(isRetryable("quota")).toBe(true);
    expect(isRetryable("network")).toBe(true);
    expect(isRetryable("safety")).toBe(false);
    expect(isRetryable("invalid_model")).toBe(false);
    expect(isRetryable("expired_session")).toBe(false);
  });
});
