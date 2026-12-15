/**
 * End-to-end check of the MCP server (phase 12), the way a client uses it: launches
 * `node packages/mcp/bin/codegraph-mcp.mjs <repo>` as a child process, speaks MCP over its
 * stdin/stdout with the SDK's own client, lists the tools and calls each one. The server indexes the
 * repo (or updates its index) by itself; CODEGRAPH_HOME=<temporary directory> keeps that apart.
 *
 *   pnpm exec tsx packages/mcp/scripts/smoke.ts <repo> [query-for-semantic-search]
 *
 * It runs from any directory: the server is started with an absolute path and a different working
 * directory on purpose (a client does not start it from the project). Prints a summary per call;
 * exits with 1 if a call that should work fails or anything reaches stdout outside the protocol
 * (the SDK client would fail to parse it).
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = process.argv[2];
const query = process.argv[3] ?? "how the repository map fits the most important definitions in a token budget";
if (!repo) {
  console.error("uso: tsx packages/mcp/scripts/smoke.ts <repo> [consulta]");
  process.exit(2);
}
const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "codegraph-mcp.mjs");
const stderr: string[] = [];
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [bin, path.resolve(repo)],
  cwd: os.tmpdir(),
  env: { ...(process.env as Record<string, string>) },
  stderr: "pipe",
});
transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
const client = new Client({ name: "codegraph-smoke", version: "0.0.0" });

let failed = false;
const t0 = performance.now();
await client.connect(transport);
console.log(`conectado en ${Math.round(performance.now() - t0)} ms · servidor ${JSON.stringify(client.getServerVersion())}`);
console.log(`instrucciones (${(client.getInstructions() ?? "").length} caracteres):\n${client.getInstructions()}\n`);
const { tools } = await client.listTools();
console.log(`tools (${tools.length}): ${tools.map((t) => `${t.name}${t.annotations?.readOnlyHint ? " [ro]" : ""}`).join(", ")}\n`);

const first = (text: string, n = 4) => text.split("\n").slice(0, n).join("\n    ");
const call = async (name: string, args: Record<string, unknown>, expectError = false) => {
  if (!tools.some((t) => t.name === name)) {
    console.log(`- ${name}: no listada, se saltea`);
    return "";
  }
  const started = performance.now();
  let r = await client.callTool({ name, arguments: args });
  const textOf = () => (r.content as { text: string }[]).map((c) => c.text).join("\n");
  // What the note asks for: the index is being built or updated, call again in a few seconds.
  while (textOf().includes("index is being updated in the background") && performance.now() - started < 300_000) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    r = await client.callTool({ name, arguments: args });
  }
  const text = textOf();
  const ok = Boolean(r.isError) === expectError;
  if (!ok) failed = true;
  console.log(`- ${ok ? "ok " : "MAL"} ${name} ${JSON.stringify(args)} → ${r.isError ? "isError" : "ok"} · ${text.length} caracteres · ${Math.round(performance.now() - started)} ms\n    ${first(text)}`);
  return text;
};

const map = await call("code_repo_map", { tokens: 1024 });
// A definition from the map (first "N│signature" line) for the symbol tools.
const symbolLine = map.split("\n").find((l) => /^\s*\d+│/.test(l)) ?? "";
const name = /(?:function|class|def|interface|type)\s+([A-Za-z_][\w]*)/.exec(symbolLine)?.[1] ?? "main";
await call("code_find_symbol", { query: name.slice(0, 6) });
await call("code_get_symbol", { symbol: name });
await call("code_references", { symbol: name, direction: "incoming" });
await call("code_read_file", { path: "" });
await call("code_grep", { pattern: name });
await call("code_search_semantic", { query, limit: 5 });
await call("code_read_file", { path: "../outside.txt" }, true);
await call("code_find_symbol", { not_an_argument: 1 }, true);

await client.close();
console.log(`\nstderr del servidor (logs):\n  ${stderr.join("").trim().split("\n").slice(0, 12).join("\n  ")}`);
console.log(failed ? "\nRESULTADO: hubo fallas" : "\nRESULTADO: todo como se esperaba");
process.exit(failed ? 1 : 0);
