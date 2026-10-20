/**
 * Loads `.env` files into the environment when the CLI starts, so secrets like
 * ANTHROPIC_API_KEY can live in a file instead of the shell.
 *
 * Files, in order (both optional):
 * 1. `.env` at the root of the codegraph project (next to `.env.example`), found from this file's
 *    location, so it works whatever directory the command runs from;
 * 2. `.env` in the codegraph home (`~/.codegraph`, or CODEGRAPH_HOME), for an installed CLI.
 *
 * Node's own `process.loadEnvFile` reads them (no dependency): it never overrides a variable that
 * is already set, so the real environment wins over the file, and the first file wins over the
 * second. `.env` is ignored by git; the tools of phase 8 also refuse to show `.env` files.
 *
 * Only the CLI does this: `core` and `agent` just read `process.env` (loading configuration is
 * the application's job, not the library's).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codegraphHome } from "@codegraph/core";

/** Root of the codegraph project: packages/cli/src → ../../.. */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Loads the `.env` files that exist; returns their paths (for diagnostics). */
export function loadDotEnv(): string[] {
  const loaded: string[] = [];
  for (const file of [path.join(PROJECT_ROOT, ".env"), path.join(codegraphHome(), ".env")]) {
    if (!fs.existsSync(file)) continue;
    process.loadEnvFile(file);
    loaded.push(file);
  }
  return loaded;
}
