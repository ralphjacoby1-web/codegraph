import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getEncoding } from "js-tiktoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approxTokens,
  buildRepoMap,
  IndexNotFoundError,
  indexRepo,
  mapCandidates,
  openIndex,
  resolveFocus,
  type OpenedIndex,
  type RepoMap,
  type RepoMapOptions,
} from "../../src/index.ts";
import { openSqliteStore } from "../../src/store/sqlite/store.ts";

// `helper` is used everywhere; `Units.convert` is called a lot but its class only imported (so the
// method ranks above its class); `bHelper` is used only from b.ts (the focus of one test);
// `src/store/` has a sibling that shares its prefix (`src/storefront.ts`); test/ has a helper used
// by every test, which ranks high but should not lead the map.
const caller = (name: string) =>
  [
    'import { helper } from "./core";',
    'import { Units } from "./units";',
    "helper(0);",
    `/** Entry point ${name}. */`,
    `export function ${name}() { return Units.convert(helper(1)) + Units.convert(2); }`,
    "",
  ].join("\n");
const testFile = (name: string) =>
  `import { makeFixture } from "./helpers";\nimport { ${name} } from "../src/${name}";\nmakeFixture(); makeFixture(); ${name}();\n`;

const FILES: Record<string, string> = {
  "src/core.ts": [
    "/** Adds one. */",
    "export function helper(x: number) { return x + 1; }",
    "function internalOnly() { return helper(0); }",
    "export const LIMIT = 10;",
    "const hidden = 3;",
    "export function useHidden() { return internalOnly() + hidden; }",
    "",
  ].join("\n"),
  "src/units.ts": [
    "/** Unit conversions. */",
    "export class Units {",
    "  /** Converts a value. */",
    "  static convert(x: number): number { return x * 2; }",
    "  static unused(): void {}",
    "}",
    "",
  ].join("\n"),
  "src/a.ts": caller("a"),
  "src/c.ts": caller("c"),
  "src/d.ts": caller("d"),
  "src/b.ts": 'import { bHelper } from "./bdeps";\nexport function bOnly() { return bHelper(); }\n',
  "src/bdeps.ts": "export function bHelper() { return 42; }\n",
  "src/lonely.ts": "export function lonely() { return 0; }\n",
  "src/store/db.ts": 'import { helper } from "../core";\nexport class Db {\n  query(sql: string) { return helper(sql.length); }\n}\n',
  "src/store/rows.ts": 'import { Db } from "./db";\nexport function readRows(db: Db) { return db.query("x"); }\n',
  "src/storefront.ts": "export function storefront() { return 1; }\n",
  "test/helpers.ts": "export function makeFixture() { return 1; }\n",
  "test/a.test.ts": testFile("a"),
  "test/c.test.ts": testFile("c"),
  "test/d.test.ts": testFile("d"),
};

let repoDir: string;
let dbDir: string;
let dbPath: string;
let index: OpenedIndex;

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-map-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-map-db-"));
  dbPath = path.join(dbDir, "index.db");
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(repoDir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  await indexRepo(repoDir, { dbPath });
  index = await openIndex(repoDir, { dbPath });
});

afterAll(async () => {
  await index.store.close();
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(dbDir, { recursive: true, force: true });
});

const map = (options: RepoMapOptions = {}) => buildRepoMap(index.reader, options);
/** Ids of every line of the map (chosen or context). */
const shownIds = (m: RepoMap) => m.files.flatMap((f) => f.symbols.map((s) => s.id));
const chosenIds = (m: RepoMap) => m.files.flatMap((f) => f.symbols.filter((s) => s.reason === "rank").map((s) => s.id));
/** A budget big enough for the whole fixture. */
const HUGE = 100_000;

