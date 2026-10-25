#!/usr/bin/env tsx
/**
 * codegraph CLI entry point.
 *
 * The CLI is a thin adapter: each command calls functions from `@codegraph/core` and only
 * formats their output. Every phase adds one debug command that stays forever.
 */
import { Command } from "commander";
import { registerAskCommand } from "./commands/ask.ts";
import { registerAstCommand } from "./commands/ast.ts";
import { registerEvalCommands } from "./commands/eval.ts";
import { registerFilesCommand } from "./commands/files.ts";
import { registerIndexCommand } from "./commands/index.ts";
import { registerMapCommand } from "./commands/map.ts";
import { registerRankCommand } from "./commands/rank.ts";
import { registerMcpCommand } from "./commands/mcp.ts";
import { registerRefsCommand } from "./commands/refs.ts";
import { registerSemanticCommands } from "./commands/semantic.ts";
import { registerSymbolsCommand } from "./commands/symbols.ts";
import { registerToolsCommands } from "./commands/tools.ts";
import { loadDotEnv } from "./env.ts";

// Secrets (ANTHROPIC_API_KEY) can live in a .env file; see env.ts and .env.example.
loadDotEnv();

const program = new Command()
  .name("codegraph")
  .description("Indexa un repositorio de código y permite hacerle preguntas")
  .version("0.0.0");

registerFilesCommand(program);
registerAstCommand(program);
registerSymbolsCommand(program);
registerRefsCommand(program);
registerIndexCommand(program);
registerRankCommand(program);
registerMapCommand(program);
registerToolsCommands(program);
registerAskCommand(program);
registerEvalCommands(program);
registerSemanticCommands(program);
registerMcpCommand(program);

// parseAsync because the command actions are async; any error ends up here with a clean message.
program.parseAsync().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
