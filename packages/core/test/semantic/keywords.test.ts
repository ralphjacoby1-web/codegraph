import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { embedRepo, foldDiacritics, ftsQuery, indexRepo, keywordBody, openIndex, openSemanticIndex, queryTerms, splitIdentifier } from "../../src/index.ts";

describe("queryTerms: consultas en español", () => {
  it("D11.9: «qué pasa con los pedidos que nadie pagó» no deja «qu», «con» ni «que»", () => {
    const terms = queryTerms("qué pasa con los pedidos que nadie pagó");
    expect(terms).toEqual(["pasa", "pedidos", "nadie", "pago"]);
    expect(terms).not.toContain("qu");
    expect(terms).not.toContain("con");
    expect(ftsQuery("qué pasa con los pedidos que nadie pagó")).toBe('"pasa" OR "pedidos" OR "nadie" OR "pago"');
  });

  it("las preguntas del dataset semántico quedan en sus palabras de contenido", () => {
    expect(queryTerms("¿Cuánto tiempo guarda la tienda un carrito abandonado antes de borrarlo?")).toEqual([
      "tiempo",
      "guarda",
      "tienda",
      "carrito",
      "abandonado",
      "borrarlo",
    ]);
    expect(queryTerms("¿Se puede vender un producto que tiene 0 unidades en el depósito?")).toEqual(["vender", "producto", "unidades", "deposito"]);
    // Nothing of a word is lost to a non-ASCII letter: ñ folds like FTS5 folds it.
    expect(queryTerms("año configuración")).toEqual(["ano", "configuracion"]);
  });

  it("solo palabras vacías → sin consulta", () => {
    expect(ftsQuery("¿qué es lo que hay?")).toBeNull();
  });

  it("en inglés sigue igual (con alguna palabra vacía más)", () => {
    expect(queryTerms("how does the store avoid selling more items than it has")).toEqual(["store", "avoid", "selling", "more", "items"]);
    expect(queryTerms("deleteExpired delete_expired")).toEqual(["deleteexpired", "delete", "expired"]);
  });

  it("foldDiacritics y splitIdentifier con letras no ASCII", () => {
    expect(foldDiacritics("Qué pagó año")).toBe("Que pago ano");
    expect(splitIdentifier("qué")).toEqual(["qué"]);
    expect(splitIdentifier("configuraciónDePrecios")).toEqual(["configuración", "de", "precios"]);
  });

  it("el texto guardado no cambia: identificadores ASCII se parten igual que en la versión 1", () => {
    // keywordBody is what the FTS index stores: changing it would need a new EMBED_VERSION.
    expect(splitIdentifier("HTTPAdapter")).toEqual(["http", "adapter"]);
    expect(splitIdentifier("parseHTML5Doc")).toEqual(["parse", "html5", "doc"]);
    expect(splitIdentifier("x2Y")).toEqual(["x2", "y"]);
    expect(keywordBody("insertInFosterParent(el)")).toBe("insertInFosterParent(el)\ninsert in foster parent");
  });
});

// ---- the folding agrees with FTS5's unicode61 tokenizer (end to end) -------------------------

describe("BM25 sobre un índice real: tildes en documento y consulta", () => {
  let repoDir: string;
  let dbDir: string;
  let dbPath: string;

  beforeAll(async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-keywords-repo-"));
    dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-keywords-db-"));
    dbPath = path.join(dbDir, "index.db");
    const files: Record<string, string> = {
      "tienda/pedidos.py": "def cancelar_pedidos_impagos():\n    \"\"\"Cancela los pedidos que nadie pagó después de la expiración.\"\"\"\n    return []\n",
      "tienda/idiomas.py": "IDIOMAS = ['qué', 'con', 'que', 'los']\n",
      "tienda/stock.py": "def reservar_stock():\n    \"\"\"Reserva unidades del depósito.\"\"\"\n    return None\n",
    };
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(repoDir, ...rel.split("/"));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
    }
    await indexRepo(repoDir, { dbPath });
    await embedRepo(repoDir, { dbPath, embedder: null }); // chunks + FTS only: no vectors
  });

  afterAll(async () => {
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(dbDir, { recursive: true, force: true });
  });

  async function bm25(query: string): Promise<string[]> {
    const opened = await openIndex(repoDir, { dbPath });
    try {
      const index = await openSemanticIndex(opened, { mode: "bm25" });
      try {
        return (await index.search(query, { mode: "bm25", limit: 5 })).hits.map((h) => h.chunk.path);
      } finally {
        await index.close();
      }
    } finally {
      await opened.store.close();
    }
  }

  it("la pregunta de D11.9 encuentra el código de los pedidos, no la lista de palabras", async () => {
    const hits = await bm25("qué pasa con los pedidos que nadie pagó");
    expect(hits[0]).toBe("tienda/pedidos.py");
    expect(hits).not.toContain("tienda/idiomas.py");
  });

  it("con o sin tilde, en la consulta o en el documento, es la misma palabra", async () => {
    expect(await bm25("depósito")).toEqual(["tienda/stock.py"]);
    expect(await bm25("deposito")).toEqual(["tienda/stock.py"]);
    expect(await bm25("expiracion")).toEqual(["tienda/pedidos.py"]);
  });
});
