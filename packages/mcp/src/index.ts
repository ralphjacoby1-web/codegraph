/**
 * @codegraph/mcp: the MCP server of phase 12 (see `server.ts` for what it does, `stdio.ts` for how
 * a client launches it, and `http.ts` for serving it at a URL over Streamable HTTP).
 */
export { createCodegraphServer, serverInstructions, SERVER_NAME, SERVER_VERSION, type CodegraphServer, type CodegraphServerOptions } from "./server.ts";
export { guardStdout, repoFromArgs, runStdioServer } from "./stdio.ts";
export {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  isLoopbackHost,
  MCP_HTTP_PATH,
  rejectReason,
  runHttpServer,
  serverOptionsFromEnv,
  startHttpServer,
  type HttpServerOptions,
  type RunningHttpServer,
} from "./http.ts";
