import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listFiles, scanRepo, type ScanResult } from "../src/index.ts";
import { createFixtureRepo, FIXTURE_FILES } from "./fixture.ts";

let root: string;
let result: ScanResult;

beforeAll(async () => {
  root = await createFixtureRepo();
  result = await scanRepo(root);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("scanRepo", () => {
  it("incluye exactamente los archivos esperados, ordenados y con '/'", () => {
    expect(result.files.map((f) => f.path)).toEqual([
      ".gitignore",
      "README.md",
      "notes.xyz",
      "src/.gitignore",
      "src/App.java",
      "src/inner/root-only.ts",
      "src/keep.tmp",
      "src/main.ts",
    ]);
  });

  it("registra cada exclusión con su motivo", () => {
    const excluded = Object.fromEntries(result.excluded.map((e) => [e.path, e.reason]));
    expect(excluded).toEqual({
      "assets/logo.png": "binary",
      "big.txt": "too-large",
      build: "always-excluded",
      "data/blob.dat": "binary",
      "debug.log": "gitignore",
      node_modules: "always-excluded",
      secret: "gitignore",
      "src/cache.tmp": "gitignore",
      "src/generated": "gitignore",
      "src/root-only.ts": "gitignore",
    });
  });

  it("no baja a carpetas excluidas: cuentan como una sola entrada de directorio", () => {
    const dirs = result.excluded.filter((e) => e.isDirectory).map((e) => e.path);
    expect(dirs).toEqual(["build", "node_modules", "secret", "src/generated"]);
  });

  it("detecta lenguaje y deja null si no lo conoce", () => {
    const lang = Object.fromEntries(result.files.map((f) => [f.path, f.language]));
    expect(lang["src/main.ts"]).toBe("typescript");
    expect(lang["src/App.java"]).toBe("java");
    expect(lang["README.md"]).toBe("markdown");
    expect(lang["notes.xyz"]).toBeNull();
  });

  it("calcula tamaño y sha256 del contenido", () => {
    const main = result.files.find((f) => f.path === "src/main.ts");
    const content = FIXTURE_FILES["src/main.ts"] as string;
    expect(main?.sizeBytes).toBe(Buffer.byteLength(content));
    expect(main?.hash).toBe(createHash("sha256").update(content).digest("hex"));
  });

  it("respeta maxFileBytes y extraLanguages", async () => {
    const custom = await scanRepo(root, { maxFileBytes: 2 * 1024 * 1024, extraLanguages: { xyz: "xyzlang" } });
    expect(custom.files.find((f) => f.path === "big.txt")).toBeDefined();
    expect(custom.files.find((f) => f.path === "notes.xyz")?.language).toBe("xyzlang");
  });
});

describe("listFiles", () => {
  it("devuelve solo los archivos de scanRepo", async () => {
    expect(await listFiles(root)).toEqual(result.files);
  });
});
