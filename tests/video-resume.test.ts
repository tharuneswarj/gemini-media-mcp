/**
 * Locks the @google/genai contract that Veo resume-after-restart depends on
 * (resumeVideoJobs in src/tools/video.ts):
 *
 * `ai.operations.getVideosOperation` unconditionally calls
 * `operation._fromAPIResponse(...)` on the operation object it is handed (verified in
 * 2.11.0 dist/node/index.mjs). After a server restart only the operation NAME survives
 * (job.remoteRef), so resume rebuilds the handle as
 * `Object.assign(new GenerateVideosOperation(), { name })` — which only works while
 * GenerateVideosOperation stays a constructible runtime export whose prototype carries
 * `_fromAPIResponse`. If an SDK upgrade breaks either property, this test fails BEFORE a
 * paid video job silently dies on its first resumed poll.
 */
import { describe, expect, it } from "vitest";
import { GenerateVideosOperation } from "@google/genai";

describe("Veo resume operation reconstruction", () => {
  it("rebuilds a real GenerateVideosOperation from a bare operation name", () => {
    const op = Object.assign(new GenerateVideosOperation(), { name: "operations/x" });
    // The prototype method getVideosOperation invokes must survive the reconstruction…
    expect(typeof (op as { _fromAPIResponse?: unknown })._fromAPIResponse).toBe("function");
    // …and the remembered name must round-trip onto the instance.
    expect(op.name).toBe("operations/x");
  });
});
