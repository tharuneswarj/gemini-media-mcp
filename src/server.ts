import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Deps } from "./types.js";
import { registerImageTools } from "./tools/images.js";
import { registerVideoTools } from "./tools/video.js";
import { registerAudioTools } from "./tools/audio.js";
import { registerBatchTools } from "./tools/batch.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerInfoTools } from "./tools/info.js";
import { registerCard } from "./tools/card.js";
import { registerEditor } from "./tools/editor.js";

export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "media-mcp", version: "3.2.0" });
  registerImageTools(server, deps);
  registerVideoTools(server, deps);
  registerAudioTools(server, deps);
  registerBatchTools(server, deps);
  registerJobTools(server, deps);
  registerInfoTools(server, deps);
  registerCard(server, deps);
  registerEditor(server, deps);
  return server;
}
