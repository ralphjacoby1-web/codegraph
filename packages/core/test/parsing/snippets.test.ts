import { describe, expect, it } from "vitest";
import { parseSource } from "../../src/index.ts";
import { childByField, expectTree, findAll } from "./helpers.ts";

describe("snippets por gramática", () => {
  it("typescript", async () => {
    const code = [
      "interface User { name: string }",
      "",
      "export function greet(user: User): string {",
      "  return `hola ${user.name}`;",
      "}",
      "",
    ].join("\n");
    const tree = expectTree(await parseSource(code, "typescript", "greet.ts"));
    expect(tree).toMatchObject({ path: "greet.ts", language: "typescript", lineCount: 5, hasErrors: false });
    expect(tree.root.type).toBe("program");

    const [fn] = findAll(tree.root, "function_declaration");
    expect(fn && childByField(fn, "name")?.text).toBe("greet");
    expect(fn?.range.start.line).toBe(3);
    expect(fn?.range.end.line).toBe(5);

    const [iface] = findAll(tree.root, "interface_declaration");
    expect(iface && childByField(iface, "name")?.text).toBe("User");
  });

  it("tsx", async () => {
    const code = 'export const App = () => <div className="x">hola</div>;\n';
    const tree = expectTree(await parseSource(code, "tsx"));
    expect(tree.hasErrors).toBe(false);
    expect(findAll(tree.root, "jsx_element")).toHaveLength(1);
  });

  it("javascript", async () => {
    const code = "class Foo {\n  bar() {\n    return 1;\n  }\n}\n";
    const tree = expectTree(await parseSource(code, "javascript"));
    expect(tree.hasErrors).toBe(false);
    const [cls] = findAll(tree.root, "class_declaration");
    expect(cls && childByField(cls, "name")?.text).toBe("Foo");
    const [method] = findAll(tree.root, "method_definition");
    expect(method && childByField(method, "name")?.text).toBe("bar");
  });

  it("java", async () => {
    const code = "public class App {\n  void run() {\n    System.out.println(1);\n  }\n}\n";
    const tree = expectTree(await parseSource(code, "java"));
    expect(tree.hasErrors).toBe(false);
    expect(tree.root.type).toBe("program");
    const [cls] = findAll(tree.root, "class_declaration");
    expect(cls && childByField(cls, "name")?.text).toBe("App");
    const [method] = findAll(tree.root, "method_declaration");
    expect(method && childByField(method, "name")?.text).toBe("run");
  });

  it("python", async () => {
    const code = "def greet(name):\n    return name\n";
    const tree = expectTree(await parseSource(code, "python"));
    expect(tree.hasErrors).toBe(false);
    expect(tree.root.type).toBe("module");
    const [fn] = findAll(tree.root, "function_definition");
    expect(fn && childByField(fn, "name")?.text).toBe("greet");
  });

  it("descarta nodos anónimos y deja texto solo en hojas", async () => {
    const tree = expectTree(await parseSource("f(1);\n", "javascript"));
    expect(findAll(tree.root, "(")).toHaveLength(0);
    expect(findAll(tree.root, ";")).toHaveLength(0);
    const [call] = findAll(tree.root, "call_expression");
    expect(call?.text).toBeNull();
    expect(findAll(tree.root, "number")[0]?.text).toBe("1");
  });

  it("índices en unidades UTF-16: slice del source devuelve el texto del nodo", async () => {
    const code = 'const ñ = "😀"; const b = 2;\n';
    const tree = expectTree(await parseSource(code, "typescript"));
    const b = findAll(tree.root, "identifier").find((n) => n.text === "b");
    expect(b && code.slice(b.range.startIndex, b.range.endIndex)).toBe("b");
    expect(b?.range.start.column).toBe(code.indexOf("b"));
  });
});
