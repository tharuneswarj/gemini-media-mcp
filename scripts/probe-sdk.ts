import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { GoogleGenAI } from "@google/genai";

// `@google/genai/package.json` is not a valid subpath per the package's
// "exports" map, so resolve the main entry point instead and derive the
// package root (dist/node/index.cjs -> ../../package.json) from there.
const require = createRequire(import.meta.url);
const entryPath = require.resolve("@google/genai");
const sdkPackageJsonPath = join(dirname(entryPath), "../../package.json");
const sdkVersion = JSON.parse(readFileSync(sdkPackageJsonPath, "utf-8")).version;

const ai = new GoogleGenAI({ apiKey: "probe-only" });
const anyAi = ai as unknown as Record<string, unknown>;

console.log("SDK version:", sdkVersion);
console.log(
  "interactions API present:",
  typeof (anyAi.interactions as { create?: unknown } | undefined)?.create === "function",
);
console.log(
  "batches API present:",
  typeof (anyAi.batches as { create?: unknown } | undefined)?.create === "function",
);
console.log(
  "generateVideos present:",
  typeof (ai.models as unknown as Record<string, unknown>).generateVideos === "function",
);
