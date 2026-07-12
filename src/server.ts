import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Deps } from "./types.js";
import { registerImageTools } from "./tools/images.js";
import { registerVideoTools } from "./tools/video.js";
import { registerAudioTools } from "./tools/audio.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerInfoTools } from "./tools/info.js";

export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "gemini-media-mcp", version: "2.0.0" });
  registerImageTools(server, deps);
  registerVideoTools(server, deps);
  registerAudioTools(server, deps);
  registerBatchTools(server, deps);
  registerJobTools(server, deps);
  registerInfoTools(server, deps);
  return server;
}
