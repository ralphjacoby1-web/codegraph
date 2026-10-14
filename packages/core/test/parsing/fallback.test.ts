import { describe, expect, it } from "vitest";
import { hasGrammar, parseSource } from "../../src/index.ts";

describe("fallback por líneas", () => {
  it("un lenguaje sin gramática devuelve líneas con indentación", async () => {
    // Go has no grammar yet; CRLF line endings on purpose.
    const code = "package main\r\n\r\nfunc main() {\r\n\tfmt.Println(1)\r\n    }\r\n";
    expect(hasGrammar("go")).toBe(false);

    const parsed = await parseSource(code, "go", "main.go");
    expect(parsed.kind).toBe("lines");
    if (parsed.kind !== "lines") return;

    expect(parsed.lineCount).toBe(5);
    expect(parsed.lines).toEqual([
      { line: 1, text: "package main", indent: 0, isBlank: false },
      { line: 2, text: "", indent: 0, isBlank: true },
      { line: 3, text: "func main() {", indent: 0, isBlank: false },
      { line: 4, text: "\tfmt.Println(1)", indent: 4, isBlank: false },
      { line: 5, text: "    }", indent: 4, isBlank: false },
    ]);
  });

  it("language null (desconocido) también cae al fallback", async () => {
    const parsed = await parseSource("hola\nmundo", null);
    expect(parsed).toMatchObject({ kind: "lines", language: null, lineCount: 2 });
  });

  it("archivo vacío: 0 líneas", async () => {
    expect(await parseSource("", "go")).toMatchObject({ kind: "lines", lineCount: 0, lines: [] });
  });
});
