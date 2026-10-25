import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatasetError, loadDataset, selectCases } from "../src/index.ts";

let dir: string;
const SHA = "a".repeat(40);

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-eval-dataset-"));
  await fs.mkdir(path.join(dir, "repo"));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function write(name: string, text: string): Promise<string> {
  const file = path.join(dir, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  return file;
}

const VALID = `
repo:
  name: demo
  source: repo            # relative to this file
  commit: ${SHA}
  language: typescript
cases:
  - id: demo-flow
    set: dev
    type: flow
    question: "¿Qué pasa cuando llamo a run?"
    tags: [x]
    confidence: high
    expected:
      locations:
        - { path: src/a.ts, symbol: run }
        - { path: src/a.ts, lines: 3-5 }
        - { path: src/b.ts, lines: 7 }
        - { path: README.md }
      facts:
        - { id: does-x, text: It does X before Y. }
      forbidden:
        - { id: says-z, text: It does Z. }
  - id: demo-absent
    set: holdout
    type: absent
    question: "¿Dónde está la autenticación?"
    confidence: medium
    expected:
      facts:
        - { id: not-there, text: There is no authentication. }
`;

describe("dataset", () => {
  it("un archivo válido: rangos de líneas normalizados, source resuelto, conjuntos y hash estable", async () => {
    const file = await write("valid/demo.yaml", VALID);
    await fs.mkdir(path.join(dir, "valid", "repo"), { recursive: true });
    const ds = await loadDataset(path.dirname(file));
    expect(ds.repos).toEqual([{ name: "demo", source: path.join(dir, "valid", "repo"), commit: SHA, language: "typescript", file: expect.stringContaining("demo.yaml") }]);
    expect(ds.cases.map((c) => [c.id, c.repo, c.set])).toEqual([
      ["demo-flow", "demo", "dev"],
      ["demo-absent", "demo", "holdout"],
    ]);
    expect(ds.cases[0]?.expected.locations.map((l) => l.lines ?? l.symbol ?? l.path)).toEqual(["run", { start: 3, end: 5 }, { start: 7, end: 7 }, "README.md"]);
    expect(ds.cases[1]?.tags).toEqual([]);
    expect(selectCases(ds, "holdout").map((c) => c.id)).toEqual(["demo-absent"]);
    expect((await loadDataset(file)).hash).toBe(ds.hash);
  }, 30_000);

  it("casos mal formados: todos los problemas juntos, con archivo, caso y campo", async () => {
    await fs.mkdir(path.join(dir, "bad", "repo"), { recursive: true });
    const file = await write(
      "bad/one.yaml",
      `
repo:
  name: Demo Repo
  source: repo
  commit: abc123
  language: cobol
cases:
  - id: ok-id
    set: dev
    type: guess
    question: "?"
    confidence: high
    expected:
      locations:
        - { path: src/a.ts, symbol: run, lines: 3-5 }
        - { path: src/a.ts, lines: "40-3" }
        - { path: ../outside.ts }
      facts: []
`,
    );
    const err = (await loadDataset(file).catch((e: unknown) => e)) as DatasetError;
    expect(err).toBeInstanceOf(DatasetError);
    const text = err.issues.join("\n");
    expect(text).toContain("repo.name: lowercase name");
    expect(text).toContain("repo.commit: the full 40-character commit sha");
    expect(text).toContain("repo.language:");
    expect(text).toContain("cases[0] (ok-id) › type:");
    expect(text).toContain("cases[0] (ok-id) › question:");
    expect(text).toContain("cases[0] (ok-id) › expected.locations[0]: a location is a symbol OR a line range, not both");
    expect(text).toContain('cases[0] (ok-id) › expected.locations[1].lines: "40-3" is not a line range');
    expect(text).toContain("cases[0] (ok-id) › expected.locations[2].path: repo-relative path with /");
    expect(text).toContain("cases[0] (ok-id) › expected.facts: at least one key fact");
  });

  it("reglas entre casos y archivos: ids repetidos, ubicaciones según el tipo, source inexistente", async () => {
    await write("cross/a.yaml", VALID);
    await write(
      "cross/b.yaml",
      VALID.replace("name: demo", "name: demo2")
        .replace("source: repo", "source: no-such-dir")
        .replace("id: demo-absent", "id: demo-locate")
        .replace("type: absent", "type: locate")
        .replace("id: says-z", "id: does-x"),
    );
    await fs.mkdir(path.join(dir, "cross", "repo"), { recursive: true });
    const err = (await loadDataset(path.join(dir, "cross")).catch((e: unknown) => e)) as DatasetError;
    const text = err.issues.join("\n");
    expect(text).toContain('b.yaml › repo.source: "no-such-dir" no es una URL git ni un directorio');
    expect(text).toContain("b.yaml › cases[0] (demo-flow) › id: repetido");
    expect(text).toContain('b.yaml › cases[0] (demo-flow) › expected: el id "does-x" está repetido entre facts y forbidden');
    expect(text).toContain('b.yaml › cases[1] (demo-locate) › expected.locations: una pregunta "locate" necesita al menos una ubicación esperada');
  });

  it("YAML roto o carpeta vacía: error claro", async () => {
    await write("broken/x.yaml", "repo: [unclosed\n");
    await expect(loadDataset(path.join(dir, "broken"))).rejects.toThrow(/YAML inválido/);
    await fs.mkdir(path.join(dir, "empty"), { recursive: true });
    await expect(loadDataset(path.join(dir, "empty"))).rejects.toThrow(/no hay archivos \.yaml/);
  });
});
