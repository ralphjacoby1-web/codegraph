import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    // Several suites index or parse a fixture repo in beforeAll (tree-sitter WASM, SQLite). That
    // takes ~0.1-1 s, but under heavy load (e.g. an antivirus scanning after an install, when the
    // collect phase took 60 s instead of 25) it once passed the default 10 s and a whole file
    // was skipped. 30 s keeps a slow machine from failing without hiding a real hang.
    hookTimeout: 30_000,
  },
});
