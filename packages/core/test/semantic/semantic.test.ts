import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ALL_TOOLS,
  chunkFile,
  chunkSkipReason,
  createToolContext,
  embedRepo,
  ftsQuery,
  indexRepo,
  nearest,
  normalize,
  openIndex,
  openSemanticIndex,
  reciprocalRankFusion,
  runTool,
  SemanticIndexNotFoundError,
  splitIdentifier,
  TOOLS,
  type CodeSymbol,
  type EmbedBatch,
  type EmbeddingProvider,
} from "../../src/index.ts";

/**
 * A fake embedding model (no network): every word adds 1 to a dimension picked by hashing it.
 * Texts that share words land close, which is all these tests need. `texts` counts what was
 * embedded, to check the cache.
 */
function fakeEmbedder(id = "fake:hash@64"): EmbeddingProvider & { texts: number } {
  const provider = {
    id,
    maxBatch: 4,
    pricePerMillionTokens: 0,
    texts: 0,
    async embed(texts: readonly string[]): Promise<EmbedBatch> {
      provider.texts += texts.length;
      return {
        vectors: texts.map((t) => {
          const v = new Float32Array(64);
          for (const w of t.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]+/g) ?? []) {
            const h = createHash("md5").update(w).digest().readUInt32LE(0) % 64;
            v[h] = (v[h] as number) + 1;
          }
          return v;
        }),
        tokens: null,
      };
    },
  };
  return provider;
}

function sym(partial: Partial<CodeSymbol> & Pick<CodeSymbol, "name" | "kind">, start: number, end: number): CodeSymbol {
  const range = { start: { line: start, column: 0 }, end: { line: end + 1, column: 0 }, startIndex: 0, endIndex: 0 };
  return {
    id: `f.py#${partial.qualifiedName ?? partial.name}:${partial.kind}`,
    qualifiedName: partial.name,
    path: "f.py",
    language: "python",
    range,
    nameRange: range,
    containerId: null,
    signature: `def ${partial.name}()`,
    exported: true,
    doc: null,
    ...partial,
  } as CodeSymbol;
}

describe("chunkFile", () => {
  const lines = [
    "import os", //                                   1
    "TIMEOUT = 30", //                                2
    "class Warehouse:", //                            3
    '    """Where stock lives."""', //                4
    "    name = 'x'", //                              5
    "    def allocate(self):", //                     6
    "        return sort_stocks()", //                7
    "", //                                            8
    "def sort_stocks():", //                          9
    "    return []", //                               10
  ];
  const symbols = [
    sym({ name: "Warehouse", kind: "class" }, 3, 7),
    sym({ name: "name", qualifiedName: "Warehouse.name", kind: "field" }, 5, 5),
    sym({ name: "allocate", qualifiedName: "Warehouse.allocate", kind: "method" }, 6, 7),
    sym({ name: "sort_stocks", kind: "function" }, 9, 10),
    sym({ name: "TIMEOUT", kind: "constant" }, 2, 2),
  ];

  it("un chunk por unidad, sin duplicar: la clase con sus campos y ⋮, los métodos aparte, el resto de nivel superior", () => {
    const chunks = chunkFile("f.py", lines, symbols);
    const by = (name: string | null) => chunks.find((c) => c.name === name);
    expect(chunks.map((c) => [c.kind, c.name, c.startLine, c.endLine])).toEqual([
      ["module", null, 1, 2],
      ["class", "Warehouse", 3, 5],
      ["method", "Warehouse.allocate", 6, 7],
      ["function", "sort_stocks", 9, 10],
    ]);
    expect(by("Warehouse")?.text).toContain("name = 'x'");
    expect(by("Warehouse")?.text).not.toContain("return sort_stocks");
    expect(by(null)?.text).toContain("TIMEOUT = 30"); // constants live in the module-level chunk
    expect(by("Warehouse.allocate")?.text.split("\n").slice(0, 2)).toEqual(["f.py", "method Warehouse.allocate"]);
  });

  it("el texto no tiene números de línea: correr el archivo no cambia el hash (caché)", () => {
    const before = chunkFile("f.py", lines, symbols).find((c) => c.name === "sort_stocks");
    const shifted = chunkFile("f.py", ["", "", ...lines], symbols.map((s) => sym({ name: s.name, qualifiedName: s.qualifiedName, kind: s.kind }, s.range.start.line + 2, s.range.end.line + 1)));
    const after = shifted.find((c) => c.name === "sort_stocks");
    expect(after?.startLine).toBe(11);
    expect(after?.hash).toBe(before?.hash);
  });

  it("una función larga se parte en ventanas que se solapan y repiten la firma", () => {
    const body = Array.from({ length: 150 }, (_, i) => `    x${i} = ${i}`);
    const chunks = chunkFile("f.py", ["def big():", ...body], [sym({ name: "big", kind: "function" }, 1, 151)]);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((c) => c.parts === chunks.length && c.name === "big")).toBe(true);
    expect((chunks[1] as { startLine: number }).startLine).toBeLessThan((chunks[0] as { endLine: number }).endLine); // overlap
    expect(chunks[1]?.text).toContain("def big()"); // the signature repeated in the header
    expect(chunks[chunks.length - 1]?.endLine).toBe(151);
  });

  it("un archivo sin gramática son ventanas de texto", () => {
    const chunks = chunkFile("README.md", ["# Title", "", "Some text"], []);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.kind).toBe("text");
  });

  it("qué archivos no entran: tests, migraciones, lockfiles, datos grandes", () => {
    expect(chunkSkipReason("saleor/order/tests/test_x.py", 10)).toBe("test");
    expect(chunkSkipReason("saleor/order/migrations/0001_initial.py", 10)).toBe("generated");
    expect(chunkSkipReason("pnpm-lock.yaml", 10)).toBe("generated");
    expect(chunkSkipReason("data/big.json", 60_000)).toBe("too-large");
    expect(chunkSkipReason("saleor/order/tasks.py", 10)).toBeNull();
  });
});