describe("buildRepoMap: presupuesto y monotonía", () => {
  const budgets = [0, 1, 5, 12, 20, 40, 64, 100, 150, 256, 512, 1024, HUGE];

  it("nunca pasa el presupuesto (de 0 a uno más grande que el repo)", async () => {
    for (const tokens of budgets) {
      const m = await map({ tokens });
      expect(approxTokens(m.text), `presupuesto ${tokens}`).toBeLessThanOrEqual(tokens);
      expect(m.stats.tokens).toBe(approxTokens(m.text));
    }
    const all = await map({ tokens: HUGE });
    expect(all.stats.truncated).toBe(false);
    expect(all.stats.symbolCount).toBeGreaterThan(10);
    expect((await map({ tokens: 0 })).text).toBe("");
  });

  it("con un tokenizer real inyectado (cl100k) tampoco lo pasa", async () => {
    const encoding = getEncoding("cl100k_base");
    const countTokens = (text: string) => encoding.encode(text).length;
    for (const tokens of [20, 64, 150, 256]) {
      const m = await map({ tokens, countTokens });
      expect(countTokens(m.text)).toBeLessThanOrEqual(tokens);
    }
  });

  it("con un contador no subaditivo, la red de seguridad igual respeta el presupuesto", async () => {
    // Superlinear: counting the whole text gives more than the sum of its lines.
    const countTokens = (text: string) => Math.ceil(text.length ** 1.3 / 10);
    for (const tokens of [10, 50, 200]) {
      const m = await map({ tokens, countTokens });
      expect(countTokens(m.text)).toBeLessThanOrEqual(tokens);
    }
  });

  it("monotonía: con más presupuesto incluye todo lo que incluía con menos (512 ⊂ 1024 y cada paso)", async () => {
    const maps = await Promise.all(budgets.map((tokens) => map({ tokens })));
    for (let i = 1; i < maps.length; i++) {
      const [small, big] = [maps[i - 1]!, maps[i]!];
      expect(shownIds(big), `${budgets[i - 1]} ⊂ ${budgets[i]}`).toEqual(expect.arrayContaining(shownIds(small)));
      expect(chosenIds(big)).toEqual(expect.arrayContaining(chosenIds(small)));
    }
    const [m512, m1024] = await Promise.all([map({ tokens: 512 }), map({ tokens: 1024 })]);
    expect(shownIds(m1024)).toEqual(expect.arrayContaining(shownIds(m512)));
  });

  it("la fusión perezosa da la misma secuencia con cualquier tamaño de página, ordenada por score del mapa", async () => {
    const sequence = async (pageSize: number) => {
      const out: { id: string; mapScore: number }[] = [];
      for await (const c of mapCandidates(index.reader, { focus: [], path: null, tests: "down", pageSize })) {
        out.push({ id: c.symbol.id, mapScore: c.mapScore });
      }
      return out;
    };
    const whole = await sequence(10_000);
    expect(whole.length).toBeGreaterThan(10);
    expect(whole.map((c) => c.mapScore)).toEqual([...whole.map((c) => c.mapScore)].sort((x, y) => y - x));
    for (const pageSize of [1, 2, 3, 7]) expect(await sequence(pageSize), `páginas de ${pageSize}`).toEqual(whole);
  });

  it("determinista: mismo índice y opciones, mismo mapa", async () => {
    const strip = (m: RepoMap) => ({ ...m, stats: { ...m.stats, ms: 0 } });
    expect(strip(await map({ tokens: 150 }))).toEqual(strip(await map({ tokens: 150 })));
    const focus = [await resolveFocus(index.reader, "src/b.ts")];
    expect(strip(await map({ tokens: 150, focus }))).toEqual(strip(await map({ tokens: 150, focus })));
  });
});

