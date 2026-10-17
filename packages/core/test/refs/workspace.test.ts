import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  extractRepoReferences,
  indexRepo,
  openIndex,
  parsePnpmWorkspace,
  RESOLVER_VERSION,
  workspaceEntries,
  workspaceFromManifests,
  workspacePackageOf,
  type ResolvedReference,
  type Workspace,
} from "../../src/index.ts";
import { openDatabase } from "../../src/store/sqlite/driver.ts";
import { refsOfRepo } from "./helpers.ts";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// A pnpm monorepo: `app` imports `@mono/lib` by name (its index re-exports), by subpath and by
// pattern; `@mono/plain` has `main` and no `exports`. A fixture under test/ has a package.json
// named like a real package: it is not part of the workspace and must not hijack the name.
const MONOREPO: Record<string, string> = {
  "package.json": json({ name: "mono", private: true }),
  "pnpm-workspace.yaml": "# workspace\npackages:\n  - 'packages/*'\n  - \"!packages/ignored\"\n",
  "packages/lib/package.json": json({
    name: "@mono/lib",
    exports: {
      ".": { types: "./dist/index.d.ts", import: "./src/index.ts" },
      "./util": "./src/util.ts",
      "./feature/*": "./src/features/*.ts",
    },
  }),
  "packages/lib/src/index.ts": 'export { helper } from "./helper";\nexport * from "./more";\n',
  "packages/lib/src/helper.ts": "export function helper() { return 1; }\n",
  "packages/lib/src/more.ts": "export function more() { return 2; }\n",
  "packages/lib/src/util.ts": "export function utilFn() { return 3; }\n",
  "packages/lib/src/internal.ts": "export function hidden() { return 4; }\n",
  "packages/lib/src/features/x.ts": "export function featureX() { return 5; }\n",
  "packages/plain/package.json": json({ name: "@mono/plain", main: "src/main.ts" }),
  "packages/plain/src/main.ts": "export function plainMain() { return 6; }\n",
  "packages/plain/src/extra.ts": "export function plainExtra() { return 7; }\n",
  "packages/ignored/package.json": json({ name: "@mono/ignored", main: "index.ts" }),
  "packages/ignored/index.ts": "export function ignoredFn() { return 8; }\n",
  "packages/app/package.json": json({ name: "@mono/app", dependencies: { "@mono/lib": "workspace:*" } }),
  "packages/app/src/main.ts": [
    'import { helper, more } from "@mono/lib";',
    'import { utilFn } from "@mono/lib/util";',
    'import { featureX } from "@mono/lib/feature/x";',
    'import { hidden } from "@mono/lib/src/internal";',
    'import { plainMain } from "@mono/plain";',
    'import { plainExtra } from "@mono/plain/src/extra";',
    'import { ignoredFn } from "@mono/ignored";',
    'import { other } from "@mono/library";',
    'import { chunk } from "lodash";',
    "export function run() { return helper() + more() + utilFn() + featureX() + plainMain() + plainExtra(); }",
    "",
  ].join("\n"),
  "test/fixtures/fake/package.json": json({ name: "@mono/lib", main: "index.ts" }),
  "test/fixtures/fake/index.ts": "export function helper() { return 0; }\n",
};

const APP = "packages/app/src/main.ts";

