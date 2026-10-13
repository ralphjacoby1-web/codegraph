import { describe, expect, it } from "vitest";
import { parseSource, SUPPORTED_GRAMMARS } from "../../src/index.ts";
import { loadedGrammars } from "../../src/parsing/treeSitter.ts";

// vitest corre cada archivo de test en un módulo aislado: acá la caché arranca vacía.
// Los tests van en orden y dependen de eso.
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

  // Guardia de ABI: si se actualiza web-tree-sitter o una gramática a una versión
  // incompatible, Language.load falla acá.
  it.each(SUPPORTED_GRAMMARS)("%s carga y parsea con la versión fijada de web-tree-sitter", async (grammar) => {
    const parsed = await parseSource("\n", grammar);
    expect(parsed.kind).toBe("tree");
  });
});