describe("buildRepoMap: contenido", () => {
  it("un método elegido sin su clase lleva la cabecera de la clase como contexto", async () => {
    // Units.convert ranks above its class. Once the class is shown as context, choosing it later
    // costs nothing, so it only stays "context" if something that does not fit comes in between:
    // with tests included, makeFixture (a new file) sits between the two.
    let seen = false;
    for (let tokens = 1; tokens <= 120; tokens++) {
      const units = (await map({ tokens, tests: "include" })).files.find((f) => f.path === "src/units.ts");
      const convert = units?.symbols.find((s) => s.qualifiedName === "Units.convert");
      if (!units || !convert) continue;
      expect(units.symbols[0]).toMatchObject({ qualifiedName: "Units", depth: 0 });
      expect(convert.depth).toBe(1);
      if (units.symbols[0]?.reason === "context") seen = true;
    }
    expect(seen).toBe(true);
    // And always: every member in the map has its container in the map too.
    const all = await map({ tokens: HUGE });
    for (const file of all.files) {
      for (const s of file.symbols.filter((x) => x.depth > 0)) {
        expect(file.symbols.some((c) => c.depth === s.depth - 1 && c.line <= s.line)).toBe(true);
      }
    }
  });

  it("orden: archivos por importancia (su mejor símbolo), símbolos por línea dentro del archivo", async () => {
    const m = await map({ tokens: HUGE });
    const firstOrder = m.files.map((f) => Math.min(...f.symbols.map((s) => s.order ?? Infinity)));
    expect(firstOrder).toEqual([...firstOrder].sort((x, y) => x - y));
    for (const file of m.files) {
      const lines = file.symbols.map((s) => s.line);
      expect(lines).toEqual([...lines].sort((x, y) => x - y));
    }
    // The order symbols were chosen in follows the map score, best first.
    const scores = m.files.flatMap((f) => f.symbols).filter((s) => s.order !== null).sort((x, y) => x.order! - y.order!).map((s) => s.mapScore!);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
    expect(m.files[0]?.path).toBe("src/core.ts");
  });

  it("lo no exportado baja (×0,5), las constantes privadas no entran y los tests van al final", async () => {
    const m = await map({ tokens: HUGE });
    const symbols = m.files.flatMap((f) => f.symbols);
    const find = (name: string) => symbols.find((s) => s.qualifiedName === name);
    expect(find("internalOnly")?.mapScore).toBeCloseTo((find("internalOnly")?.score ?? 0) * 0.5, 12);
    expect(find("hidden")).toBeUndefined();
    expect(find("LIMIT")).toBeDefined();
    // makeFixture is used by every test, but goes down (×0.2) below the real code it would beat.
    const raw = await map({ tokens: HUGE, tests: "include" });
    const orderOf = (x: RepoMap, name: string) => x.files.flatMap((f) => f.symbols).find((s) => s.qualifiedName === name)?.order ?? Infinity;
    expect(orderOf(m, "makeFixture")).toBeGreaterThan(orderOf(raw, "makeFixture"));
    expect((await map({ tokens: HUGE, tests: "exclude" })).files.some((f) => f.path.startsWith("test/"))).toBe(false);
  });

  it("foco: los archivos del foco no aparecen y sube lo conectado", async () => {
    const focus = [await resolveFocus(index.reader, "src/b.ts")];
    const [global, focused] = await Promise.all([map({ tokens: HUGE }), map({ tokens: HUGE, focus })]);
    expect(focused.files.some((f) => f.path === "src/b.ts")).toBe(false);
    expect(focused.stats).toMatchObject({ personalized: true, focus });
    const orderOf = (x: RepoMap, name: string) => x.files.flatMap((f) => f.symbols).find((s) => s.qualifiedName === name)?.order ?? Infinity;
    expect(orderOf(focused, "bHelper")).toBeLessThan(orderOf(global, "bHelper"));
    expect(orderOf(focused, "bHelper")).toBe(1);
  });

  it("--path: solo lo que está bajo el directorio (no los hermanos con el mismo prefijo)", async () => {
    const m = await map({ tokens: HUGE, path: "src/store/" });
    expect(m.files.map((f) => f.path).sort()).toEqual(["src/store/db.ts", "src/store/rows.ts"]);
    expect(m.stats.path).toBe("src/store");
    expect((await map({ tokens: HUGE, path: "src\\store" })).text).toBe(m.text);
    expect((await map({ tokens: HUGE, path: "no/existe" })).files).toEqual([]);
    const focus = [await resolveFocus(index.reader, "src/store/rows.ts")];
    expect((await map({ tokens: HUGE, path: "src/store", focus })).files.map((f) => f.path)).toEqual(["src/store/db.ts"]);
  });

  it("--docs agrega la primera oración de la documentación y cuesta más", async () => {
    const [plain, docs] = await Promise.all([map({ tokens: HUGE }), map({ tokens: HUGE, docs: true })]);
    expect(docs.text).toContain("» Adds one.");
    expect(plain.text).not.toContain("»");
    expect(docs.stats.tokens).toBeGreaterThan(plain.stats.tokens);
  });

  it("la aproximación sobreestima a los tokenizers reales (el mapa entra en el presupuesto real)", async () => {
    const m = await map({ tokens: HUGE, docs: true });
    for (const name of ["cl100k_base", "o200k_base"] as const) {
      expect(getEncoding(name).encode(m.text).length, name).toBeLessThanOrEqual(approxTokens(m.text));
    }
  });
});

describe("buildRepoMap: errores", () => {
  it("un repo sin indexar da IndexNotFoundError (el mapa nunca indexa)", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-map-empty-"));
    try {
      await fs.writeFile(path.join(empty, "a.ts"), "export const a = 1;\n");
      await expect(openIndex(empty, { dbPath: path.join(dbDir, "otro.db") })).rejects.toBeInstanceOf(IndexNotFoundError);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  });

  it("un ranking de otra versión pide reindexar", async () => {
    await index.store.close();
    const store = openSqliteStore(dbPath, { mode: "write" });
    const run = (await store.runs(index.repo.repoId, 1))[0];
    await store.replaceRank(index.repo.repoId, index.commit, { version: "viejo", scores: [], edges: [] }, run!);
    await store.close();
    index = await openIndex(repoDir, { dbPath });
    await expect(map()).rejects.toThrow(/codegraph index/);
    // Leave the index as the other tests expect it.
    await index.store.close();
    await indexRepo(repoDir, { dbPath });
    index = await openIndex(repoDir, { dbPath });
  });

  it("un presupuesto inválido da error", async () => {
    await expect(map({ tokens: -1 })).rejects.toThrow(/entero >= 0/);
    await expect(map({ tokens: 1.5 })).rejects.toThrow(/entero >= 0/);
  });
});