describe("detección del workspace", () => {
  it("lee packages de pnpm-workspace.yaml: lista en bloque (con o sin sangría), en línea, comentarios y comillas", () => {
    expect(parsePnpmWorkspace("packages:\n  - 'packages/*'\n  # comment\n  - \"apps/**\" # trailing\n  - '!**/test/**'\ncatalog:\n  - nope\n")).toEqual([
      "packages/*",
      "apps/**",
      "!**/test/**",
    ]);
    expect(parsePnpmWorkspace("packages:\n- libs/*\n- tools/*\n")).toEqual(["libs/*", "tools/*"]);
    expect(parsePnpmWorkspace("packages: ['a/*', \"b/*\"]\nother: 1\n")).toEqual(["a/*", "b/*"]);
    expect(parsePnpmWorkspace("onlyBuiltDependencies: []\n")).toEqual([]);
  });

  it("solo cuentan los package.json bajo los globs (con negaciones); la raíz solo si tiene exports", () => {
    const manifests = new Map<string, unknown>([
      ["package.json", { name: "root", workspaces: { packages: ["libs/*", "tools/**", "!tools/legacy"] } }],
      ["libs/a/package.json", { name: "a", main: "index.js" }],
      ["tools/deep/x/package.json", { name: "x" }],
      ["tools/legacy/package.json", { name: "legacy" }],
      ["test/fixtures/a/package.json", { name: "a" }],
    ]);
    const paths = [...manifests.keys()];
    const ws = workspaceFromManifests(paths, manifests, null);
    expect(ws.packages.map((p) => [p.name, p.dir])).toEqual([
      ["a", "libs/a"],
      ["x", "tools/deep/x"],
    ]);
    // A root package with `exports` can import itself by name (Node's self-reference).
    manifests.set("package.json", { name: "root", exports: "./index.js", workspaces: ["libs/*"] });
    expect(workspaceFromManifests(paths, manifests, null).packages.map((p) => p.name)).toEqual(["root", "a"]);
  });

  it("un especificador con el nombre como prefijo no es el paquete (@mono/library ≠ @mono/lib)", () => {
    const ws: Workspace = { patterns: [], packages: [{ name: "@mono/lib", dir: "libs/lib", exports: null, entries: [] }] };
    expect(workspacePackageOf(ws, "@mono/library")).toBeNull();
    expect(workspacePackageOf(ws, "@mono/lib")?.subpath).toBe(".");
    expect(workspacePackageOf(ws, "@mono/lib/a/b")?.subpath).toBe("./a/b");
  });

  it("exports: string, subpaths, patrones, condiciones anidadas y subpaths bloqueados con null", () => {
    const pkg = (exports: unknown, entries: string[] = []): Workspace => ({ patterns: [], packages: [{ name: "p", dir: "pk", exports, entries }] });
    expect(workspaceEntries(pkg("./src/index.ts"), "p")).toEqual(["pk/src/index.ts"]);
    expect(workspaceEntries(pkg("./src/index.ts"), "p/sub")).toEqual([]);
    const map = pkg({
      ".": { node: { import: "./dist/node.js", default: "./src/node.ts" }, default: "./src/index.ts" },
      "./a/*": "./src/a/*.ts",
      "./a/private/*": null,
      "./b": ["./src/b.ts"],
    });
    expect(workspaceEntries(map, "p")).toEqual(["pk/dist/node.js", "pk/src/node.ts", "pk/src/index.ts"]);
    expect(workspaceEntries(map, "p/a/x")).toEqual(["pk/src/a/x.ts"]);
    expect(workspaceEntries(map, "p/a/private/y")).toEqual([]); // the longest pattern wins, and it blocks
    expect(workspaceEntries(map, "p/b")).toEqual(["pk/src/b.ts"]);
    expect(workspaceEntries(map, "p/c")).toEqual([]);
    // Without exports: entry fields, then index; a subpath is a path inside the package.
    expect(workspaceEntries(pkg(null, ["dist/main.js", "src/main.ts"]), "p")).toEqual(["pk/dist/main.js", "pk/src/main.ts", "pk/index"]);
    expect(workspaceEntries(pkg(null), "p/lib/x")).toEqual(["pk/lib/x"]);
    expect(workspaceEntries(pkg(null), "q")).toBeNull();
  });
});

