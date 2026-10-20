/**
 * `pnpm test:live`: the tests that call real models (packages/agent/test/live.test.ts).
 * Loads `.env` if there is one (OPENAI_API_KEY, ANTHROPIC_API_KEY, OLLAMA_HOST) and sets
 * CODEGRAPH_LIVE=1, the switch those tests need: plain `pnpm test` never runs them (slow, or they
 * cost money). Extra arguments go to vitest: `pnpm test:live -t OpenAI` runs only that suite.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");
const result = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "packages/agent/test/live.test.ts", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, CODEGRAPH_LIVE: "1" },
});
process.exit(result.status ?? 1);
