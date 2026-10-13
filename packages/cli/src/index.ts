#!/usr/bin/env tsx
import { Command } from "commander";
import { registerAstCommand } from "./commands/ast.ts";
import { registerFilesCommand } from "./commands/files.ts";

const program = new Command()
  .name("codegraph")
  .description("Indexa un repositorio de código y permite hacerle preguntas")
  .version("0.0.0");

registerFilesCommand(program);
registerAstCommand(program);

program.parseAsync().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
