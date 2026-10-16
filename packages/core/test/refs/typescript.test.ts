import { beforeAll, describe, expect, it } from "vitest";
import { refsOfRepo, type Repo } from "./helpers.ts";

const FILES = {
  "src/math.ts": [
    "export function add(a: number, b: number): number { return a + b; }",
    "export default function multiply(a: number, b: number) { return a * b; }",
    "export class Shape {",
    "  area(): number { return 0; }",
    "  describe(): string { return 'shape'; }",
    "}",
    "export interface Named { name: string }",
    "export type Id = string;",
    "",
  ].join("\n"),
  "src/index.ts": ['export { add as sum } from "./math.js";', 'export * from "./shapes";', ""].join("\n"),
  "src/shapes.ts": [
    'import { Shape, type Named } from "./math.ts";',
    "export class Circle extends Shape implements Named {",
    '  name = "circle";',
    "  area(): number { return this.radius() * 2; }",
    "  radius(): number { return 1; }",
    "  label(): string { return this.describe(); }",
    "}",
    "",
  ].join("\n"),
  "src/app.ts": [
    'import multiply, { add } from "./math.js";',
    'import * as math from "./math";',
    'import { sum, Circle } from "./index";',
    'import { readFileSync } from "node:fs";',
    'import type { Id } from "@/types";',
    "",
    "export function compute(x: number): number {",
    "  return add(x, 1) + multiply(x, 2) + math.add(x, 3) + sum(1, 2);",
    "}",
    "",
    "export function shadow(compute: (n: number) => number): number {",
    "  return compute(1);",
    "}",
    "",
    "export function draw(id: Id): string {",
    "  const c = new Circle();",
    '  readFileSync("x");',
    "  return c.label() + id;",
    "}",
    "",
  ].join("\n"),
};

let repo: Repo;
beforeAll(async () => {
  repo = await refsOfRepo(FILES);
});

describe("typescript: imports", () => {
  it("con nombre, default y namespace (ns.foo), con ./x.js → x.ts y sin extensión", () => {
    // Line 8 has two references named `add`: the bare one and `math.add` (with a receiver).
    const [bare, viaNamespace] = repo.refs("src/app.ts", { name: "add", line: 8 });
    expect(bare && repo.summary(bare)).toEqual({ kind: "call", target: "src/math.ts#add:function", strategy: "import" });
    expect(viaNamespace).toMatchObject({ receiver: "math", targetId: "src/math.ts#add:function", strategy: "import" });
    expect(repo.one("src/app.ts", { name: "multiply", line: 8 }).targetId).toBe("src/math.ts#multiply:function");
  });

  it("re-exports: export { add as sum } from y export * from", () => {
    expect(repo.one("src/app.ts", { name: "sum", line: 8 }).targetId).toBe("src/math.ts#add:function");
    expect(repo.one("src/app.ts", { name: "Circle", kind: "type" })).toMatchObject({
      targetId: "src/shapes.ts#Circle:class",
      strategy: "import",
    });
  });

  it("externo, alias de tsconfig e import type", () => {
    expect(repo.one("src/app.ts", { name: "readFileSync", kind: "call" })).toMatchObject({
      strategy: "external",
      externalModule: "node:fs",
    });
    expect(repo.one("src/app.ts", { name: "Id", kind: "import" })).toMatchObject({ strategy: "unresolved", reason: "alias" });
    const named = repo.result.modules.find((m) => m.path === "src/shapes.ts")?.imports.find((b) => b.localName === "Named");
    expect(named?.typeOnly).toBe(true);
  });
});

describe("typescript: clases y scopes", () => {
  it("extends / implements y this.metodo (propio y heredado)", () => {
    expect(repo.one("src/shapes.ts", { name: "Shape", kind: "extends" }).targetId).toBe("src/math.ts#Shape:class");
    expect(repo.one("src/shapes.ts", { name: "Named", kind: "implements" }).targetId).toBe("src/math.ts#Named:interface");
    expect(repo.summary(repo.one("src/shapes.ts", { name: "radius", kind: "call" }))).toEqual({
      kind: "call",
      target: "src/shapes.ts#Circle.radius:method",
      strategy: "member",
    });
    expect(repo.one("src/shapes.ts", { name: "describe" })).toMatchObject({
      targetId: "src/math.ts#Shape.describe:method",
      strategy: "member",
    });
  });

  it("un parámetro tapa a una función global con el mismo nombre", () => {
    const fromShadow = repo.result.references.filter((r) => r.fromSymbolId === "src/app.ts#shadow:function");
    expect(fromShadow.map((r) => r.name)).not.toContain("compute");
  });

  it("los parámetros de un tipo función tampoco son referencias", () => {
    // `shadow(compute: (n: number) => number)`: `n` is a parameter of the function type.
    expect(repo.refs("src/app.ts", { name: "n" })).toEqual([]);
  });

  it("obj.m() con obj local: heurística por nombre (baja confianza)", () => {
    expect(repo.one("src/app.ts", { name: "label" })).toMatchObject({
      targetId: "src/shapes.ts#Circle.label:method",
      strategy: "name",
      receiver: "c",
    });
  });

  it("el nombre de una definición no es una referencia, y fromSymbolId apunta a la función", () => {
    expect(repo.refs("src/math.ts", { name: "add" })).toEqual([]);
    expect(repo.one("src/app.ts", { name: "multiply", line: 8 }).fromSymbolId).toBe("src/app.ts#compute:function");
    expect(repo.one("src/app.ts", { name: "multiply", kind: "import" }).fromSymbolId).toBeNull();
  });
});
