import { describe, expect, it } from "vitest";
import { parseSource, SUPPORTED_GRAMMARS } from "../../src/index.ts";
import { loadedGrammars } from "../../src/parsing/treeSitter.ts";

// vitest runs each test file in an isolated module: here the grammar cache starts empty.
// The tests run in order and depend on that.
describe("carga de gramáticas", () => {
  it("es perezosa: solo se carga la que se usa", async () => {
    expect(loadedGrammars()).toEqual([]);
    await parseSource("x = 1\n", "python");
    expect(loadedGrammars()).toEqual(["python"]);
    await parseSource("y = 2\n", "python");
    expect(loadedGrammars()).toEqual(["python"]);
  });

  it("parseos simultáneos de la misma gramática comparten la carga", async () => {
    await Promise.all([parseSource("a;", "java"), parseSource("b;", "java")]);
    expect(loadedGrammars().filter((g) => g === "java")).toHaveLength(1);
  });

  // ABI guard: if web-tree-sitter or a grammar is upgraded to an incompatible version,
  // Language.load fails here.
  it.each(SUPPORTED_GRAMMARS)("%s carga y parsea con la versión fijada de web-tree-sitter", async (grammar) => {
    const parsed = await parseSource("\n", grammar);
    expect(parsed.kind).toBe("tree");
  });
});
