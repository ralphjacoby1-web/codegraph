import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolContext, indexRepo, openIndex, runTool } from "../../src/index.ts";
import { openDatabase, recoverReplacedDatabase } from "../../src/store/sqlite/driver.ts";
import { withWriteLock } from "../../src/store/sqlite/writeLock.ts";

let dir: string;
let repo: string;
let dbPath: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "codegraph-concurrent-"));
  repo = path.join(dir, "repo");
  dbPath = path.join(dir, "db", "index.db");
  await fsp.mkdir(repo);
  await fsp.writeFile(path.join(repo, "a.ts"), "export function one() { return 1; }\n");
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

const edit = () => fsp.writeFile(path.join(repo, "a.ts"), "\n\nexport function one() { return 1; }\nexport function two() { return 2; }\n");
/** What is next to the database besides itself. */
const leftovers = () => fs.readdirSync(path.dirname(dbPath)).filter((name) => name !== "index.db");

describe("indexar con el índice abierto", () => {
  it("el lector abierto sigue viendo su versión, uno nuevo ve la nueva, y no quedan restos", async () => {
    await indexRepo(repo, { dbPath });
    const old = await openIndex(repo, { dbPath });
    await edit();
    expect((await indexRepo(repo, { dbPath })).run.filesParsed).toBe(1);
    expect(await old.reader.symbolsByName("two")).toHaveLength(0);
    expect(await old.reader.symbolsByName("one")).toHaveLength(1);
    const fresh = await openIndex(repo, { dbPath });
    expect(await fresh.reader.symbolsByName("two")).toHaveLength(1);
    // Closing the old connection must not unregister this process: the new one is still open.
    await old.store.close();
    expect(fs.readdirSync(`${dbPath}.owners`)).toEqual([String(process.pid)]);
    await fresh.store.close();
    expect(leftovers()).toEqual([]);
  });

  it("dos indexados a la vez: el segundo espera y encuentra todo hecho", async () => {
    const [a, b] = await Promise.all([indexRepo(repo, { dbPath }), indexRepo(repo, { dbPath })]);
    expect([a.run.upToDate, b.run.upToDate].sort()).toEqual([false, true]);
    expect([a.upToDateSince, b.upToDateSince].filter((x) => x !== null)).toHaveLength(1);
    expect(leftovers()).toEqual([]);
  });

  it("si el proceso murió entre los dos renombres, la base vieja vuelve a su lugar", () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = openDatabase(dbPath);
    db.exec("CREATE TABLE t (id INTEGER)");
    db.close();
    fs.copyFileSync(dbPath, `${dbPath}.old-1-100`);
    fs.renameSync(dbPath, `${dbPath}.old-1-200`);
    recoverReplacedDatabase(dbPath);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(leftovers()).toEqual([]);
  });
});

describe("driver: dos procesos leyendo la misma base", () => {
  it("una colisión al tomar el lock se reintenta en vez de fallar", () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = openDatabase(dbPath);
    db.exec("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (7)");
    const mkdir = vi.spyOn(fs, "mkdirSync");
    try {
      // What Windows answers while the other process's lock directory is still being deleted.
      mkdir.mockImplementationOnce(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(db.get("SELECT id FROM t")).toEqual({ id: 7 });
      expect(mkdir).toHaveBeenCalledTimes(2);
    } finally {
      mkdir.mockRestore();
      db.close();
    }
  });
});

describe("withWriteLock", () => {
  it("toma el lock de un proceso muerto, espera al de uno vivo y avisa si no termina", async () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(`${dbPath}.writing`, "999999999");
    expect(await withWriteLock(dbPath, async (waited) => waited)).toBe(false);
    fs.writeFileSync(`${dbPath}.writing`, String(process.pid));
    await expect(withWriteLock(dbPath, async () => 1, { timeoutMs: 50, pollMs: 10 })).rejects.toThrow(/\.writing/);
  });

  it("se suelta aunque el trabajo falle", async () => {
    await expect(withWriteLock(dbPath, async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(fs.existsSync(`${dbPath}.writing`)).toBe(false);
  });
});

describe("ToolContext.refresh", () => {
  it("sin refresh se sigue leyendo el índice abierto; después, el nuevo", async () => {
    await indexRepo(repo, { dbPath });
    const ctx = createToolContext(repo, { dbPath });
    try {
      expect((await runTool(ctx, "code_get_symbol", { symbol: "one" })).text).toContain("a.ts:1");
      await edit();
      await indexRepo(repo, { dbPath });
      expect((await runTool(ctx, "code_find_symbol", { query: "two" })).text).toMatch(/no /i);
      await ctx.refresh();
      const r = await runTool(ctx, "code_get_symbol", { symbol: "two" });
      expect(r.text).toContain("a.ts:4");
      expect(r.text).not.toContain("changed since");
    } finally {
      await ctx.close();
    }
  });

  it("una llamada en curso termina con su índice, que se cierra recién después", async () => {
    await indexRepo(repo, { dbPath });
    const ctx = createToolContext(repo, { dbPath });
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let pinnedIndex!: Awaited<ReturnType<typeof ctx.index>>;
      const call = ctx.pin(async (pinned) => {
        pinnedIndex = await pinned.index();
        await gate;
        expect(await pinned.index()).toBe(pinnedIndex); // the same one, after the refresh
        return (await pinnedIndex.reader.symbolsByName("one")).length;
      });
      await ctx.files(); // the current index is open
      await ctx.refresh();
      expect(await ctx.index()).not.toBe(pinnedIndex);
      release();
      expect(await call).toBe(1);
      await expect(pinnedIndex.reader.symbolsByName("one")).rejects.toThrow(); // closed by now
      expect((await (await ctx.index()).reader.symbolsByName("one")).length).toBe(1);
    } finally {
      await ctx.close();
    }
  });
});
