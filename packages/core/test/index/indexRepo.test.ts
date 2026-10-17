import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  extractRepoReferences,
  IndexNotFoundError,
  indexRepo,
  openIndex,
  RESOLVER_VERSION,
  type CodeSymbol,
  type ResolvedReference,
} from "../../src/index.ts";
import { openSqliteStore } from "../../src/store/sqlite/store.ts";

const FILES: Record<string, string> = {
  "src/math.ts": "export function add(a: number, b: number) { return a + b; }\nexport const PI = 3.14;\n",
  "src/app.ts": 'import { add, PI } from "./math";\nexport function area(r: number) { return add(PI, r); }\n',
  "src/extra.ts": "export function extra() { return 1; }\n",
  "src/leaf.ts": "export class Leaf { grow() { return 2; } }\n",
  "README.md": "# fixture\n",
};

let repoDir: string;
let dbDir: string;
let dbPath: string;

async function write(rel: string, content: string): Promise<void> {
  const abs = path.join(repoDir, ...rel.split("/"));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
}

/** Canonical form for order-independent comparison. */
const sortById = (symbols: CodeSymbol[]) => [...symbols].sort((a, b) => a.id.localeCompare(b.id));
const refKey = (r: ResolvedReference) => `${r.path}:${r.range.startIndex}:${r.kind}:${r.name}`;
const sortRefs = (refs: ResolvedReference[]) => [...refs].sort((a, b) => refKey(a).localeCompare(refKey(b)));

beforeEach(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-index-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-index-db-"));
  dbPath = path.join(dbDir, "index.db");
  for (const [rel, content] of Object.entries(FILES)) await write(rel, content);
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
});

afterEach(async () => {
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(dbDir, { recursive: true, force: true });
});

