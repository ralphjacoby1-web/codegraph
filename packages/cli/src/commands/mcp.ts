/**
 * `codegraph mcp <repo>` — phase 12: runs the MCP server for one repository.
 *
 * Over stdio (default) it is meant for an MCP client to launch (Claude Code, Claude Desktop, MCP
 * Inspector). Through pnpm it must be `pnpm -s codegraph mcp <repo>`: without -s, pnpm prints its
 * own header to stdout and breaks the protocol. Clients can also launch the server without pnpm or
 * the CLI: `node <project>/packages/mcp/bin/codegraph-mcp.mjs <repo>` (see packages/mcp).
 *
 * With `--http` it listens on a URL instead (Streamable HTTP, `http://127.0.0.1:3333/mcp`): the
 * user starts it and the client connects. Only on 127.0.0.1 unless `--host` says otherwise, which
 * prints a warning (there is no authentication).
 */
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, repoFromArgs, runHttpServer, runStdioServer } from "@codegraph/mcp";
import type { Command } from "commander";

type McpFlags = { http?: boolean; port?: string; host?: string };

export function registerMcpCommand(program: Command): void {
  program
    .command("mcp")
    .description("Servidor MCP con las tools de solo lectura para un repo (fase 12): por stdio para que lo lance un cliente, o por HTTP con --http")
    .argument("[repo]", "path absoluto o URL del repo ya indexado (o la variable CODEGRAPH_REPO)")
    .option("--http", "escuchar por Streamable HTTP en vez de stdio")
    .option("--port <n>", `puerto HTTP (por defecto ${DEFAULT_HTTP_PORT}; 0 = uno libre)`)
    .option("--host <dirección>", `interfaz HTTP (por defecto ${DEFAULT_HTTP_HOST}, solo esta máquina; otra queda expuesta a la red sin autenticación)`)
    .action(async (repo: string | undefined, flags: McpFlags) => {
      const resolved = repoFromArgs(repo ? [repo] : []);
      if (!resolved) {
        console.error("Error: falta el repo (argumento o CODEGRAPH_REPO)");
        process.exitCode = 2;
        return;
      }
      if (!flags.http) {
        if (flags.port !== undefined || flags.host !== undefined) {
          console.error("Error: --port y --host son para --http");
          process.exitCode = 2;
          return;
        }
        await runStdioServer(resolved);
        return;
      }
      const port = flags.port === undefined ? DEFAULT_HTTP_PORT : Number(flags.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        console.error(`Error: --port ${flags.port}: tiene que ser un número entre 0 y 65535`);
        process.exitCode = 2;
        return;
      }
      await runHttpServer(resolved, { port, ...(flags.host ? { host: flags.host } : {}) });
    });
}
