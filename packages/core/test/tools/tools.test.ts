import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createToolContext, indexRepo, runTool, toolDefinitions, TOOLS, type ToolContext } from "../../src/index.ts";

// A small repo: `helper` used from two files, two functions named `format` (ambiguous), a class
// with members, a big generated file (truncation and pages), a secrets file that is not ignored,
// an ignored file, and a markdown file with text for grep (and a long run of "a" for the ReDoS test).
const BIG_LINES = 300;
const FILES: Record<string, string> = {
  ".gitignore": "ignored.ts\n",
  ".env": "SECRET=hunter2\n",
  ".env.example": "SECRET=\n",
  "ignored.ts": "export function hidden() { return 0; }\n",
  "notes.md": `# Notes\nTODO: remove the legacy path\n${"a".repeat(40)}!\n`,
  "src/core.ts": [
    "/** Adds one to a number. */",
    "export function helper(x: number): number {",
    "  return x + 1;",
    "}",
    "",
    "/** A thing that runs. */",
    "export class Thing {",
    "  run(): number {",
    "    return helper(1);",
    "  }",
    "  stop(): void {}",
    "}",
    "",
    "export const LIMIT = 10;",
    "",
  ].join("\n"),
  "src/a.ts": [
    'import { helper } from "./core";',
    "export function format(n: number): string {",
    "  return String(helper(n));",
    "}",
    "",
  ].join("\n"),
  "src/b.ts": ['import { helper } from "./core";', "export function format(s: string): string {", "  return s + helper(2);", "}", ""].join("\n"),
  "src/big.ts": Array.from({ length: BIG_LINES }, (_, i) => `export function fn${String(i).padStart(3, "0")}(): number { return ${i}; }`).join("\n") + "\n",
};

let repoDir: string;
let dbDir: string;
let ctx: ToolContext;

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-tools-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-tools-db-"));
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(repoDir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  await indexRepo(repoDir, { dbPath: path.join(dbDir, "index.db") });
  ctx = createToolContext(repoDir, { dbPath: path.join(dbDir, "index.db") });
});

afterAll(async () => {
  await ctx.close();
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(dbDir, { recursive: true, force: true });
});

const call = (name: string, args: unknown, context = ctx) => runTool(context, name, args);

