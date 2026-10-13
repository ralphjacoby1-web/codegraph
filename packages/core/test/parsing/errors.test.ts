import { describe, expect, it } from "vitest";
import { parseSource } from "../../src/index.ts";
import { expectTree, findAll } from "./helpers.ts";

describe("errores de sintaxis", () => {
  it("token de más → nodo ERROR, y el resto del archivo se parsea igual", async () => {
    const code = "const x = ;\nconst y = 2;\n";
    const tree = expectTree(await parseSource(code, "typescript"));
    expect(tree.hasErrors).toBe(true);
    expect(tree.issues).toHaveLength(1);
    expect(tree.issues[0]).toMatchObject({ kind: "error", range: { start: { line: 1 } } });
    expect(findAll(tree.root, "ERROR")[0]?.isError).toBe(true);
    // tree-sitter se recupera: la segunda declaración sigue en el árbol.
    expect(findAll(tree.root, "identifier").map((n) => n.text)).toContain("y");
  });

  it("token faltante → nodo MISSING de ancho 0", async () => {
    const code = "function f() {\n  return 1;\n";
    const tree = expectTree(await parseSource(code, "typescript"));
    expect(tree.hasErrors).toBe(true);
    expect(tree.issues).toEqual([
      expect.objectContaining({ kind: "missing", detail: "falta '}'" }),
    ]);
    const [missing] = findAll(tree.root, "}");
    expect(missing?.isMissing).toBe(true);
    expect(missing?.range.startIndex).toBe(missing?.range.endIndex);
  });

  it("también en otras gramáticas", async () => {
    const py = expectTree(await parseSource("def f(:\n    pass\n", "python"));
    expect(py.hasErrors).toBe(true);
    const java = expectTree(await parseSource("class A { void m() { int x = 1 } }\n", "java"));
    expect(java.issues.map((i) => i.detail)).toContain("falta ';'");
  });
});
