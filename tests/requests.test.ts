import { describe, it, expect, vi } from "vitest";
import { generateSpeech } from "../src/core/gemini/tts.js";
import { generateOmniVideo } from "../src/core/gemini/video-omni.js";
import type { Deps } from "../src/types.js";

function fakeDeps(response: unknown) {
  const create = vi.fn(async (_body: unknown) => response);
  const deps = { ai: { interactions: { create } }, config: { apiKey: "K" } } as unknown as Deps;
  return { deps, body: () => create.mock.calls[0][0] as Record<string, any> };
}

describe("speech request", () => {
  const audio = { id: "a", output_audio: { data: Buffer.from("RIFFxxxx").toString("base64"), mime_type: "audio/wav" } };
  it("sends style as speech_metadata, never inside the transcript", async () => {
    const { deps, body } = fakeDeps(audio);
    const r = await generateSpeech(deps, "Good morning.", "Kore", "warm, slow");
    expect(r.success).toBe(true);
    expect(body().model).toBe("gemini-3.8-flash-tts");
    expect(body().input).toEqual([
      { type: "text", text: "Good morning.", annotations: [{ type: "speech_metadata", style: "warm, slow" }] },
    ]);
  });
  it("sends plain text when there is no style", async () => {
    const { deps, body } = fakeDeps(audio);
    await generateSpeech(deps, "Good morning.", "Kore");
    expect(body().input).toBe("Good morning.");
  });
});

describe("video request", () => {
  const video = { id: "v", output_video: { uri: "https://example.test/v" } };
  it("sends resolution, duration and task", async () => {
    const { deps, body } = fakeDeps(video);
    await generateOmniVideo(deps, { prompt: "p", task: "text_to_video", resolution: "1080p", durationSeconds: 8, aspectRatio: "9:16" });
    expect(body().model).toBe("gemini-omni-1.2-flash");
    expect(body().generation_config).toEqual({ video_config: { task: "text_to_video" } });
    expect(body().response_format).toEqual({ type: "video", delivery: "uri", aspect_ratio: "9:16", resolution: "1080p", duration: "8s" });
  });
  it("omits generation_config when no task is given, so several images are allowed", async () => {
    const { deps, body } = fakeDeps(video);
    const img = { base64Data: "aGk=", mimeType: "image/png" };
    await generateOmniVideo(deps, { prompt: "p", images: [img, img] });
    expect(body()).not.toHaveProperty("generation_config");
    expect(body().input.map((x: { type: string }) => x.type)).toEqual(["image", "image", "text"]);
  });
  it("omits task when continuing a session", async () => {
    const { deps, body } = fakeDeps(video);
    await generateOmniVideo(deps, { prompt: "p", task: "edit", previousInteractionId: "v0" });
    expect(body().previous_interaction_id).toBe("v0");
    expect(body()).not.toHaveProperty("generation_config");
  });
});