describe("palabras clave y fusión", () => {
  it("parte identificadores camelCase y arma una consulta FTS5 segura", () => {
    expect(splitIdentifier("insertInFosterParent")).toEqual(["insert", "in", "foster", "parent"]);
    expect(splitIdentifier("HTTPAdapter")).toEqual(["http", "adapter"]);
    expect(ftsQuery('how is the "stock" allocated?')).toBe('"stock" OR "allocated"');
    expect(ftsQuery("the of a")).toBeNull();
  });

  it("RRF premia aparecer arriba en las dos listas", () => {
    const fused = reciprocalRankFusion([
      [1, 2, 3],
      [3, 1, 4],
    ]);
    expect(fused.map((f) => f.chunkId)).toEqual([1, 3, 2, 4]);
  });

  it("nearest devuelve los más parecidos y respeta el filtro", () => {
    const rows = [new Float32Array([1, 0]), new Float32Array([0, 1]), new Float32Array([0.7, 0.7])].map((v) => normalize(v));
    const matrix = { model: "m", dims: 2, chunkIds: Int32Array.from([10, 11, 12]), data: Float32Array.from(rows.flatMap((r) => [...r])) };
    expect(nearest(matrix, normalize(new Float32Array([1, 0.1])), 2).map((h) => h.chunkId)).toEqual([10, 12]);
    expect(nearest(matrix, normalize(new Float32Array([1, 0.1])), 2, (id) => id !== 10).map((h) => h.chunkId)).toEqual([12, 11]);
  });
});

// ---- end to end on an indexed fixture -------------------------------------------------------

const FILES: Record<string, string> = {
  "shop/stock.py": [
    "def sort_stocks(stocks, strategy):",
    '    """Order warehouses before allocating: by channel sort order or by highest stock."""',
    "    return sorted(stocks)",
    "",
    "def allocate_stocks(lines, warehouse):",
    "    for line in lines:",
    "        reserve(line, warehouse)",
    "",
  ].join("\n"),
  "shop/cart.py": [
    "class Checkout:",
    '    """A customer cart before it becomes an order."""',
    "    email = None",
    "    def delete_expired(self):",
    "        return 'remove inactive carts after thirty days'",
    "",
  ].join("\n"),
  "docs/notes.md": "# Notes\n\nThe payment gateway retries three times.\n",
  "shop/tests/test_stock.py": "def test_sort_stocks():\n    assert True\n",
};

let repoDir: string;
let dbDir: string;
let dbPath: string;

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-semantic-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-semantic-db-"));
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

