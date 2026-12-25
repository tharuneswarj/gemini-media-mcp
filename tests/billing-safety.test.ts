import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GoogleGenAI } from "@google/genai";
import { createInteraction } from "../src/core/gemini/interactions.js";
import { classifyGeminiError, isRetryable } from "../src/core/errors.js";

// Runs the real SDK against a local server: its built-in retries once resent paid requests.
let server: Server;
afterEach(() => server.close());

async function attempt(onRequest: Parameters<typeof createServer>[1]) {
  let hits = 0;
  server = createServer((req, res) => { hits++; (onRequest as Function)(req, res); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ai = new GoogleGenAI({ apiKey: "K", httpOptions: { baseUrl } });
  const err = await createInteraction({ ai, apiKey: "K" }, { model: "m", input: "x" }).then(() => null, (e) => e);
  return { hits, error: classifyGeminiError(err) };
}

describe("a paid request is sent once", () => {
  it("does not resend, or call retryable, a request whose connection dropped", async () => {
    const r = await attempt((req) => { req.on("data", () => {}); req.on("end", () => req.socket.destroy()); });
    expect(r.hits).toBe(1);
    expect(r.error.kind).toBe("interrupted");
    expect(isRetryable(r.error.kind)).toBe(false);
  });
  it("leaves a 503 to this server's own retry", async () => {
    const r = await attempt((_q, res) => { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } })); });
    expect(r.hits).toBe(1);
    expect(r.error.kind).toBe("overloaded");
  });
  it("still retries when the request never reached Google", async () => {
    server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    await new Promise((r) => server.close(r)); // nothing listens here any more
    const ai = new GoogleGenAI({ apiKey: "K", httpOptions: { baseUrl: `http://127.0.0.1:${port}` } });
    const err = await createInteraction({ ai, apiKey: "K" }, { model: "m", input: "x" }).catch((e) => e);
    expect(isRetryable(classifyGeminiError(err).kind)).toBe(true);
  });
});
