import { loadEnv } from "../env.js";
loadEnv(); // before anything reads HEVY_API_KEY

const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { buildServer } = await import("./build.js");

/** Stdio transport — what .mcp.json (Claude Code) and Claude Desktop spawn. */
const server = buildServer();
await server.connect(new StdioServerTransport());
console.error("hevy-coach MCP server running on stdio");
