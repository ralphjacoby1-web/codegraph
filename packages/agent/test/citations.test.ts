import type { ToolContext } from "@codegraph/core";
import { describe, expect, it } from "vitest";
import { validateCitations } from "../src/citations.ts";
import { extractCitations } from "../src/index.ts";

describe("extractCitations", () => {
  it("path:línea y path:inicio-fin, sin repetir, en orden", () => {
    const text = "Ver `packages/core/src/rank/rank.ts:230-241` y rank.ts:230; otra vez packages/core/src/rank/rank.ts:230-241.";
    expect(extractCitations(text)).toEqual([
      { text: "packages/core/src/rank/rank.ts:230-241", path: "packages/core/src/rank/rank.ts", startLine: 230, endLine: 241 },
      { text: "rank.ts:230", path: "rank.ts", startLine: 230, endLine: 230 },
    ]);
  });

  it("no confunde horas, puertos ni identificadores con citas", () => {
    expect(extractCitations("a las 10:30, en localhost:3000, http://example.com:8080/x y path:Clase.metodo")).toEqual([]);
    expect(extractCitations("./src/a.ts:12 y lib/@scope/x.d.ts:3")).toEqual([
      { text: "./src/a.ts:12", path: "src/a.ts", startLine: 12, endLine: 12 },
      { text: "lib/@scope/x.d.ts:3", path: "lib/@scope/x.d.ts", startLine: 3, endLine: 3 },
    ]);
  });
});

describe("validateCitations: candidatos para las que no sirven", () => {
  // Only the file list is read for paths that do not resolve to exactly one file.
  const files = ["packages/core/src/index.ts", "packages/core/src/refs/rules/index.ts", "packages/cli/src/index.ts", "src/a.ts", "lib/a.ts"];
  const ctx = { files: async () => files.map((p) => ({ path: p })), index: async () => ({}) } as unknown as ToolContext;

  it("ambigua: todos los archivos que coinciden; inexistente: mismo nombre bajo esas carpetas", async () => {
    const citations = await validateCitations("Ver a.ts:2, core/index.ts:71, nada/index.ts:1 y zzz.ts:3.", ctx);
    expect(citations.map((c) => [c.text, c.reason, c.candidates])).toEqual([
      ["a.ts:2", "ambiguous-path", ["src/a.ts", "lib/a.ts"]],
      // "core/index.ts" skips "src/": files named index.ts with a "core" folder somewhere above.
      ["core/index.ts:71", "not-in-index", ["packages/core/src/index.ts", "packages/core/src/refs/rules/index.ts"]],
      ["nada/index.ts:1", "not-in-index", undefined],
      ["zzz.ts:3", "not-in-index", undefined],
    ]);
  });
});
