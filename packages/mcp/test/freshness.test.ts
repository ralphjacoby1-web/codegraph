import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { embedRepo, indexRepo } from "@codegraph/core";
import { hashEmbedder } from "@codegraph/embeddings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canCreateIndex, createCodegraphServer, freshnessFromEnv, reindex, reindexInChild, type CodegraphServer } from "../src/index.ts";

/*
 * The server with automatic indexing, over a temporary git repo and an in-memory client. Most tests
 * run `indexRepo` in this process through a wrapper that counts (and can delay or break) it; one
 * uses the real child process.
 */

let dir: string;
let repo: string;
let dbPath: string;
let open: (() => Promise<void>)[];

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
const write = (rel: string, content: string) => fs.writeFile(path.join(repo, rel), content);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-fresh-"));
  repo = path.join(dir, "repo");
  dbPath = path.join(dir, "index.db");
  open = [];
  await fs.mkdir(repo);
  await write("stock.ts", "export function sortStocks() {\n  return 'needle';\n}\n");
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "one");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of open) await close();
  await fs.rm(dir, { recursive: true, force: true });
});

type ServerOptions = Parameters<typeof createCodegraphServer>[0];

/** `indexRepo` counted; `before` runs first (to delay it or make it fail). */
function counted(before: () => Promise<void> = async () => undefined) {
  const counter = {
    runs: 0,
    reindex: async () => {
      counter.runs++;
      await before();
      return reindex(repo, { dbPath });
    },
  };
  return counter;
}