describe("embedRepo + búsqueda", () => {
  it("sin embeber, la tool dice que no está disponible y qué correr (error de tool, no excepción)", async () => {
    const ctx = createToolContext(repoDir, { dbPath, semantic: { embedderFor: () => fakeEmbedder() } });
    const r = await runTool(ctx, "code_search_semantic", { query: "warehouse order" });
    await ctx.close();
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not available: the repository has no semantic index/);
    expect(r.text).toContain(`pnpm codegraph embed ${repoDir}`);
  });

  it("dry run: cuenta sin escribir ni llamar al modelo", async () => {
    const embedder = fakeEmbedder();
    const r = await embedRepo(repoDir, { dbPath, embedder, dryRun: true });
    expect(r.stoppedBy).toBe("dry-run");
    expect(r.files.skipped.test).toBe(1);
    expect(r.chunks).toBeGreaterThan(3);
    expect(r.vectors.pending).toBe(r.chunks);
    expect(embedder.texts).toBe(0);
    await expect(fs.stat(path.join(dbDir, "index.semantic.db"))).rejects.toThrow();
  });

  it("cortado por tope de tokens queda incompleto; la segunda corrida retoma y la tercera no embebe nada", async () => {
    const embedder = fakeEmbedder();
    // A cap just below the total: the first batch fits, the last one does not.
    const dry = await embedRepo(repoDir, { dbPath, embedder, dryRun: true });
    const first = await embedRepo(repoDir, { dbPath, embedder, maxTokens: dry.vectors.estimatedTokens - 1 });
    expect(first.stoppedBy).toBe("max-tokens");
    expect(first.vectors.embedded).toBeGreaterThan(0);
    expect(first.vectors.pending).toBeGreaterThan(0);

    const opened = await openIndex(repoDir, { dbPath });
    try {
      await expect(openSemanticIndex(opened, { mode: "hybrid", embedderFor: () => embedder })).rejects.toMatchObject({ reason: "incomplete" });
      // bm25 does not need vectors: it works with the chunks alone.
      const bm25 = await openSemanticIndex(opened, { mode: "bm25" });
      expect((await bm25.search("expired carts", { mode: "bm25", limit: 3 })).hits[0]?.chunk.name).toBe("Checkout.delete_expired");
      await bm25.close();
    } finally {
      await opened.store.close();
    }

    const second = await embedRepo(repoDir, { dbPath, embedder });
    expect(second.reusedSnapshot).toBe(true);
    expect(second.vectors.pending).toBe(0);
    expect(second.vectors.cached + second.vectors.embedded).toBe(second.chunks);
    const before = embedder.texts;
    const third = await embedRepo(repoDir, { dbPath, embedder });
    expect(third.vectors.embedded).toBe(0);
    expect(embedder.texts).toBe(before);
  });

  it("híbrida, semántica y BM25 encuentran lo esperado; path filtra; las ventanas no se repiten", async () => {
    const embedder = fakeEmbedder();
    const opened = await openIndex(repoDir, { dbPath });
    try {
      const index = await openSemanticIndex(opened, { mode: "hybrid", embedderFor: () => embedder });
      expect(index.model).toBe("fake:hash@64");
      for (const mode of ["hybrid", "semantic", "bm25"] as const) {
        const r = await index.search("sort warehouses by channel sort order", { mode, limit: 3 });
        expect(r.hits[0]?.chunk.name, mode).toBe("sort_stocks");
      }
      const filtered = await index.search("sort warehouses", { mode: "hybrid", limit: 10, path: "docs" });
      expect(filtered.hits.length).toBeGreaterThan(0);
      expect(filtered.hits.every((h) => h.chunk.path.startsWith("docs/"))).toBe(true);
      await index.close();
    } finally {
      await opened.store.close();
    }
  });

  it("la tool: ubicaciones citables, primeras líneas y nota; modo bm25 sin proveedor", async () => {
    const ctx = createToolContext(repoDir, { dbPath, semantic: { embedderFor: () => fakeEmbedder() } });
    const r = await runTool(ctx, "code_search_semantic", { query: "remove inactive carts", limit: 2 });
    await ctx.close();
    expect(r.isError, r.text).toBe(false);
    expect(r.text.split("\n")[0]).toMatch(/^Results 1-2 of \d+ for "remove inactive carts" \(by meaning and keywords\), best first:$/);
    expect(r.text).toContain("1. shop/cart.py:4-5  Checkout.delete_expired  method");
    expect(r.text).toMatch(/4│ {4}def delete_expired\(self\):/);
    expect(r.text).toContain("[Ranked by similarity");
    expect(r.text).toContain("[More results: call again with offset 2.]");

    const bm25 = createToolContext(repoDir, { dbPath, semantic: { mode: "bm25" } });
    const k = await runTool(bm25, "code_search_semantic", { query: "payment gateway retries" });
    await bm25.close();
    expect(k.text).toContain("docs/notes.md:1-3  file content");
    expect(k.text).toContain("(by keywords)");
  });

  it("si el índice cambia y no se vuelve a embeber, avisa que está desactualizado; al embeber, solo lo nuevo", async () => {
    await fs.appendFile(path.join(repoDir, "shop", "stock.py"), "def release_stock(order):\n    return order\n");
    await indexRepo(repoDir, { dbPath });
    const opened = await openIndex(repoDir, { dbPath });
    const error = await openSemanticIndex(opened, { mode: "bm25" }).catch((e: unknown) => e);
    await opened.store.close();
    expect(error).toBeInstanceOf(SemanticIndexNotFoundError);
    expect((error as SemanticIndexNotFoundError).reason).toBe("stale");

    const embedder = fakeEmbedder();
    const r = await embedRepo(repoDir, { dbPath, embedder });
    expect(r.reusedSnapshot).toBe(false);
    expect(embedder.texts).toBe(1); // only the new function: the rest comes from the cache
  });

  it("el registro: TOOLS sigue con 6; ALL_TOOLS suma code_search_semantic con ejemplos válidos", () => {
    expect(TOOLS).toHaveLength(6);
    const semantic = ALL_TOOLS.find((t) => t.name === "code_search_semantic");
    expect(semantic).toBeDefined();
    for (const e of semantic?.examples ?? []) expect(semantic?.schema.safeParse(e).success).toBe(true);
  });
});