describe("indexRepo", () => {
  it("lo leído del store coincide con el cálculo en memoria", async () => {
    const result = await indexRepo(repoDir, { dbPath });
    expect(result.commit).toBe(git("rev-parse", "HEAD"));
    expect(result.run).toMatchObject({ filesNew: 5, filesParsed: 5, upToDate: false });

    const memory = await extractRepoReferences(repoDir);
    const { reader, store } = await openIndex(repoDir, { dbPath });
    try {
      expect(sortById(await reader.allSymbols())).toEqual(sortById(memory.symbols.flatMap((f) => f.symbols)));
      expect(sortRefs(await reader.allReferences())).toEqual(sortRefs(memory.references));
      // A few read paths of the interface.
      expect((await reader.symbolsByName("ad", { prefix: true })).map((s) => s.id)).toEqual(["src/math.ts#add:function"]);
      expect((await reader.referencesTo("src/math.ts#add:function")).map((r) => r.path)).toEqual(["src/app.ts", "src/app.ts"]);
      expect((await reader.symbolsInFile("src/leaf.ts")).map((s) => s.qualifiedName)).toEqual(["Leaf", "Leaf.grow"]);
      expect(await reader.fileGraph()).toContainEqual(
        expect.objectContaining({ from: "src/app.ts", to: "src/math.ts", kind: "call", strategy: "import", count: 1 }),
      );
    } finally {
      await store.close();
    }
  });

  it("segunda corrida sin cambios: cero archivos parseados", async () => {
    await indexRepo(repoDir, { dbPath });
    const second = await indexRepo(repoDir, { dbPath });
    expect(second.run).toMatchObject({ upToDate: true, filesParsed: 0, filesUnchanged: 5, filesChanged: 0 });
  });

  it("modificar un archivo: solo ese se parsea, y se actualizan las referencias de quien lo importa", async () => {
    await indexRepo(repoDir, { dbPath });
    await write("src/math.ts", "export const PI = 3.14;\n"); // `add` is gone
    const second = await indexRepo(repoDir, { dbPath });
    expect(second.dirty).toBe(true);
    expect(second.run).toMatchObject({ filesChanged: 1, filesUnchanged: 4, filesParsed: 1 });

    const { reader, store } = await openIndex(repoDir, { dbPath });
    try {
      // app.ts was NOT parsed again, but its reference to `add` was re-resolved.
      const call = (await reader.referencesInFile("src/app.ts")).find((r) => r.name === "add" && r.kind === "call");
      expect(call).toMatchObject({ targetId: null, targetPath: "src/math.ts", reason: "export-not-found" });
      expect(await reader.symbol("src/math.ts#add:function")).toBeNull();
    } finally {
      await store.close();
    }
  });

  it("deshacer un cambio sale del caché (la extracción vieja se conserva un tiempo)", async () => {
    await indexRepo(repoDir, { dbPath });
    const original = FILES["src/math.ts"] as string;
    await write("src/math.ts", `${original}// edit\n`);
    expect((await indexRepo(repoDir, { dbPath })).run.filesParsed).toBe(1);
    await write("src/math.ts", original);
    expect((await indexRepo(repoDir, { dbPath })).run).toMatchObject({ filesChanged: 1, filesParsed: 0 });
  });

  it("borrar y renombrar: desaparecen del snapshot; el renombrado sale del caché", async () => {
    await indexRepo(repoDir, { dbPath });
    await fs.rm(path.join(repoDir, "src", "extra.ts"));
    await fs.rename(path.join(repoDir, "src", "leaf.ts"), path.join(repoDir, "src", "moved.ts"));
    const second = await indexRepo(repoDir, { dbPath });
    expect(second.run).toMatchObject({ filesDeleted: 2, filesNew: 1, filesParsed: 0 });

    const { reader, store } = await openIndex(repoDir, { dbPath });
    try {
      const paths = (await reader.files()).map((f) => f.path);
      expect(paths).not.toContain("src/extra.ts");
      expect(paths).not.toContain("src/leaf.ts");
      expect(await reader.symbol("src/extra.ts#extra:function")).toBeNull();
      expect(await reader.symbol("src/leaf.ts#Leaf:class")).toBeNull();
      // Same content, new path: ids are rebuilt with the new path.
      expect((await reader.symbolsInFile("src/moved.ts")).map((s) => s.id)).toEqual([
        "src/moved.ts#Leaf:class",
        "src/moved.ts#Leaf.grow:method",
      ]);
    } finally {
      await store.close();
    }
  });

  it("cambiar la versión del extractor fuerza reextraer todo", async () => {
    await indexRepo(repoDir, { dbPath, extractorVersion: "test-1" });
    const again = await indexRepo(repoDir, { dbPath, extractorVersion: "test-2" });
    expect(again.run).toMatchObject({ upToDate: false, filesParsed: 5, filesUnchanged: 5 });
    const rebuilt = await indexRepo(repoDir, { dbPath, extractorVersion: "test-2", rebuild: true });
    expect(rebuilt.run.filesParsed).toBe(5);
  });

  it("un commit nuevo crea otro snapshot; la retención borra los viejos", async () => {
    await indexRepo(repoDir, { dbPath });
    await write("src/extra.ts", "export function extra() { return 2; }\n");
    git("commit", "--quiet", "-am", "second");
    const second = await indexRepo(repoDir, { dbPath, keepSnapshots: 1 });
    expect(second.run).toMatchObject({ filesChanged: 1, filesParsed: 1 });

    const store = openSqliteStore(dbPath, { mode: "read" });
    try {
      expect((await store.listSnapshots(second.repo.repoId)).map((s) => s.commit)).toEqual([second.commit]);
    } finally {
      await store.close();
    }
  });

  it("leer un commit no indexado da un error claro", async () => {
    await indexRepo(repoDir, { dbPath });
    const attempt = openIndex(repoDir, { dbPath, commit: "0000000000000000000000000000000000000000" });
    await expect(attempt).rejects.toBeInstanceOf(IndexNotFoundError);
    await expect(attempt).rejects.toThrow(/codegraph index/);
  });

  it("una escritura que falla a la mitad no deja el índice inconsistente", async () => {
    const first = await indexRepo(repoDir, { dbPath });
    const before = await openIndex(repoDir, { dbPath });
    const symbols = await before.reader.allSymbols();
    const references = await before.reader.allReferences();
    await before.store.close();

    // A write that violates the primary key halfway through (a duplicated symbol id).
    const store = openSqliteStore(dbPath, { mode: "write" });
    try {
      const write = store.writeSnapshot({
        repo: first.repo,
        commit: first.commit,
        dirty: false,
        extractorVersion: first.run.extractorVersion,
        resolverVersion: RESOLVER_VERSION,
        files: [],
        symbols: [...symbols, symbols[0] as CodeSymbol],
        references,
        newExtractions: [],
        rank: { version: "test", scores: [], edges: [] },
        run: first.run,
        keepSnapshots: 5,
      });
      await expect(write).rejects.toThrow(/UNIQUE/);
    } finally {
      await store.close();
    }

    const after = await openIndex(repoDir, { dbPath });
    try {
      expect(after.reader.info).toMatchObject({ fileCount: 5, symbolCount: symbols.length, referenceCount: references.length });
      expect(sortById(await after.reader.allSymbols())).toEqual(sortById(symbols));
    } finally {
      await after.store.close();
    }
  });
});

