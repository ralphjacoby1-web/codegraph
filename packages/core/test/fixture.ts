import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Small fake repo used by the tests. It is generated in a temp dir instead of being committed:
 * a .gitignore or a node_modules inside the fixture would make THIS project's git ignore exactly
 * the files we want to test.
 */
export const FIXTURE_FILES: Record<string, string | Uint8Array> = {
  ".gitignore": "*.log\nsecret/\n",
  "README.md": "# fixture\n",
  "notes.xyz": "lenguaje desconocido\n",
  "debug.log": "ignorado por *.log\n",
  "secret/key.txt": "carpeta ignorada por la raíz\n",
  "src/.gitignore": "generated/\n*.tmp\n!keep.tmp\n/root-only.ts\n",
  "src/main.ts": "export const x = 1;\n",
  "src/App.java": "class App {}\n",
  "src/keep.tmp": "re-incluido con !keep.tmp\n",
  "src/cache.tmp": "ignorado por src/.gitignore\n",
  "src/root-only.ts": "ignorado: /root-only.ts está anclado a src/\n",
  "src/inner/root-only.ts": "NO ignorado: el patrón anclado solo aplica a src/\n",
  "src/generated/out.ts": "carpeta ignorada por src/.gitignore\n",
  "node_modules/lib/index.js": "module.exports = 1;\n",
  "build/out.js": "compiled\n",
  "assets/logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "data/blob.dat": new Uint8Array([0x01, 0x02, 0x00, 0x03]),
  "big.txt": "a".repeat(1024 * 1024 + 100),
};

export async function createFixtureRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-fixture-"));
  for (const [rel, content] of Object.entries(FIXTURE_FILES)) {
    const abs = path.join(root, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  return root;
}