async function connect(options: Partial<ServerOptions>): Promise<{ client: Client; codegraph: CodegraphServer; logs: string[]; call: (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }> }> {
  const logs: string[] = [];
  const codegraph = await createCodegraphServer({ repo, dbPath, log: (m) => logs.push(m), ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await codegraph.server.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  open.push(async () => {
    await client.close();
    await codegraph.freshness?.idle();
    await codegraph.close();
  });
  return {
    client,
    codegraph,
    logs,
    call: async (name, args) => {
      const r = await client.callTool({ name, arguments: args });
      return { text: (r.content as { text: string }[]).map((c) => c.text).join("\n"), isError: r.isError === true };
    },
  };
}

/** Enough to finish on a slow machine, and a check on every call. */
const EVERY_CALL = { intervalMs: 0, waitMs: 30_000 };
const symbol = { symbol: "sortStocks" };

describe("índice siempre al día", () => {
  it("un repo sin índice se indexa en la primera llamada, y sin cambios no se reindexa", async () => {
    const counter = counted();
    const { client, call } = await connect({ autoIndex: { ...EVERY_CALL, reindex: counter.reindex } });
    expect(client.getInstructions()).toContain("the first tool call starts building it");
    for (let i = 0; i < 3; i++) {
      const r = await call("code_get_symbol", symbol);
      expect(r).toMatchObject({ isError: false });
      expect(r.text).toContain("stock.ts:1-3");
      expect(r.text).not.toContain("[Note");
    }
    expect(counter.runs).toBe(1);
  });

  it("después de editar, code_get_symbol y code_grep coinciden en las líneas; editar de nuevo también se ve", async () => {
    await indexRepo(repo, { dbPath });
    const counter = counted();
    const { call } = await connect({ autoIndex: { ...EVERY_CALL, reindex: counter.reindex } });
    for (const shift of [2, 5]) {
      await write("stock.ts", `${"// moved\n".repeat(shift)}export function sortStocks() {\n  return 'needle';\n}\n`);
      const definition = await call("code_get_symbol", symbol);
      expect(definition.text).toContain(`stock.ts:${shift + 1}-${shift + 3}`);
      expect(definition.text).not.toContain("changed since");
      expect((await call("code_grep", { pattern: "needle" })).text).toContain(`stock.ts:${shift + 2} [sortStocks]`);
    }
    expect(counter.runs).toBe(2);
  });

  it("un commit nuevo se ve sin reiniciar", async () => {
    await indexRepo(repo, { dbPath });
    const counter = counted();
    const { call, codegraph } = await connect({ autoIndex: { ...EVERY_CALL, reindex: counter.reindex } });
    await call("code_get_symbol", symbol);
    await write("order.ts", "export function allocate() {}\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "two");
    expect((await call("code_get_symbol", { symbol: "allocate" })).text).toContain("order.ts:1");
    expect((await codegraph.context.index()).commit).toBe(git("rev-parse", "HEAD").trim());
    expect(counter.runs).toBe(2);
  });

  it("10 llamadas en paralelo: un solo reindexado", async () => {
    const counter = counted();
    const { call } = await connect({ autoIndex: { ...EVERY_CALL, reindex: counter.reindex } });
    const results = await Promise.all(Array.from({ length: 10 }, () => call("code_get_symbol", symbol)));
    for (const r of results) expect(r.text).toContain("stock.ts:1-3");
    expect(counter.runs).toBe(1);
  });

  it("no comprueba más seguido que el intervalo", async () => {
    const counter = counted();
    const { call } = await connect({ autoIndex: { intervalMs: 60_000, waitMs: 30_000, reindex: counter.reindex } });
    await call("code_get_symbol", symbol);
    await write("stock.ts", "// moved\nexport function sortStocks() {}\n");
    expect((await call("code_get_symbol", symbol)).text).toContain("changed since"); // the tools' own warning
    expect(counter.runs).toBe(1);
  });

  it("un reindexado lento: responde con el índice anterior y una nota, y después con el nuevo", async () => {
    await indexRepo(repo, { dbPath });
    let release: () => void = () => undefined;
    let slow = false;
    const counter = counted(() => (slow ? new Promise((resolve) => (release = resolve)) : Promise.resolve()));
    const { call, codegraph } = await connect({ autoIndex: { intervalMs: 0, waitMs: 1500, reindex: counter.reindex } });
    await call("code_get_symbol", symbol);
    await codegraph.freshness!.idle();

    slow = true;
    await write("order.ts", "export function allocate() {}\n");
    const during = await call("code_get_symbol", symbol);
    expect(during.isError).toBe(false);
    expect(during.text).toContain("stock.ts:1-3");
    expect(during.text).toMatch(/\[Note: the index is being updated in the background.*\]$/);
    // The wait counts from the start of the re-index: the next call does not wait again.
    const started = performance.now();
    expect((await call("code_grep", { pattern: "needle" })).text).toContain("being updated");
    expect(performance.now() - started).toBeLessThan(1000);

    release();
    await codegraph.freshness!.idle();
    const after = await call("code_get_symbol", { symbol: "allocate" });
    expect(after.text).toContain("order.ts:1");
    expect(after.text).not.toContain("[Note");
    expect(counter.runs).toBe(2);
  });

  it("un error al reindexar no rompe la tool: avisa, lo registra y no insiste hasta otro cambio", async () => {
    await indexRepo(repo, { dbPath });
    let broken = true;
    const counter = counted(async () => {
      if (broken) throw new Error("disco lleno");
    });
    const { call, logs } = await connect({ autoIndex: { ...EVERY_CALL, reindex: counter.reindex } });
    for (let i = 0; i < 2; i++) {
      const r = await call("code_get_symbol", symbol);
      expect(r.isError).toBe(false);
      expect(r.text).toContain("stock.ts:1-3");
      expect(r.text).toContain("updating the index failed");
    }
    expect(counter.runs).toBe(1);
    expect(logs.join("\n")).toContain("disco lleno");
    broken = false;
    await write("stock.ts", "// moved\nexport function sortStocks() {}\n");
    const fixed = await call("code_get_symbol", symbol);
    expect(fixed.text).toContain("stock.ts:2");
    expect(fixed.text).not.toContain("[Note");
  });

  it("apagado se comporta como siempre: sin índice dice qué comando correr, y no ve los commits", async () => {
    const { client, call, codegraph } = await connect({ autoIndex: freshnessFromEnv({ CODEGRAPH_AUTO_INDEX: "off" }) });
    expect(codegraph.freshness).toBeNull();
    expect(client.getInstructions()).toContain("not indexed yet");
    expect(client.getInstructions()).not.toContain("being updated");
    const missing = await call("code_get_symbol", symbol);
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain(`pnpm codegraph index ${repo}`);
    await indexRepo(repo, { dbPath });
    expect((await call("code_get_symbol", symbol)).text).toContain("stock.ts:1-3");
    await write("stock.ts", "// moved\nexport function sortStocks() {}\n");
    expect((await call("code_get_symbol", symbol)).text).toContain("changed since");
  });

  it("sin git: no crea un índice, pero mantiene el que ya existe, con su propio intervalo", async () => {
    await fs.rm(path.join(repo, ".git"), { recursive: true, force: true });
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dir); // the temp directory may be inside a git repo (a versioned home)
    const counter = counted();
    const { call } = await connect({ autoIndex: { ...EVERY_CALL, noGitIntervalMs: 60_000, reindex: counter.reindex } });
    expect((await call("code_get_symbol", symbol)).text).toContain("pnpm codegraph index");
    expect(counter.runs).toBe(0);
    await indexRepo(repo, { dbPath });
    await write("stock.ts", "// moved\nexport function sortStocks() {}\n");
    expect((await call("code_get_symbol", symbol)).text).toContain("stock.ts:2");
    await call("code_get_symbol", symbol);
    expect(counter.runs).toBe(1);
  });

  it("una carpeta dentro de un repo git no se indexa sola; con índice, se mantiene", async () => {
    const inner = path.join(repo, "inner");
    await fs.mkdir(inner);
    await write("inner/a.ts", "export function a() {}\n");
    let runs = 0;
    const { call } = await connect({ repo: inner, autoIndex: { ...EVERY_CALL, reindex: () => (runs++, reindex(inner, { dbPath })) } });
    expect((await call("code_get_symbol", { symbol: "a" })).text).toContain("pnpm codegraph index");
    expect(runs).toBe(0);
    await indexRepo(inner, { dbPath });
    await write("inner/a.ts", "\nexport function a() {}\n");
    expect((await call("code_get_symbol", { symbol: "a" })).text).toContain("a.ts:2");
    expect(canCreateIndex(repo)).toBe(true);
    expect(canCreateIndex(os.homedir())).toBe(false);
  });

  it("la búsqueda semántica deja de ofrecerse cuando el índice cambia", async () => {
    const embedder = hashEmbedder({ dims: 64 });
    await indexRepo(repo, { dbPath });
    await embedRepo(repo, { dbPath, embedder });
    const { client, call } = await connect({ embedderFor: () => embedder, autoIndex: { ...EVERY_CALL, reindex: counted().reindex } });
    const names = async () => (await client.listTools()).tools.map((t) => t.name);
    expect(await names()).toContain("code_search_semantic");
    expect((await call("code_search_semantic", { query: "sort stocks" })).isError).toBe(false);
    await write("stock.ts", "// moved\nexport function sortStocks() {}\n");
    const r = await call("code_search_semantic", { query: "sort stocks" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("pnpm codegraph embed");
    expect(await names()).not.toContain("code_search_semantic");
  });

  it("con el proceso hijo de verdad: indexa, y un fallo del hijo llega como error", async () => {
    const { call, codegraph, logs } = await connect({ autoIndex: { intervalMs: 0, waitMs: 60_000 } });
    expect((await call("code_get_symbol", symbol)).text).toContain("stock.ts:1-3");
    await write("stock.ts", "// moved\nexport function sortStocks() {}\n");
    expect((await call("code_get_symbol", symbol)).text).toContain("stock.ts:2");
    await codegraph.freshness!.idle();
    expect(logs.filter((l) => l.startsWith("índice actualizado"))).toHaveLength(2);
    await expect(reindexInChild(path.join(dir, "nope"), { dbPath })).rejects.toThrow(/ENOENT/);
  }, 60_000);

  it("variables de entorno: valores por defecto y errores", () => {
    expect(freshnessFromEnv({})).toEqual({ intervalMs: 2000, waitMs: 3000 });
    expect(freshnessFromEnv({ CODEGRAPH_FRESH_INTERVAL_MS: "0", CODEGRAPH_FRESH_WAIT_MS: "500" })).toEqual({ intervalMs: 0, waitMs: 500 });
    expect(() => freshnessFromEnv({ CODEGRAPH_AUTO_INDEX: "si" })).toThrow(/on u off/);
    expect(() => freshnessFromEnv({ CODEGRAPH_FRESH_WAIT_MS: "3s" })).toThrow(/CODEGRAPH_FRESH_WAIT_MS/);
  });
});
