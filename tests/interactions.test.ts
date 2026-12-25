import { describe, it, expect, vi, afterEach } from "vitest";
import { createInteraction, downloadFromUri } from "../src/core/gemini/interactions.js";
import { classifyGeminiError } from "../src/core/errors.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(json: unknown) {
  const fn = vi.fn(async () => ({ ok: true, status: 200, json: async () => json }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("createInteraction REST fallback", () => {
  it("posts snake_case body with api key header and normalizes inline image output", async () => {
    const fn = stubFetch({
      id: "ix_42",
      output_image: { data: "aGk=", mime_type: "image/png" },
      output_text: "done",
    });
    const res = await createInteraction({ ai: {} as never, apiKey: "KEY" }, {
      model: "gemini-3.1-flash-image",
      input: [{ type: "text", text: "hi" }],
      previousInteractionId: "ix_41",
      responseFormat: { type: "image", image_size: "1K" },
    });
    expect(res.id).toBe("ix_42");
    expect(res.media[0]).toEqual({ base64Data: "aGk=", mimeType: "image/png" });
    expect(res.text).toBe("done");

    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/v1beta/interactions");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("KEY");
    const body = JSON.parse(init.body as string);
    expect(body.previous_interaction_id).toBe("ix_41");
    expect(body.response_format.image_size).toBe("1K");
    expect(body.model).toBe("gemini-3.1-flash-image");
  });
  it("normalizes uri-delivered video output", async () => {
    stubFetch({ id: "ix_9", output_video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/abc:download", mime_type: "video/mp4" } });
    const res = await createInteraction({ ai: {} as never, apiKey: "K" }, { model: "gemini-omni-1.2-flash", input: "a cat" });
    expect(res.fileUris).toHaveLength(1);
    expect(res.media).toHaveLength(0);
  });
  it("prefers the SDK path when ai.interactions.create exists", async () => {
    const sdkCreate = vi.fn(async (_body: unknown) => ({ id: "ix_sdk", outputImage: { data: "c2Rr", mimeType: "image/png" } }));
    const fetchSpy = stubFetch({ id: "never" });
    const res = await createInteraction(
      { ai: { interactions: { create: sdkCreate } } as never, apiKey: "K" },
      { model: "m", input: [{ type: "text", text: "x" }], responseFormat: { type: "image" } }
    );
    expect(sdkCreate).toHaveBeenCalledOnce();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.id).toBe("ix_sdk");
    expect(res.media[0]).toEqual({ base64Data: "c2Rr", mimeType: "image/png" }); // camelCase normalized too

    // CreateModelInteraction (SDK .d.ts) is snake_case end-to-end — camelCase keys would be silently dropped.
    const sentBody = sdkCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(sentBody.model).toBe("m");
    expect(sentBody.response_format).toEqual({ type: "image" });
    expect(sentBody).not.toHaveProperty("responseFormat");
  });
  it("surfaces Google's message from SDK errors so they classify correctly", async () => {
    const err = Object.assign(new Error("403 API error occurred: {}"), {
      statusCode: 403, body: JSON.stringify([{ error: { code: 403, status: "PERMISSION_DENIED", message: "content expired" } }]),
    });
    const sdkCreate = vi.fn(async () => { throw err; });
    const caught = await createInteraction({ ai: { interactions: { create: sdkCreate } } as never, apiKey: "K" }, { model: "m", input: "x" }).catch((e) => e);
    expect(caught.message).toBe("HTTP 403 PERMISSION_DENIED: content expired");
    expect(classifyGeminiError(caught).kind).toBe("expired_session");
  });
  it("sends snake_case chaining and config keys on the SDK path", async () => {
    const sdkCreate = vi.fn(async (_body: unknown) => ({ id: "ix_chain" }));
    const res = await createInteraction(
      { ai: { interactions: { create: sdkCreate } } as never, apiKey: "K" },
      {
        model: "gemini-omni-1.2-flash",
        input: [{ type: "image", mimeType: "image/png", data: "aW1n" }],
        previousInteractionId: "ix_1",
        generationConfig: { video_config: { task: "image_to_video" } },
      }
    );
    expect(res.id).toBe("ix_chain");
    const sentBody = sdkCreate.mock.calls[0][0] as Record<string, unknown>;
    expect(sentBody.previous_interaction_id).toBe("ix_1");
    expect(sentBody).not.toHaveProperty("previousInteractionId");
    expect(sentBody.generation_config).toEqual({ video_config: { task: "image_to_video" } });
    expect(sentBody).not.toHaveProperty("generationConfig");
    // Content parts are snake_case too (mime_type, not mimeType).
    expect(sentBody.input).toEqual([{ type: "image", mime_type: "image/png", data: "aW1n" }]);
  });
  it("throws on HTTP errors with body text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429, text: async () => "RESOURCE_EXHAUSTED" })));
    await expect(createInteraction({ ai: {} as never, apiKey: "K" }, { model: "m", input: "x" }))
      .rejects.toThrow(/429[\s\S]*RESOURCE_EXHAUSTED/);
  });
  it("surfaces interaction status so callers can distinguish failure from empty output", async () => {
    stubFetch({ id: "ix_f", status: "failed" });
    const res = await createInteraction({ ai: {} as never, apiKey: "K" }, { model: "m", input: "x" });
    expect(res.status).toBe("failed");
    expect(res.media).toHaveLength(0);
    expect(res.fileUris).toHaveLength(0);
  });
});

describe("downloadFromUri", () => {
  it("sends the api key header and round-trips bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const fn = vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => bytes.buffer }));
    vi.stubGlobal("fetch", fn);
    const buf = await downloadFromUri("KEY", "https://generativelanguage.googleapis.com/v1beta/files/abc:download");
    expect(buf.equals(Buffer.from([1, 2, 3]))).toBe(true);
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/files/abc:download");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("KEY");
  });
  it("throws on non-ok responses with the status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 403, text: async () => "PERMISSION_DENIED" })));
    await expect(downloadFromUri("K", "https://example.googleapis.com/x"))
      .rejects.toThrow(/403[\s\S]*PERMISSION_DENIED/);
  });
});
