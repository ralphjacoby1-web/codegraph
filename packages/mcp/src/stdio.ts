/**
 * Runs the codegraph MCP server over stdio: the client launches this process and talks JSON-RPC
 * through its stdin/stdout.
 *
 * stdout IS the protocol channel: one stray line there (a console.log of a library, a banner)
 * breaks the client's parser. So before anything else, console.log/info/debug are redirected to
 * stderr (core never prints, by rule, but a dependency might), and every log of the server goes to
 * stderr. Clients usually show stderr in their MCP logs.
 *
 * Configuration (command line first, then environment):
 * - repo: first argument, or CODEGRAPH_REPO, or CLAUDE_PROJECT_DIR (Claude Code sets it to the open
 *   project). A local path (absolute recommended: the client's working directory is not ours;
 *   Windows paths with backslashes are fine) or an indexed git URL.
 * - CODEGRAPH_HOME: where the index lives (default ~/.codegraph), as for the CLI.
 * - code_search_semantic: CODEGRAPH_SEMANTIC_MODE (hybrid | semantic | bm25), CODEGRAPH_EMBED_MODEL
 *   (preferred model id), OPENAI_API_KEY / OLLAMA_HOST for the provider of the stored vectors.
 * - CODEGRAPH_AUTO_INDEX (on | off), CODEGRAPH_FRESH_INTERVAL_MS, CODEGRAPH_FRESH_WAIT_MS: keeping the
 *   index up to date with the files (see `freshness.ts`).
 */
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isRemoteUrl } from "@codegraph/core";
import { serverOptionsFromEnv } from "./http.ts";
import { createCodegraphServer } from "./server.ts";

/** Sends console.log/info/debug to stderr so nothing but the protocol reaches stdout. */
export function guardStdout(): void {
  const toStderr = (...args: unknown[]) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

/** The repo to serve: argument, CODEGRAPH_REPO or CLAUDE_PROJECT_DIR, absolute if it is local. */
export function repoFromArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = argv.find((a) => !a.startsWith("-")) ?? (env.CODEGRAPH_REPO?.trim() || env.CLAUDE_PROJECT_DIR?.trim() || undefined);
  if (!raw) return null;
  return isRemoteUrl(raw) ? raw : path.resolve(raw);
}

export async function runStdioServer(repo: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  guardStdout();
  const codegraph = await createCodegraphServer(serverOptionsFromEnv(repo, env));
  const transport = new StdioServerTransport();
  const shutdown = async () => {
    await codegraph.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  // The client closing our stdin means the session is over.
  process.stdin.on("close", () => void shutdown());
  await codegraph.server.connect(transport);
  process.stderr.write(`[codegraph-mcp] escuchando por stdio · repo ${repo}\n`);
}
