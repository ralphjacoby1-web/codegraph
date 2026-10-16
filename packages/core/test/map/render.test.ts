import { describe, expect, it } from "vitest";
import { approxTokens, layoutMap, mapSignature, type CodeSymbol, type SymbolKind } from "../../src/index.ts";

/** A symbol of "src/shapes.ts" starting at `line` (only what the map reads matters). */
function sym(qualifiedName: string, kind: SymbolKind, line: number, extra: Partial<CodeSymbol> = {}): CodeSymbol {
  const dot = qualifiedName.lastIndexOf(".");
  const name = qualifiedName.slice(dot + 1);
  const at = { line, column: 0 };
  const range = { start: at, end: at, startIndex: 0, endIndex: 0 };
  return {
    id: `src/shapes.ts#${qualifiedName}:${kind}`,
    name,
    qualifiedName,
    kind,
    path: "src/shapes.ts",
    language: "typescript",
    range,
    nameRange: range,
    containerId: null,
    signature: `${kind} ${name}`,
    exported: true,
    doc: null,
    ...extra,
  };
}

// A file with a class and two members, a function before it and a type after it.
const before = sym("before", "function", 1, { signature: "export function before()" });
const shape = sym("Shape", "class", 3, { signature: "export class Shape", doc: "A shape." });
const area = sym("Shape.area", "method", 4, { containerId: shape.id, signature: "area(): number", doc: "The area." });
const scale = sym("Shape.scale", "method", 5, { containerId: shape.id, signature: "scale(k: number): Shape" });
const after = sym("After", "type", 8, { signature: "export type After = string" });
const FILE = [before, shape, area, scale, after];
const files = new Map([["src/shapes.ts", FILE]]);
const chosen = (...symbols: CodeSymbol[]) => symbols.map((symbol, i) => ({ symbol, score: 1 / (i + 2), mapScore: 1 / (i + 2) }));

describe("layoutMap", () => {
  it("un método elegido sin su clase muestra la cabecera de la clase como contexto", () => {
    const { text, files: out } = layoutMap(chosen(area), files, { docs: false });
    expect(text).toBe(["src/shapes.ts:", "⋮", "   3│export class Shape", "   4│  area(): number", "⋮", ""].join("\n"));
    expect(out[0]?.symbols.map((s) => [s.qualifiedName, s.reason, s.depth])).toEqual([
      ["Shape", "context", 0],
      ["Shape.area", "rank", 1],
    ]);
  });

  it("los símbolos salen en orden de línea, no en el orden en que se eligieron; ⋮ marca los huecos", () => {
    const { text } = layoutMap(chosen(after, area, before), files, { docs: false });
    expect(text).toBe(
      ["src/shapes.ts:", "   1│export function before()", "   3│export class Shape", "   4│  area(): number", "⋮", "   8│export type After = string", ""].join("\n"),
    );
  });

  it("con todos los símbolos no hay ⋮", () => {
    expect(layoutMap(chosen(...FILE), files, { docs: false }).text).not.toContain("⋮");
  });

  it("con docs, la documentación va solo en los elegidos (no en el contexto)", () => {
    const { text, files: out } = layoutMap(chosen(area), files, { docs: true });
    expect(text).toContain("    │    » The area.");
    expect(text).not.toContain("A shape.");
    expect(out[0]?.symbols.find((s) => s.reason === "context")?.doc).toBeNull();
  });

  it("los archivos van en el orden de su primer símbolo elegido", () => {
    const other = { ...sym("z", "function", 1), id: "src/other.ts#z:function", path: "src/other.ts" };
    const both = new Map([...files, ["src/other.ts", [other]]]);
    expect(layoutMap(chosen(other, before), both, { docs: false }).files.map((f) => f.path)).toEqual(["src/other.ts", "src/shapes.ts"]);
    expect(layoutMap(chosen(before, other), both, { docs: false }).files.map((f) => f.path)).toEqual(["src/shapes.ts", "src/other.ts"]);
  });

  it("nada elegido: mapa vacío", () => {
    expect(layoutMap([], files, { docs: false })).toEqual({ text: "", files: [] });
  });
});

describe("mapSignature", () => {
  it("acorta los valores de constantes y deja más lugar a los alias de tipo", () => {
    const value = `[${"'x', ".repeat(40)}]`;
    const constant = mapSignature(sym("NAMES", "constant", 1, { signature: `export const NAMES = ${value}` }));
    expect(constant.startsWith("export const NAMES = ['x'")).toBe(true);
    expect(constant.length).toBeLessThanOrEqual("export const NAMES = ".length + 60);
    expect(constant.endsWith("…")).toBe(true);
    const type = mapSignature(sym("Big", "type", 1, { signature: `export type Big = { ${"field: string; ".repeat(20)}}` }));
    expect(type.length).toBeGreaterThan(constant.length);
    expect(type.length).toBeLessThanOrEqual(140);
  });

  it("no toca las firmas de funciones cortas, y ordena las listas de parámetros colapsadas", () => {
    expect(mapSignature(sym("f", "function", 1, { signature: "export function f(a: number): number" }))).toBe("export function f(a: number): number");
    expect(mapSignature(sym("g", "function", 1, { signature: "export function g( a: string, b = 1, ): void" }))).toBe("export function g(a: string, b = 1): void");
  });
});

describe("approxTokens", () => {
  it("es caracteres/3 redondeado hacia arriba, y subaditivo", () => {
    expect(approxTokens("")).toBe(0);
    expect(approxTokens("abcd")).toBe(2);
    for (const [a, b] of [["ab", "cd"], ["a", "b"], ["abc", "defg"]] as const) {
      expect(approxTokens(a + b)).toBeLessThanOrEqual(approxTokens(a) + approxTokens(b));
    }
  });
});
