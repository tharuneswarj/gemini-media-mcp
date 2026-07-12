import { describe, it, expect } from "vitest";
import { finalizeTtsAudio, wavFromPcm } from "../src/core/gemini/tts.js";

describe("wavFromPcm", () => {
  it("wraps PCM in a valid RIFF/WAVE header", () => {
    const pcm = Buffer.alloc(1000, 7);
    const wav = wavFromPcm(pcm, 24000, 1, 16);
    expect(wav.length).toBe(44 + 1000);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + 1000);
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(24000);          // sample rate
    expect(wav.readUInt32LE(28)).toBe(24000 * 2);      // byte rate
    expect(wav.readUInt16LE(34)).toBe(16);             // bits per sample
    expect(wav.readUInt32LE(40)).toBe(1000);           // data size
    expect(wav.subarray(44).equals(pcm)).toBe(true);
  });

  it("defaults to 24kHz mono 16-bit when no format args are given", () => {
    const pcm = Buffer.alloc(10, 1);
    const wav = wavFromPcm(pcm);
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt16LE(22)).toBe(1); // channels
    expect(wav.readUInt16LE(34)).toBe(16);
  });
});

describe("finalizeTtsAudio", () => {
  it("wraps raw PCM even when the mime lies and says audio/wav", () => {
    // normalize() defaults output_audio to "audio/wav" when the API omits mime_type —
    // the bytes are raw PCM, so the RIFF header must still be added.
    const pcm = Buffer.alloc(1000, 7);
    const out = finalizeTtsAudio(pcm, "audio/wav");
    expect(out.mimeType).toBe("audio/wav");
    expect(out.bytes.length).toBe(44 + 1000);
    expect(out.bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(out.bytes.subarray(44).equals(pcm)).toBe(true);
  });

  it("passes a real RIFF/WAVE buffer through untouched", () => {
    const wav = wavFromPcm(Buffer.alloc(100, 3));
    const out = finalizeTtsAudio(wav, "audio/l16;rate=24000"); // mime lies the other way
    expect(out.mimeType).toBe("audio/wav");
    expect(out.bytes).toBe(wav); // same buffer, no double header
  });

  it("passes ID3-prefixed MP3 bytes through untouched as audio/mpeg", () => {
    const mp3 = Buffer.concat([Buffer.from("ID3", "ascii"), Buffer.alloc(200, 9)]);
    const out = finalizeTtsAudio(mp3, "");
    expect(out.mimeType).toBe("audio/mpeg");
    expect(out.bytes).toBe(mp3);
  });

  it("honors the PCM sample rate from the mime when wrapping", () => {
    const pcm = Buffer.alloc(50, 1);
    const out = finalizeTtsAudio(pcm, "audio/l16;rate=48000");
    expect(out.bytes.readUInt32LE(24)).toBe(48000);
  });
});
