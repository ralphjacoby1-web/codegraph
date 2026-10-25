/**
 * @codegraph/mcp: the MCP server of phase 12 (see `server.ts` for what it does and `stdio.ts` for
 * how a client launches it).
 */
export { createCodegraphServer, serverInstructions, SERVER_NAME, SERVER_VERSION, type CodegraphServer, type CodegraphServerOptions } from "./server.ts";
export { guardStdout, repoFromArgs, runStdioServer } from "./stdio.ts";