describe("indexRepo ante fallas reales", () => {
  it("un proceso que muere en medio de la escritura del snapshot no daña el índice", async () => {
    const first = await indexRepo(repoDir, { dbPath });
    const before = await openIndex(repoDir, { dbPath });
    const snapshot = {
      symbols: sortById(await before.reader.allSymbols()),
      references: sortRefs(await before.reader.allReferences()),
      files: await before.reader.files(),
    };
    await before.store.close();

    // A child process starts a real snapshot write and dies right after inserting the symbols.
    const writeJson = path.join(dbDir, "write.json");
    await fs.writeFile(
      writeJson,
      JSON.stringify({ ...snapshot, repo: first.repo, commit: first.commit, dirty: false,
        extractorVersion: first.run.extractorVersion, newExtractions: [], run: first.run, keepSnapshots: 5,
        rank: { version: "test", scores: [], edges: [] } }),
    );
    const storeModule = pathToFileURL(path.resolve(__dirname, "../../src/store/sqlite/store.ts")).href;
    const script = path.join(dbDir, "crash.mts");
    await fs.writeFile(
      script,
      [
        'import fs from "node:fs";',
        `import { openSqliteStore } from ${JSON.stringify(storeModule)};`,
        `const write = JSON.parse(fs.readFileSync(${JSON.stringify(writeJson)}, "utf8"));`,
        `const store = openSqliteStore(${JSON.stringify(dbPath)}, {`,
        '  mode: "write",',
        '  testHooks: { afterInsert: (table) => { if (table === "symbols") process.exit(1); } },',
        "});",
        "await store.writeSnapshot(write);",
      ].join("\n"),
    );
    let exitCode = 0;
    try {
      execFileSync(process.execPath, ["--import", "tsx", script], { cwd: path.resolve(__dirname, "../.."), stdio: "pipe" });
    } catch (err) {
      exitCode = (err as { status: number }).status;
    }
    expect(exitCode).toBe(1);

    // The index still holds the previous snapshot, intact.
    const after = await openIndex(repoDir, { dbPath });
    try {
      expect(sortById(await after.reader.allSymbols())).toEqual(snapshot.symbols);
      expect(sortRefs(await after.reader.allReferences())).toEqual(snapshot.references);
    } finally {
      await after.store.close();
    }
    // The next run cleans up the half-written copy and finds the index up to date.
    expect((await indexRepo(repoDir, { dbPath })).run.upToDate).toBe(true);
    await expect(fs.access(`${dbPath}.tmp`)).rejects.toThrow();
  });

  it("una base dañada se borra y se reconstruye", async () => {
    await fs.writeFile(dbPath, "esto no es una base SQLite ".repeat(400));
    const result = await indexRepo(repoDir, { dbPath });
    expect(result.recoveredFromCorruption).toBe(true);
    expect(result.run.filesParsed).toBe(5);
    expect((await indexRepo(repoDir, { dbPath })).run.upToDate).toBe(true);
  });
});

describe("indexRepo sin git", () => {
  // git looks for a `.git` folder in every parent directory: if the temp dir lives inside another
  // repo (e.g. a home folder under git), it would "belong" to it. GIT_CEILING_DIRECTORIES stops
  // that search at the temp dir, so the fixture really is outside any repo.
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  beforeEach(() => {
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(repoDir);
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  });

  it("un directorio que no es repo git se indexa con commit vacío", async () => {
    await fs.rm(path.join(repoDir, ".git"), { recursive: true, force: true });
    const first = await indexRepo(repoDir, { dbPath });
    expect(first).toMatchObject({ commit: "", dirty: false });
    expect(first.run.filesParsed).toBe(5);
    expect((await indexRepo(repoDir, { dbPath })).run.upToDate).toBe(true);

    const { reader, store } = await openIndex(repoDir, { dbPath });
    try {
      expect(reader.info.commit).toBe("");
      expect(reader.info.symbolCount).toBeGreaterThan(0);
    } finally {
      await store.close();
    }
  });
});
