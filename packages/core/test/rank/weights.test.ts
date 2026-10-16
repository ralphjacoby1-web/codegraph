import { describe, expect, it } from "vitest";
import { buildSymbolRankGraph, rankGraph, type GraphEdge } from "../../src/index.ts";

/** Shorthand for an aggregated edge between symbols of different files. */
function edge(from: string, to: string, kind: GraphEdge["kind"], strategy: GraphEdge["strategy"], count = 1): GraphEdge {
  return { from, fromKind: from.includes("#") ? "symbol" : "file", to, kind, strategy, count };
}

const sym = (id: string, containerId: string | null = null) => ({ id, containerId });
const SYMBOLS = [
  sym("a.ts#caller:function"),
  sym("lib.ts#viaImport:function"),
  sym("lib.ts#viaName:method"),
  sym("lib.ts#Box:class"),
  sym("lib.ts#Box.open:method", "lib.ts#Box:class"),
];

describe("pesos de las aristas", () => {
  it("una arista por heurística (name) transmite menos que una por import", () => {
    const g = buildSymbolRankGraph(
      [edge("a.ts#caller:function", "lib.ts#viaImport:function", "call", "import"), edge("a.ts#caller:function", "lib.ts#viaName:method", "call", "name")],
      SYMBOLS,
    );
    const byTarget = new Map(g.edges.map((e) => [e.to, e]));
    expect(byTarget.get("lib.ts#viaName:method")?.confidence).toBe(0.25);
    expect(byTarget.get("lib.ts#viaImport:function")?.confidence).toBe(1);
    const scores = rankGraph(g).scores;
    expect(scores.get("lib.ts#viaImport:function")).toBeGreaterThan(scores.get("lib.ts#viaName:method") ?? 1);
  });

  it("muchas referencias entre el mismo par suman de forma sublineal (√)", () => {
    const g = buildSymbolRankGraph([edge("a.ts#caller:function", "lib.ts#viaImport:function", "call", "import", 50)], SYMBOLS);
    expect(g.edges[0]?.strength).toBeCloseTo(Math.sqrt(50), 12);
  });

  it("los tipos pesan menos que las llamadas", () => {
    const g = buildSymbolRankGraph([edge("a.ts#caller:function", "lib.ts#Box:class", "type", "import")], SYMBOLS);
    expect(g.edges[0]?.confidence).toBe(0.3);
  });

  it("descarta la recursión y las referencias de un miembro a su propio contenedor", () => {
    const g = buildSymbolRankGraph(
      [
        edge("a.ts#caller:function", "a.ts#caller:function", "call", "local"),
        edge("lib.ts#Box.open:method", "lib.ts#Box:class", "type", "local"),
      ],
      SYMBOLS,
    );
    expect(g.edges).toEqual([]);
  });

  it("un import más un uso del mismo destino cuentan una vez; un import solo se conserva", () => {
    const g = buildSymbolRankGraph(
      [
        edge("a.ts", "lib.ts#viaImport:function", "import", "import"), // top-level import…
        edge("a.ts#caller:function", "lib.ts#viaImport:function", "call", "import"), // …and a call from the same file
        edge("a.ts", "lib.ts#Box:class", "import", "import"), // imported, never used otherwise
      ],
      SYMBOLS,
    );
    expect(g.edges.map((e) => `${e.from} → ${e.to}`)).toEqual([
      "a.ts#caller:function → lib.ts#viaImport:function",
      "file:a.ts → lib.ts#Box:class",
    ]);
  });

  it("las referencias dentro del mismo archivo cuentan la mitad", () => {
    const g = buildSymbolRankGraph([edge("lib.ts#viaName:method", "lib.ts#viaImport:function", "call", "local")], SYMBOLS);
    expect(g.edges[0]?.confidence).toBe(0.5);
  });

  it("las referencias de nivel superior salen de un nodo de archivo, no se pierden", () => {
    const g = buildSymbolRankGraph([edge("script.ts", "lib.ts#viaImport:function", "call", "import")], SYMBOLS);
    expect(g.nodes).toContain("file:script.ts");
    expect(g.edges).toEqual([{ from: "file:script.ts", to: "lib.ts#viaImport:function", strength: 1, confidence: 1 }]);
  });
});