describe("resolución por nombre de paquete del workspace", () => {
  let repo: Awaited<ReturnType<typeof refsOfRepo>>;
  beforeAll(async () => {
    repo = await refsOfRepo(MONOREPO);
  });
  const target = (name: string, kind = "call") => {
    const r = repo.one(APP, { name, kind });
    return { target: r.targetId, strategy: r.strategy, reason: r.reason, external: r.externalModule };
  };

  it("detecta los paquetes del workspace (no el fixture ni el excluido con !)", () => {
    expect(repo.result.workspace.packages.map((p) => [p.name, p.dir])).toEqual([
      ["@mono/app", "packages/app"],
      ["@mono/lib", "packages/lib"],
      ["@mono/plain", "packages/plain"],
    ]);
  });

  it("por nombre: exports → src/index.ts, y de ahí el re-export lleva al símbolo que lo define", () => {
    expect(target("helper", "import")).toMatchObject({ target: "packages/lib/src/helper.ts#helper:function", strategy: "import" });
    expect(target("helper")).toMatchObject({ target: "packages/lib/src/helper.ts#helper:function", strategy: "import" });
    // `export * from "./more"` in the index.
    expect(target("more")).toMatchObject({ target: "packages/lib/src/more.ts#more:function", strategy: "import" });
  });

  it("por subpath exportado y por patrón", () => {
    expect(target("utilFn")).toMatchObject({ target: "packages/lib/src/util.ts#utilFn:function", strategy: "import" });
    expect(target("featureX")).toMatchObject({ target: "packages/lib/src/features/x.ts#featureX:function", strategy: "import" });
  });

  it("sin exports: main para el paquete y el path dentro del paquete para un subpath", () => {
    expect(target("plainMain")).toMatchObject({ target: "packages/plain/src/main.ts#plainMain:function", strategy: "import" });
    expect(target("plainExtra")).toMatchObject({ target: "packages/plain/src/extra.ts#plainExtra:function", strategy: "import" });
  });

  it("un subpath que exports no exporta queda sin resolver (no externo: el paquete es del repo)", () => {
    expect(target("hidden", "import")).toMatchObject({ target: null, strategy: "unresolved", reason: "module-not-found" });
  });

  it("lo que no es del workspace sigue externo: otros paquetes, nombres parecidos y paquetes excluidos", () => {
    expect(target("chunk", "import")).toMatchObject({ strategy: "external", external: "lodash" });
    expect(target("other", "import")).toMatchObject({ strategy: "external", external: "@mono/library" });
    expect(target("ignoredFn", "import")).toMatchObject({ strategy: "external", external: "@mono/ignored" });
  });

  it("el package.json de un fixture con el mismo nombre no le gana al paquete real", () => {
    const helpers = repo.result.references.filter((r: ResolvedReference) => r.targetId?.startsWith("test/fixtures/"));
    expect(helpers).toEqual([]);
  });

  it("variante npm/yarn: workspaces en el package.json raíz, sin pnpm-workspace.yaml", async () => {
    const npm = await refsOfRepo({
      "package.json": json({ name: "root", private: true, workspaces: ["libs/*"] }),
      "libs/core/package.json": json({ name: "core-lib", exports: { ".": "./src/index.ts" } }),
      "libs/core/src/index.ts": 'export { api } from "./api";\n',
      "libs/core/src/api.ts": "export function api() { return 1; }\n",
      "libs/web/package.json": json({ name: "web" }),
      "libs/web/index.ts": 'import { api } from "core-lib";\napi();\n',
    });
    expect(npm.one("libs/web/index.ts", { name: "api", kind: "call" })).toMatchObject({
      targetId: "libs/core/src/api.ts#api:function",
      strategy: "import",
    });
  });
});

describe("RESOLVER_VERSION en el índice", () => {
  let repoDir: string;
  let dbDir: string;
  let dbPath: string;

  beforeAll(async () => {
    repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-ws-repo-"));
    dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-ws-db-"));
    dbPath = path.join(dbDir, "index.db");
    for (const [rel, content] of Object.entries(MONOREPO)) {
      const abs = path.join(repoDir, ...rel.split("/"));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
    }
  });

  afterAll(async () => {
    await fs.rm(repoDir, { recursive: true, force: true });
    await fs.rm(dbDir, { recursive: true, force: true });
  });

  const key = (r: ResolvedReference) => `${r.path}|${r.range.startIndex}|${r.name}|${r.kind}|${r.targetId}|${r.strategy}|${r.reason}`;

  it("el índice resuelve igual que en memoria y guarda la versión del resolver", async () => {
    await indexRepo(repoDir, { dbPath });
    const index = await openIndex(repoDir, { dbPath });
    try {
      expect(index.reader.info.resolverVersion).toBe(RESOLVER_VERSION);
      const memory = (await extractRepoReferences(repoDir)).references.map(key).sort();
      expect((await index.reader.allReferences()).map(key).sort()).toEqual(memory);
    } finally {
      await index.store.close();
    }
  });

  it("con otra versión guardada, index vuelve a resolver sin parsear; después toma el camino rápido", async () => {
    await indexRepo(repoDir, { dbPath });
    // Simulate a snapshot resolved by an older resolver, which sent workspace imports to external.
    const db = openDatabase(dbPath);
    db.run("UPDATE snapshots SET resolver_version = '1'");
    db.run("UPDATE refs SET target_id = NULL, target_path = NULL, strategy = 'external', external_module = '@mono/lib' WHERE target_path LIKE 'packages/lib/%'");
    db.close();

    const again = await indexRepo(repoDir, { dbPath });
    expect(again.resolverChanged).toEqual({ from: "1", to: RESOLVER_VERSION });
    expect(again.run).toMatchObject({ upToDate: false, filesParsed: 0, filesChanged: 0 });
    const index = await openIndex(repoDir, { dbPath });
    try {
      expect(index.reader.info.resolverVersion).toBe(RESOLVER_VERSION);
      const refs = await index.reader.allReferences();
      expect(refs.some((r) => r.targetId === "packages/lib/src/helper.ts#helper:function" && r.path === APP)).toBe(true);
    } finally {
      await index.store.close();
    }

    const third = await indexRepo(repoDir, { dbPath });
    expect(third.resolverChanged).toBeNull();
    expect(third.run.upToDate).toBe(true);
  });
});
