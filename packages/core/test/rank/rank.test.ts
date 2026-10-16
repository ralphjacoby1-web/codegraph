import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  extractRepoReferences,
  graphEdgesFromReferences,
  indexRepo,
  openIndex,
  rankFromIndex,
  resolveFocus,
  type GraphEdge,
  type OpenedIndex,
} from "../../src/index.ts";
import { openSqliteStore } from "../../src/store/sqlite/store.ts";

// A small repo where `helper` is used everywhere, `onlyTopLevel` is used only from a script's top
// level, `lonely` is never used, and `bHelper` is used only by b.ts (the focus of one test).
const FILES: Record<string, string> = {
  "src/core.ts": [
    "export function helper(x: number) { return x + 1; }",
    "export class Thing { run() { return helper(1); } }",
    "",
  ].join("\n"),
  "src/a.ts": 'import { helper, Thing } from "./core";\nexport function a() { return helper(2) + new Thing().run(); }\n',
  "src/c.ts": 'import { helper } from "./core";\nexport function c() { return helper(3); }\n',
  "src/d.ts": 'import { helper } from "./core";\nexport function d() { return helper(4); }\n',
  "src/b.ts": 'import { bHelper } from "./bdeps";\nexport function bOnly() { return bHelper(); }\n',
  "src/bdeps.ts": "export function bHelper() { return 42; }\n",
  "src/util.ts": "export function onlyTopLevel() { return 0; }\n",
  "src/lonely.ts": "export function lonely() { return 0; }\n",
  "scripts/run.ts": 'import { onlyTopLevel } from "../src/util";\nonlyTopLevel();\nonlyTopLevel();\n',
};

let repoDir: string;
let dbDir: string;
let index: OpenedIndex;

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-rank-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-rank-db-"));
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(repoDir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  await indexRepo(repoDir, { dbPath: path.join(dbDir, "index.db") });
  index = await openIndex(repoDir, { dbPath: path.join(dbDir, "index.db") });
});

afterAll(async () => {
  await index.store.close();
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(dbDir, { recursive: true, force: true });
});

const key = (e: GraphEdge) => `${e.fromKind}|${e.from}|${e.to}|${e.kind}|${e.strategy}|${e.count}`;

describe("rank de punta a punta", () => {
  it("las aristas agregadas en memoria (al indexar) coinciden con las del índice", async () => {
    const memory = graphEdgesFromReferences((await extractRepoReferences(repoDir)).references);
    expect(memory.symbolEdges.map(key).sort()).toEqual((await index.reader.symbolGraph()).map(key).sort());
    expect(memory.fileEdges.map(key).sort()).toEqual((await index.reader.fileGraph()).map(key).sort());
  });

  it("lo más usado queda arriba; lo que nadie usa, abajo", async () => {
    const report = await rankFromIndex(index.reader, { top: 100 });
    const position = (id: string) => report.entries.find((e) => e.id === id)?.position ?? Infinity;
    expect(report.entries[0]?.id).toBe("src/core.ts#helper:function");
    expect(position("src/core.ts#helper:function")).toBeLessThan(position("src/lonely.ts#lonely:function"));
    const scores = report.entries.map((e) => e.score);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
  });

  it("las referencias desde el nivel superior de un archivo cuentan", async () => {
    const report = await rankFromIndex(index.reader, { top: 100 });
    const score = (id: string) => report.entries.find((e) => e.id === id)?.score ?? 0;
    expect(report.entries.some((e) => e.id === "file:scripts/run.ts" && e.nodeKind === "file")).toBe(true);
    expect(score("src/util.ts#onlyTopLevel:function")).toBeGreaterThan(score("src/lonely.ts#lonely:function"));
  });

  it("el ranking de archivos pone primero al archivo del que más dependen", async () => {
    const report = await rankFromIndex(index.reader, { graph: "file", top: 3 });
    expect(report.entries[0]?.id).toBe("src/core.ts");
  });

  it("el foco sube a sus vecinos en el grafo, no solo a sí mismo", async () => {
    const focus = [await resolveFocus(index.reader, "src/b.ts")];
    expect(focus).toEqual([{ kind: "file", id: "src/b.ts" }]);
    const global = await rankFromIndex(index.reader, { top: 100 });
    const personalized = await rankFromIndex(index.reader, { top: 100, focus });
    const find = (r: typeof global, id: string) => r.entries.find((e) => e.id === id);
    const neighbor = "src/bdeps.ts#bHelper:function";
    expect(find(personalized, neighbor)?.isFocus).toBe(false);
    // The neighbor of the focus gains score; something far from the focus loses it.
    const far = "src/core.ts#helper:function";
    expect(find(personalized, neighbor)?.score).toBeGreaterThan(find(global, neighbor)?.score ?? 1);
    expect(find(personalized, far)?.score).toBeLessThan(find(global, far)?.score ?? 0);
    expect(find(personalized, neighbor)?.globalPosition).toBe(find(global, neighbor)?.position);
    expect(personalized.entries.reduce((s, e) => s + e.score, 0)).toBeCloseTo(1, 9);
  });

  it("excludeFocus deja afuera los nodos del foco y numera entre el resto", async () => {
    const focus = [await resolveFocus(index.reader, "src/b.ts")];
    const report = await rankFromIndex(index.reader, { top: 100, focus, excludeFocus: true });
    expect(report.entries.some((e) => e.isFocus || e.id.startsWith("src/b.ts#"))).toBe(false);
    expect(report.entries.map((e) => e.position)).toEqual(report.entries.map((_, i) => i + 1));
  });

  it("un foco por nombre calificado resuelve al símbolo; uno inexistente da error", async () => {
    expect(await resolveFocus(index.reader, "Thing.run")).toEqual({ kind: "symbol", id: "src/core.ts#Thing.run:method" });
    await expect(resolveFocus(index.reader, "noExiste")).rejects.toThrow(/no es un archivo ni un símbolo/);
  });

  it("un ranking guardado con otra versión pide reindexar, e index recalcula solo el ranking", async () => {
    const dbPath = path.join(dbDir, "index.db");
    await index.store.close();
    const store = openSqliteStore(dbPath, { mode: "write" });
    const run = (await store.runs(index.repo.repoId, 1))[0];
    await store.replaceRank(index.repo.repoId, index.commit, { version: "viejo", scores: [], edges: [] }, run!);
    await store.close();

    index = await openIndex(repoDir, { dbPath });
    await expect(rankFromIndex(index.reader)).rejects.toThrow(/codegraph index/);
    await index.store.close();

    const result = await indexRepo(repoDir, { dbPath });
    expect(result).toMatchObject({ rankOnly: true, run: { filesParsed: 0 } });
    index = await openIndex(repoDir, { dbPath });
    expect((await rankFromIndex(index.reader, { top: 1 })).entries[0]?.id).toBe("src/core.ts#helper:function");
  });
});
