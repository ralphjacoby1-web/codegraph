import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { embedRepo, indexRepo } from "@codegraph/core";
import { hashEmbedder } from "@codegraph/embeddings";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCodegraphServer, repoFromArgs, type CodegraphServer } from "../src/index.ts";

// A small repo: a function used from another file, a class, a markdown file, a secrets file.
const FILES: Record<string, string> = {
  ".env": "SECRET=hunter2\n",
  "notes.md": "# Notes\n\nThe payment gateway retries three times.\n",
  "src/stock.ts": [
    "/** Orders warehouses before allocating stock. */",
    "export function sortStocks(stocks: number[]): number[] {",
    "  return [...stocks].sort();",
    "}",
    "",
    "export class Checkout {",
    "  deleteExpired(): string {",
    "    return 'remove inactive carts';",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/order.ts": ['import { sortStocks } from "./stock";', "export function allocate(): number[] {", "  return sortStocks([3, 1]);", "}", ""].join("\n"),
};

let repoDir: string;
let dbDir: string;
let dbPath: string;
const embedder = hashEmbedder({ dims: 64 });

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-mcp-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-mcp-db-"));
  dbPath = path.join(dbDir, "index.db");
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(repoDir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  await indexRepo(repoDir, { dbPath });
});

afterAll(async () => {
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(dbDir, { recursive: true, force: true });
});

/** A server and a client connected in memory (no process, no network). */
async function connect(options: Partial<Parameters<typeof createCodegraphServer>[0]> = {}): Promise<{ client: Client; codegraph: CodegraphServer; close: () => Promise<void> }> {
  const codegraph = await createCodegraphServer({ repo: repoDir, dbPath, log: () => undefined, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await codegraph.server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return {
    client,
    codegraph,
    close: async () => {
      await client.close();
      await codegraph.close();
    },
  };
}

const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

describe("servidor MCP", () => {
  it("lista las 6 tools sin índice semántico, todas de solo lectura, con instrucciones", async () => {
    const { client, close } = await connect({ embedderFor: () => embedder });
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["code_repo_map", "code_find_symbol", "code_get_symbol", "code_references", "code_read_file", "code_grep"]);
      for (const t of tools) {
        expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
        expect(t.inputSchema.type).toBe("object");
        expect((t.description ?? "").length).toBeGreaterThan(100);
      }
      const instructions = client.getInstructions() ?? "";
      expect(instructions).toContain("Start with code_repo_map");
      expect(instructions).toContain("path:line");
      expect(instructions).toMatch(/Repository: local:.* at commit/);
    } finally {
      await close();
    }
  });

  it("llama a cada tool y devuelve el mismo texto que runTool", async () => {
    const { client, close } = await connect();
    try {
      const calls: [string, Record<string, unknown>, string][] = [
        ["code_repo_map", {}, "src/stock.ts"],
        ["code_find_symbol", { query: "sort" }, "sortStocks"],
        ["code_get_symbol", { symbol: "sortStocks" }, "src/stock.ts:2-4"],
        ["code_references", { symbol: "sortStocks" }, "src/order.ts:3"],
        ["code_read_file", { path: "notes.md" }, "payment gateway"],
        ["code_grep", { pattern: "inactive carts" }, "src/stock.ts:8"],
      ];
      for (const [name, args, expected] of calls) {
        const r = await client.callTool({ name, arguments: args });
        expect(r.isError, `${name}: ${text(r)}`).toBeFalsy();
        expect(text(r), name).toContain(expected);
      }
    } finally {
      await close();
    }
  });

  it("errores como resultado de tool (isError), no como excepción: argumentos, path fuera del repo, secretos", async () => {
    const { client, close } = await connect();
    try {
      const bad = await client.callTool({ name: "code_find_symbol", arguments: { qurey: "x" } });
      expect(bad.isError).toBe(true);
      expect(text(bad)).toMatch(/^Error: invalid arguments/);
      const outside = await client.callTool({ name: "code_read_file", arguments: { path: "../etc/passwd" } });
      expect(outside.isError).toBe(true);
      expect(text(outside)).toContain('cannot contain ".."');
      const absolute = await client.callTool({ name: "code_read_file", arguments: { path: "C:\\Windows\\win.ini" } });
      expect(absolute.isError).toBe(true);
      const secret = await client.callTool({ name: "code_read_file", arguments: { path: ".env" } });
      expect(secret.isError).toBe(true);
      expect(text(secret)).not.toContain("hunter2");
      const missing = await client.callTool({ name: "code_search_semantic", arguments: { query: "carts" } });
      expect(missing.isError).toBe(true);
      expect(text(missing)).toContain("pnpm codegraph embed");
      const unknown = await client.callTool({ name: "nope", arguments: {} });
      expect(unknown.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("sin índice arranca igual y cada tool dice qué comando correr", async () => {
    const otherDb = path.join(dbDir, "none.db");
    const { client, close } = await connect({ dbPath: otherDb });
    try {
      expect(client.getInstructions()).toContain("not indexed yet");
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(6);
      const r = await client.callTool({ name: "code_repo_map", arguments: {} });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain(`pnpm codegraph index ${repoDir}`);
    } finally {
      await close();
    }
  });

  it("con vectores y proveedor, aparece code_search_semantic; sin proveedor, no", async () => {
    await embedRepo(repoDir, { dbPath, embedder });
    const without = await connect({ embedderFor: () => null });
    try {
      expect((await without.client.listTools()).tools).toHaveLength(6);
    } finally {
      await without.close();
    }
    const { client, close } = await connect({ embedderFor: (id) => (id === embedder.id ? embedder : null) });
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("code_search_semantic");
      expect(tools.find((t) => t.name === "code_search_semantic")?.annotations?.readOnlyHint).toBe(true);
      const r = await client.callTool({ name: "code_search_semantic", arguments: { query: "remove inactive carts" } });
      expect(r.isError, text(r)).toBeFalsy();
      expect(text(r)).toContain("src/stock.ts:7-9  Checkout.deleteExpired  method");
    } finally {
      await close();
    }
  });

  it("el repo sale del argumento o de CODEGRAPH_REPO, como path absoluto", () => {
    expect(repoFromArgs(["C:\\Users\\x\\repo"], {})).toBe(path.resolve("C:\\Users\\x\\repo"));
    expect(repoFromArgs([], { CODEGRAPH_REPO: "https://github.com/expressjs/express" })).toBe("https://github.com/expressjs/express");
    expect(repoFromArgs([], { CLAUDE_PROJECT_DIR: "C:\\proj" })).toBe(path.resolve("C:\\proj"));
    expect(repoFromArgs(["--flag"], {})).toBeNull();
  });
});
