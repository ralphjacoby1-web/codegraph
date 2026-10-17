import { describe, expect, it } from "vitest";
import { displayId, listSymbolSource, parseSymbolRef, resolveSymbolRef, similarNames, type CodeSymbol, type SymbolKind } from "../../src/index.ts";

/** A symbol with what the resolution looks at (id, names, kind, path). */
function sym(path: string, qualifiedName: string, kind: SymbolKind, suffix = ""): CodeSymbol {
  const at = { line: 1, column: 0 };
  const range = { start: at, end: at, startIndex: 0, endIndex: 0 };
  return {
    id: `${path}#${qualifiedName}${suffix}:${kind}`,
    name: qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1),
    qualifiedName,
    kind,
    path,
    language: "typescript",
    range,
    nameRange: range,
    containerId: null,
    signature: qualifiedName,
    exported: true,
    doc: null,
  };
}

const SYMBOLS = [
  sym("src/rank/rank.ts", "resolveFocus", "function"),
  sym("src/cli/rank.ts", "percent", "function"),
  sym("src/cli/map.ts", "percent", "function"),
  sym("src/refs/resolve.ts", "Resolver", "class"),
  sym("src/refs/resolve.ts", "Resolver.moduleTarget", "method"),
  sym("src/App.java", "App.run", "method", "(int)"),
  sym("src/App.java", "App.run", "method", "(String)"),
  sym("src/model.ts", "Box", "interface"),
  sym("src/model.ts", "Box", "variable"),
];
const source = listSymbolSource(SYMBOLS);
const resolve = (input: string, kind?: SymbolKind) => resolveSymbolRef(source, input, kind ? { kind } : {});
const found = async (input: string, kind?: SymbolKind) => {
  const r = await resolve(input, kind);
  return r.status === "found" ? displayId(r.symbol) : r.status;
};

describe("parseSymbolRef y displayId", () => {
  it("separa path y nombre; reconoce ids internos", () => {
    expect(parseSymbolRef("src\\rank\\rank.ts:resolveFocus")).toEqual({ id: null, path: "src/rank/rank.ts", name: "resolveFocus" });
    expect(parseSymbolRef("Resolver.moduleTarget")).toEqual({ id: null, path: null, name: "Resolver.moduleTarget" });
    expect(parseSymbolRef("src/a.ts#Foo.bar:method")).toEqual({ id: "src/a.ts#Foo.bar:method", path: null, name: "" });
  });

  it("el identificador visible lleva el sufijo del id cuando lo hay (sobrecargas)", () => {
    expect(SYMBOLS.map(displayId).slice(5, 7)).toEqual(["src/App.java:App.run(int)", "src/App.java:App.run(String)"]);
  });
});

describe("resolveSymbolRef", () => {
  it("nombre suelto, calificado, path:nombre, path recortado por carpetas e id", async () => {
    expect(await found("resolveFocus")).toBe("src/rank/rank.ts:resolveFocus");
    expect(await found("Resolver.moduleTarget")).toBe("src/refs/resolve.ts:Resolver.moduleTarget");
    expect(await found("src/cli/map.ts:percent")).toBe("src/cli/map.ts:percent");
    expect(await found("cli/map.ts:percent")).toBe("src/cli/map.ts:percent");
    expect(await found("ap.ts:percent")).toBe("not-found"); // "ap.ts" is not a folder boundary of map.ts
    expect(await found("src/rank/rank.ts#resolveFocus:function")).toBe("src/rank/rank.ts:resolveFocus");
  });

  it("sin distinguir mayúsculas solo si no hay coincidencia exacta", async () => {
    expect(await found("RESOLVEFOCUS")).toBe("src/rank/rank.ts:resolveFocus");
  });

  it("ambiguo: los candidatos; se desambigua con path, sufijo de sobrecarga o kind", async () => {
    const r = await resolve("percent");
    expect(r).toMatchObject({ status: "ambiguous", total: 2 });
    expect(await found("App.run")).toBe("ambiguous");
    expect(await found("App.run(String)")).toBe("src/App.java:App.run(String)");
    expect(await found("Box")).toBe("ambiguous");
    expect(await found("Box", "interface")).toBe("src/model.ts:Box");
  });

  it("no encontrado: si el nombre existe en otro lado lo dice; si no, nombres parecidos", async () => {
    expect(await resolve("src/cli/rank.ts:resolveFocus")).toMatchObject({ status: "not-found", reason: "filtered" });
    const typo = await resolve("resolveFocos");
    expect(typo.status === "not-found" && typo.suggestions.map(displayId)).toEqual(["src/rank/rank.ts:resolveFocus"]);
    expect(await resolve("zzz")).toMatchObject({ status: "not-found", reason: "none", suggestions: [] });
  });
});

describe("similarNames", () => {
  it("erratas primero, después los que contienen el texto", () => {
    expect(similarNames(["resolve", "resolveFocus", "resolveRepo", "unrelated"], "resolveFocos")).toEqual(["resolveFocus", "resolve"]);
    expect(similarNames(["moduleTarget", "target"], "Resolver.moduleTarge")).toEqual(["moduleTarget"]);
  });
});