describe("registro", () => {
  it("seis tools con prefijo code_, descripción y JSON Schema de un objeto cerrado", () => {
    const defs = toolDefinitions();
    expect(defs.map((d) => d.name)).toEqual(["code_repo_map", "code_find_symbol", "code_get_symbol", "code_references", "code_read_file", "code_grep"]);
    for (const d of defs) {
      expect(d.description.length).toBeGreaterThan(100);
      expect(d.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
      expect(d.inputSchema).not.toHaveProperty("$schema");
    }
    // Every example of every tool is valid against its own schema.
    for (const t of TOOLS) for (const e of t.examples) expect(t.schema.safeParse(e).success, `${t.name} ${JSON.stringify(e)}`).toBe(true);
  });
});

describe("cada tool en su caso normal", () => {
  it("code_repo_map: el mapa con su encabezado; con path, solo ese subárbol", async () => {
    const r = await call("code_repo_map", {});
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^Repo map — \d+ definitions in \d+ files:/);
    expect(r.text).toContain("src/core.ts:");
    expect(r.text).toContain("│export function helper(x: number): number");
    const sub = await call("code_repo_map", { path: "src/a.ts" });
    expect(sub.text).toContain("src/a.ts:");
    expect(sub.text).not.toContain("src/core.ts:");
  });

  it("code_find_symbol: por subcadena (exactas primero), prefijo calificado, listado de un archivo y detailed", async () => {
    const r = await call("code_find_symbol", { query: "help" });
    expect(r.text.split("\n")[1]).toBe("src/core.ts:helper  function  L2  export function helper(x: number): number");
    const members = await call("code_find_symbol", { query: "Thing.", match: "prefix" });
    expect(members.text).toContain("src/core.ts:Thing.run  method  L8");
    expect(members.text).toContain("src/core.ts:Thing.stop  method  L11");
    const outline = await call("code_find_symbol", { path: "src/core.ts" });
    expect(outline.text.split("\n").slice(1).map((l) => l.split("  ")[0])).toEqual([
      "src/core.ts:helper",
      "src/core.ts:Thing",
      "src/core.ts:Thing.run",
      "src/core.ts:Thing.stop",
      "src/core.ts:LIMIT",
    ]);
    const detailed = await call("code_find_symbol", { query: "run", match: "exact", response_format: "detailed" });
    expect(detailed.text).toContain("    In: src/core.ts:Thing (class)");
    const onlyClasses = await call("code_find_symbol", { path: "src/core.ts", kind: "class" });
    expect(onlyClasses.text).toMatch(/^1 definitions found \(kind class, under src\/core\.ts\):\nsrc\/core\.ts:Thing {2}class/);
  });

  it("code_get_symbol: el código numerado con su doc; una clase lista sus miembros, detailed muestra el cuerpo", async () => {
    const r = await call("code_get_symbol", { symbol: "helper" });
    expect(r.text).toBe(
      [
        // The location is printed ready to cite (`path:start-end`), next to the identifier tools take.
        "src/core.ts:helper — function at src/core.ts:2-4, exported",
        "Doc: Adds one to a number.",
        "2│export function helper(x: number): number {",
        "3│  return x + 1;",
        "4│}",
      ].join("\n"),
    );
    const cls = await call("code_get_symbol", { symbol: "Thing" });
    expect(cls.text).toContain(" 8│  run(): number");
    expect(cls.text).toContain('Read one with symbol "src/core.ts:Thing.run"');
    expect(cls.text).not.toContain("return helper(1);");
    const full = await call("code_get_symbol", { symbol: "src/core.ts:Thing", response_format: "detailed" });
    expect(full.text).toContain(" 9│    return helper(1);");
    const member = await call("code_get_symbol", { symbol: "Thing.run" });
    expect(member.text).toContain("In: src/core.ts:Thing (class)");
  });

  it("code_references: entrantes agrupadas por definición, cada una con su path:línea y la línea de código; salientes con el destino", async () => {
    const r = await call("code_references", { symbol: "helper" });
    expect(r.text.split("\n")[0]).toBe("src/core.ts:helper — 3 uses in 3 files (+2 imports, not listed):");
    expect(r.text).toContain("  in format:\n    src/a.ts:3  call  return String(helper(n));");
    expect(r.text).toContain("  in Thing.run:\n    src/core.ts:9  call  return helper(1);");
    const detailed = await call("code_references", { symbol: "helper", response_format: "detailed" });
    expect(detailed.text).toContain('src/a.ts:1  import  import { helper } from "./core";');
    const out = await call("code_references", { symbol: "src/b.ts:format", direction: "outgoing" });
    expect(out.text).toContain("src/b.ts:3  call  return s + helper(2);  → src/core.ts:helper");
    const filtered = await call("code_references", { symbol: "helper", path: "src/a.ts" });
    expect(filtered.text.split("\n")[0]).toBe("src/core.ts:helper — 1 uses in 1 files under src/a.ts (+1 imports, not listed):");
  });

  it("code_read_file: un rango con números de línea; un directorio se lista (los secretos marcados)", async () => {
    const r = await call("code_read_file", { path: "src/core.ts", start_line: 7, end_line: 9 });
    expect(r.text).toBe("src/core.ts:7-9 (the file has 14 lines):\n7│export class Thing {\n8│  run(): number {\n9│    return helper(1);");
    const dir = await call("code_read_file", { path: "src" });
    expect(dir.text).toContain("  core.ts  (");
    const root = await call("code_read_file", { path: "" });
    expect(root.text).toContain("  src/  (4 files)");
    expect(root.text).toMatch(/ {2}\.env {2}\(\d+ B, sensitive: content not readable\)/);
    expect(root.text).not.toContain("ignored.ts");
  });

  it("code_grep: literal y regex, con la definición que contiene cada línea y contexto", async () => {
    const r = await call("code_grep", { pattern: "helper(", path: "src" });
    expect(r.text.split("\n")[0]).toBe('4 matches in 3 files for "helper(" under src:');
    // Each match starts with its location, ready to cite; files are separated by a blank line.
    expect(r.text).toContain("src/a.ts:3 [format]: return String(helper(n));");
    expect(r.text).toMatch(/\n\nsrc\/b\.ts:3 \[format\]: /);
    const re = await call("code_grep", { pattern: String.raw`fn\d+7\(`, regex: true, limit: 3 });
    expect(re.text).toContain("src/big.ts:8 [fn007]: export function fn007(): number { return 7; }");
    const ctxLines = await call("code_grep", { pattern: "TODO", context_lines: 1 });
    expect(ctxLines.text).toContain("notes.md-1- # Notes\nnotes.md:2: TODO: remove the legacy path\nnotes.md-3- aaaa");
    expect(ctxLines.text).toContain("1 sensitive file(s) skipped");
    const none = await call("code_grep", { pattern: "no such text anywhere" });
    expect(none).toMatchObject({ isError: false });
    expect(none.text).toMatch(/^No matches for "no such text anywhere"\./);
  });
});

