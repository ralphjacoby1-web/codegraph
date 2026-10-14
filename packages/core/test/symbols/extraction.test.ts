import { describe, expect, it } from "vitest";
import { extractSymbols, parseSource } from "../../src/index.ts";
import { summarizeDoc } from "../../src/symbols/docComment.ts";
import { outline, symbolsOf } from "./helpers.ts";

describe("errores de sintaxis", () => {
  it("devuelve status partial con los símbolos de las partes sanas", async () => {
    const code = [
      "export class Ok {",
      "  run() {}",
      "}",
      "function broken( {",
      "export function alsoOk() {}",
      "",
    ].join("\n");
    const result = await symbolsOf(code, "typescript");
    expect(result.status).toBe("partial");
    expect(result.issueCount).toBeGreaterThan(0);
    const names = result.symbols.map((s) => s.qualifiedName);
    expect(names).toContain("Ok");
    expect(names).toContain("Ok.run");
  });

  it("no inventa símbolos con nombres MISSING", async () => {
    const result = await symbolsOf("class {\n", "java");
    expect(result.status).toBe("partial");
    expect(result.symbols.every((s) => s.name.length > 0)).toBe(true);
  });
});

describe("archivos sin gramática", () => {
  it("status unsupported y cero símbolos (no se adivina)", async () => {
    const parsed = await parseSource("package main\n\nfunc main() {}\n", "go", "main.go");
    expect(extractSymbols(parsed)).toEqual({
      path: "main.go",
      language: "go",
      status: "unsupported",
      symbols: [],
      issueCount: 0,
    });
  });
});

describe("ids estables", () => {
  const before = [
    "export class Foo {",
    "  bar() {}",
    "  baz() {}",
    "}",
    "export function qux() {}",
    "",
  ].join("\n");
  const after = [
    "import { x } from './x';", // new line on top
    "",
    "export class Foo {",
    "  bar() {}",
    "  newMethod() {}", // new member in the middle
    "  baz() {",
    "    return 1;", // body edited
    "  }",
    "}",
    "export function qux() {}",
    "",
  ].join("\n");

  it("agregar líneas en otra parte del archivo no cambia los ids, solo los rangos", async () => {
    const a = await symbolsOf(before, "typescript", "foo.ts");
    const b = await symbolsOf(after, "typescript", "foo.ts");
    const idsA = a.symbols.map((s) => s.id);
    const idsB = b.symbols.map((s) => s.id);
    expect(idsB.filter((id) => idsA.includes(id))).toEqual(idsA);
    expect(idsB).toContain("foo.ts#Foo.newMethod:method");
    // The ranges did move.
    expect(outline(a)[0]?.[2]).toBe(1);
    expect(outline(b)[0]?.[2]).toBe(3);
  });

  it("una función y una variable con el mismo nombre no chocan (el kind es parte del id)", async () => {
    const result = await symbolsOf("x = 1\ndef x(): pass\n", "python", "m.py");
    expect(result.symbols.map((s) => s.id)).toEqual(["m.py#x:variable", "m.py#x:function"]);
  });
});

describe("summarizeDoc", () => {
  it("se queda con la primera oración, sin delimitadores ni tags", () => {
    expect(summarizeDoc("/**\n * Adds numbers. Fast.\n * @param a first\n */")).toBe("Adds numbers.");
    expect(summarizeDoc('"""Returns x.\n\n    More text.\n    """')).toBe("Returns x.");
    expect(summarizeDoc("/** Uses {@link Foo} to <b>build</b>. */")).toBe("Uses Foo to build.");
    expect(summarizeDoc("/** No period at the end */")).toBe("No period at the end");
    expect(summarizeDoc("/** @deprecated */")).toBeNull();
  });

  it("corta antes de una lista", () => {
    expect(summarizeDoc("/**\n * The container refines it:\n * - first rule;\n * - second rule.\n */")).toBe(
      "The container refines it:",
    );
  });

  it("corta textos largos", () => {
    const summary = summarizeDoc(`/** ${"word ".repeat(100)} */`);
    expect(summary?.length).toBe(200);
    expect(summary?.endsWith("…")).toBe(true);
  });
});
