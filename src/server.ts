import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Deps } from "./types.js";
import { registerImageTools } from "./tools/images.js";

export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "gemini-media-mcp", version: "2.0.0" });
  registerImageTools(server, deps);
  // Later tasks add: registerVideoTools, registerAudioTools, registerBatchTools, registerJobTools, registerInfoTools
  return server;
}
