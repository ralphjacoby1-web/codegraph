#!/usr/bin/env node
// Launcher of the codegraph MCP server for MCP clients (Claude Code, Claude Desktop…):
//   node <path>/packages/mcp/bin/codegraph-mcp.mjs <repo>
//
// The packages run from their TypeScript sources (no build step), so this plain-JS file registers
// tsx's loader and then imports the server. Every path is resolved from THIS file's location, so it
// works whatever working directory the client starts it in (clients rarely use the project's).
// Nothing here may print to stdout: it is the protocol channel.
import { register } from "tsx/esm/api";

register();
const { repoFromArgs, runStdioServer } = await import("../src/index.ts");
const { loadProjectEnv } = await import("../src/env.ts");

loadProjectEnv();
const repo = repoFromArgs(process.argv.slice(2));
if (!repo) {
  process.stderr.write("Uso: codegraph-mcp <repo>  (o la variable CODEGRAPH_REPO): path absoluto o URL de un repo ya indexado\n");
  process.exit(2);
}
try {
  await runStdioServer(repo);
} catch (err) {
  process.stderr.write(`[codegraph-mcp] no pudo arrancar: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
