import { describe, it, expect } from "vitest";
import { wavFromPcm } from "../src/core/gemini/tts.js";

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
