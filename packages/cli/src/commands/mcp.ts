/**
 * `codegraph mcp <repo>` — phase 12: runs the MCP server over stdio for one repository.
 *
 * Meant for an MCP client to launch (Claude Code, Claude Desktop, MCP Inspector). Through pnpm it
 * must be `pnpm -s codegraph mcp <repo>`: without -s, pnpm prints its own header to stdout and
 * breaks the protocol. Clients can also launch the server without pnpm or the CLI:
 * `node <project>/packages/mcp/bin/codegraph-mcp.mjs <repo>` (see packages/mcp).
 */
import { repoFromArgs, runStdioServer } from "@codegraph/mcp";
import type { Command } from "commander";

export function registerMcpCommand(program: Command): void {
  program
    .command("mcp")
    .description("Servidor MCP por stdio con las tools de solo lectura para un repo (fase 12; para que lo lance un cliente MCP)")
    .argument("[repo]", "path absoluto o URL del repo ya indexado (o la variable CODEGRAPH_REPO)")
    .action(async (repo: string | undefined) => {
      const resolved = repoFromArgs(repo ? [repo] : []);
      if (!resolved) {
        console.error("Error: falta el repo (argumento o CODEGRAPH_REPO)");
        process.exitCode = 2;
        return;
      }
      await runStdioServer(resolved);
    });
}