describe("nombres de símbolos", () => {
  it("un nombre ambiguo devuelve los candidatos (no es error); con el path se elige uno", async () => {
    const r = await call("code_get_symbol", { symbol: "format" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('"format" matches 2 definitions. Call again with one of these as `symbol`:');
    expect(r.text).toContain("src/a.ts:format  function  L2");
    expect(r.text).toContain("src/b.ts:format  function  L2");
    const chosen = await call("code_get_symbol", { symbol: "a.ts:format" });
    expect(chosen.text.split("\n")[0]).toBe("src/a.ts:format — function at src/a.ts:2-4, exported");
  });

  it("un nombre inexistente sugiere parecidos; sin mayúsculas también se encuentra", async () => {
    const r = await call("code_get_symbol", { symbol: "helpr" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('No definition named "helpr" in the index.\nSimilar names:\n  src/core.ts:helper');
    expect((await call("code_get_symbol", { symbol: "HELPER" })).text.split("\n")[0]).toBe("src/core.ts:helper — function at src/core.ts:2-4, exported");
    const wrongPath = await call("code_references", { symbol: "src/a.ts:helper" });
    expect(wrongPath.text).toContain('No definition "src/a.ts:helper" with that path or kind. Definitions with that name:\n  src/core.ts:helper');
  });

  it("un foco ambiguo en el mapa es un error con los candidatos", async () => {
    const r = await call("code_repo_map", { focus: ["format"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("`focus`");
    expect(r.text).toContain("src/a.ts:format");
  });
});

describe("límites y paginación", () => {
  let small: ToolContext;
  beforeAll(() => {
    small = createToolContext(repoDir, { dbPath: path.join(dbDir, "index.db"), limits: { maxResponseTokens: 400 } });
  });
  afterAll(async () => {
    await small.close();
  });

  it("un archivo largo se corta con el aviso de cómo seguir, y start_line continúa exactamente ahí", async () => {
    const r = await call("code_read_file", { path: "src/big.ts" }, small);
    expect(r.truncated).toBe(true);
    expect(r.tokens).toBeLessThanOrEqual(400);
    const match = /Continue with start_line (\d+)\.\]/.exec(r.text);
    expect(match).not.toBeNull();
    const next = Number(match?.[1]);
    const lastShown = r.text.split("\n").filter((l) => /^\s*\d+│/.test(l)).pop();
    expect(Number(lastShown?.split("│")[0])).toBe(next - 1);
    const page2 = await call("code_read_file", { path: "src/big.ts", start_line: next }, small);
    expect(page2.text.split("\n")[1]).toMatch(new RegExp(String.raw`^\s*${next}│`));
  });

  it("find_symbol pagina con offset: las páginas no se pisan ni dejan huecos", async () => {
    const page1 = await call("code_find_symbol", { query: "fn", match: "prefix", limit: 50 });
    expect(page1.text).toContain(`[Showing 1-50 of ${BIG_LINES}. Next page: offset=50.`);
    const page2 = await call("code_find_symbol", { query: "fn", match: "prefix", limit: 50, offset: 50 });
    const ids = (t: string) => t.split("\n").filter((l) => l.startsWith("src/")).map((l) => l.split("  ")[0]);
    const all = await Promise.all([0, 50, 100].map((offset) => call("code_find_symbol", { query: "fn", match: "prefix", limit: 50, offset })));
    expect(ids(page2.text)).toEqual(ids(all[1]?.text ?? ""));
    const seen = all.flatMap((p) => ids(p.text));
    expect(new Set(seen).size).toBe(150);
  });

  it("si el presupuesto corta antes que limit, el aviso da el offset real", async () => {
    const r = await call("code_find_symbol", { query: "fn", match: "prefix", limit: 50 }, small);
    const next = Number(/Next page: offset=(\d+)/.exec(r.text)?.[1]);
    expect(next).toBeGreaterThan(0);
    expect(next).toBeLessThan(50);
    expect(r.text.split("\n").filter((l) => l.startsWith("src/"))).toHaveLength(next);
  });

  it("grep pagina sin contar todo: 'more' y el siguiente offset", async () => {
    const r = await call("code_grep", { pattern: "return", path: "src/big.ts", limit: 10 });
    expect(r.text.split("\n")[0]).toBe('Matches 1-10 for "return" under src/big.ts (there are more):');
    expect(r.text).toContain("Next page: offset=10.");
    const next = await call("code_grep", { pattern: "return", path: "src/big.ts", limit: 10, offset: 10 });
    expect(next.text).toContain("src/big.ts:11 [fn010]:");
    expect(next.text).not.toContain("src/big.ts:10 [fn009]:");
  });
});

describe("seguridad: solo archivos del índice dentro del repo", () => {
  it.each([
    ["/etc/passwd", /must be relative to the repository root/],
    ["C:\\Windows\\win.ini", /must be relative to the repository root/],
    ["../outside.ts", /cannot contain "\.\."/],
    ["src/../../x.ts", /cannot contain "\.\."/],
    ["ignored.ts", /not a file or directory of the index.*ignored by \.gitignore/],
    ["nope/missing.ts", /not a file or directory of the index/],
  ])("code_read_file rechaza %s", async (p, message) => {
    const r = await call("code_read_file", { path: p });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(message);
  });

  it("un archivo de secretos está en el índice pero su contenido nunca se muestra", async () => {
    const r = await call("code_read_file", { path: ".env" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("looks like a secrets file");
    expect(r.text).not.toContain("hunter2");
    const example = await call("code_read_file", { path: ".env.example" });
    expect(example.isError).toBe(false);
    const grep = await call("code_grep", { pattern: "hunter2" });
    expect(grep.text).not.toContain("SECRET=hunter2");
    expect(grep.text).toContain("sensitive file(s) skipped");
  });

  it("una regex patológica no cuelga (RE2, tiempo lineal); una inválida es un error que explica RE2", async () => {
    const started = performance.now();
    const r = await call("code_grep", { pattern: "(a+)+$", regex: true });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(r.isError).toBe(false);
    const bad = await call("code_grep", { pattern: "a(b", regex: true });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("not a valid RE2 regular expression");
    const backref = await call("code_grep", { pattern: String.raw`(a)\1`, regex: true });
    expect(backref.text).toContain("RE2 has no backreferences");
  });
});

describe("errores accionables", () => {
  it("argumentos inválidos según el schema: qué campo, qué se esperaba y un ejemplo válido", async () => {
    const r = await call("code_find_symbol", { query: "x", match: "fuzzy", querry: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Error: invalid arguments for code_find_symbol:");
    expect(r.text).toContain("`match`: Invalid option");
    expect(r.text).toContain('Unrecognized key: "querry"');
    expect(r.text).toContain('Example: {"query":"resolveFocus"}');
    expect((await call("code_get_symbol", {})).text).toContain("`symbol`");
    expect((await call("code_find_symbol", {})).text).toContain("Give `query`");
    expect((await call("code_read_file", { path: "src/core.ts", start_line: 5, end_line: 2 })).text).toContain("`end_line` must be greater");
    expect((await call("code_read_file", { path: "src/core.ts", start_line: 99 })).text).toContain("past the end of src/core.ts, which has 14 lines");
    expect((await call("code_grep", "{not json")).text).toContain("must be a JSON object");
    expect((await call("code_nope", {})).text).toContain("unknown tool");
  });

  it("sin índice: un error que dice qué comando correr", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-tools-empty-"));
    const noIndex = createToolContext(empty, { dbPath: path.join(dbDir, "missing.db") });
    try {
      const r = await call("code_repo_map", {}, noIndex);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("has no index");
      expect(r.text).toContain(`Run: pnpm codegraph index ${empty}`);
    } finally {
      await noIndex.close();
      await fs.rm(empty, { recursive: true, force: true });
    }
  });
});

describe("archivos modificados después de indexar", () => {
  it("se avisa que las líneas pueden estar corridas, sin reindexar", async () => {
    const file = path.join(repoDir, "src", "core.ts");
    const original = await fs.readFile(file, "utf8");
    await fs.writeFile(file, `// a new first line\n${original}`);
    try {
      const r = await call("code_get_symbol", { symbol: "helper" });
      expect(r.text).toContain("src/core.ts changed since the repository was indexed: line numbers from the index may be off");
      expect(r.text).toContain(`pnpm codegraph index ${repoDir}`);
      const grep = await call("code_grep", { pattern: "helper(1)" });
      // Matches carry their own `path:line` (no file header line): the warning goes in the closing note.
      expect(grep.text).toContain("[Note: src/core.ts changed since the repository was indexed");
      const refs = await call("code_references", { symbol: "helper" });
      expect(refs.text).toContain("[Note: src/core.ts changed since the repository was indexed");
      const read = await call("code_read_file", { path: "src/core.ts", start_line: 1, end_line: 2 });
      expect(read.text).toContain("changed since the repository was indexed");
    } finally {
      await fs.writeFile(file, original);
    }
    expect((await call("code_get_symbol", { symbol: "helper" })).text).not.toContain("changed since");
  });
});

describe("determinismo", () => {
  it("la misma llamada da el mismo texto", async () => {
    const calls: [string, unknown][] = [
      ["code_repo_map", { tokens: 512 }],
      ["code_find_symbol", { query: "fn", match: "prefix" }],
      ["code_get_symbol", { symbol: "Thing" }],
      ["code_references", { symbol: "helper", response_format: "detailed" }],
      ["code_read_file", { path: "src" }],
      ["code_grep", { pattern: "return", limit: 20 }],
    ];
    for (const [name, args] of calls) expect((await call(name, args)).text, name).toBe((await call(name, args)).text);
  });
});
