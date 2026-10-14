import { describe, expect, it } from "vitest";
import { get, outline, symbolsOf } from "./helpers.ts";

const CODE = `/** Formats a user. Second sentence. */
export const format = (u: User): string => u.name;
const legacy = function () {};
let counter = 0;
export const MAX = 10;

export default class Service<T> extends Base implements Runner {
  private cache: Map<string, T> = new Map();
  static readonly version = "1";
  #secret = 1;

  constructor(private readonly repo: Repo) {
    super();
  }

  run(id: string): T;
  run(id: number): T;
  run(id: unknown): T {
    const local = 1;
    function helper() {}
    return helper();
  }

  @Memoize()
  get size(): number {
    return 0;
  }
}

export interface User {
  name: string;
  greet(other: User): string;
}

export type Id = string | number;
export enum Color { Red, Green }

export namespace Utils {
  export function clamp(n: number): number { return n; }
  const internal = 1;
}

export function parse(input: string): number;
export function parse(input: string, radix: number): number;
export function parse(input: string, radix = 10): number {
  return Number.parseInt(input, radix);
}

export default function () {}
`;

describe("typescript", () => {
  it("extrae las definiciones esperadas, en orden y con sus líneas", async () => {
    const result = await symbolsOf(CODE, "typescript", "service.ts");
    expect(result.status).toBe("complete");
    expect(outline(result)).toEqual([
      ["format", "function", 2, 2],
      ["legacy", "function", 3, 3],
      ["counter", "variable", 4, 4],
      ["MAX", "constant", 5, 5],
      ["Service", "class", 7, 28],
      ["Service.cache", "field", 8, 8],
      ["Service.version", "field", 9, 9],
      ["Service.#secret", "field", 10, 10],
      ["Service.constructor", "constructor", 12, 14],
      ["Service.run", "method", 18, 22],
      ["Service.size", "method", 24, 27],
      ["User", "interface", 30, 33],
      ["User.name", "field", 31, 31],
      ["User.greet", "method", 32, 32],
      ["Id", "type", 35, 35],
      ["Color", "enum", 36, 36],
      ["Utils", "namespace", 38, 41],
      ["Utils.clamp", "function", 39, 39],
      ["Utils.internal", "constant", 40, 40],
      ["parse", "function", 45, 47],
      ["default", "function", 49, 49],
    ]);
  });

  it("arrow y function asignadas cuentan como función, con firma sin cuerpo y doc", async () => {
    const result = await symbolsOf(CODE, "typescript");
    expect(get(result, "format")).toMatchObject({
      signature: "export const format = (u: User): string =>",
      doc: "Formats a user.",
      exported: true,
    });
    expect(get(result, "legacy")).toMatchObject({ signature: "const legacy = function ()", exported: false });
  });

  it("no extrae variables locales ni funciones anidadas", async () => {
    const names = (await symbolsOf(CODE, "typescript")).symbols.map((s) => s.name);
    expect(names).not.toContain("local");
    expect(names).not.toContain("helper");
  });

  it("sobrecargas: queda solo la implementación", async () => {
    const result = await symbolsOf(CODE, "typescript");
    expect(result.symbols.filter((s) => s.qualifiedName === "Service.run")).toHaveLength(1);
    expect(get(result, "parse").signature).toBe("export function parse(input: string, radix = 10): number");
  });

  it("export default, decoradores y visibilidad de miembros", async () => {
    const result = await symbolsOf(CODE, "typescript");
    expect(get(result, "Service")).toMatchObject({
      exported: true,
      signature: "export default class Service<T> extends Base implements Runner",
    });
    expect(get(result, "Service.size").signature).toBe("@Memoize() get size(): number");
    expect(get(result, "Service.cache").exported).toBe(false); // private
    expect(get(result, "Service.#secret").exported).toBe(false); // #private
    expect(get(result, "Service.version").exported).toBe(true);
    expect(get(result, "Utils.clamp").exported).toBe(true);
    expect(get(result, "Utils.internal").exported).toBe(false);
  });

  it("los miembros apuntan a su contenedor", async () => {
    const result = await symbolsOf(CODE, "typescript", "service.ts");
    expect(get(result, "Service").containerId).toBeNull();
    expect(get(result, "Service.run").containerId).toBe("service.ts#Service:class");
    expect(get(result, "Service.run").id).toBe("service.ts#Service.run:method");
  });

  it("nameRange apunta solo al identificador", async () => {
    const code = "export class Foo {}\n";
    const foo = get(await symbolsOf(code, "typescript"), "Foo");
    expect(code.slice(foo.nameRange.startIndex, foo.nameRange.endIndex)).toBe("Foo");
    expect(code.slice(foo.range.startIndex, foo.range.endIndex)).toBe("export class Foo {}");
  });

  it("export { a as b } marca el símbolo local como exportado", async () => {
    const result = await symbolsOf("const a = 1;\nfunction f() {}\nexport { a as b };\n", "typescript");
    expect(get(result, "a").exported).toBe(true);
    expect(get(result, "f").exported).toBe(false);
  });

  it("la firma no incluye comentarios internos (pero sí strings con //)", async () => {
    const code = [
      "type Options = {",
      "  /** Where to look. */",
      "  root: string; // inline",
      '  url: "http://x";',
      "};",
      "",
    ].join("\n");
    const result = await symbolsOf(code, "typescript");
    expect(get(result, "Options").signature).toBe('type Options = { root: string; url: "http://x"; }');
  });

  it("tsx usa las mismas reglas", async () => {
    const result = await symbolsOf("export const App = () => <div>hola</div>;\n", "tsx");
    expect(outline(result)).toEqual([["App", "function", 1, 1]]);
  });
});
