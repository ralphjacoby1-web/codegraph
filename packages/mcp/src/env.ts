/**
 * Loads the project's `.env` (and `<codegraph home>/.env`) for the MCP server launched by a client,
 * like the CLI does (packages/cli/src/env.ts): OPENAI_API_KEY for code_search_semantic with OpenAI
 * vectors, OLLAMA_HOST, CODEGRAPH_HOME… A variable already set in the client's config wins.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codegraphHome } from "@codegraph/core";

/** Root of the codegraph project: packages/mcp/src → ../../.. */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export function loadProjectEnv(): string[] {
  const loaded: string[] = [];
  for (const file of [path.join(PROJECT_ROOT, ".env"), path.join(codegraphHome(), ".env")]) {
    if (!fs.existsSync(file)) continue;
    process.loadEnvFile(file);
    loaded.push(file);
  }
  return loaded;
}
