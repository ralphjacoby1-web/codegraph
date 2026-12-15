/**
 * Phase 8 debug commands (they stay forever):
 * - `codegraph tools [--json]`: the tools an LLM gets — name, description, JSON Schema, examples.
 * - `codegraph tool <repo> <name> [args…]`: runs one tool and prints EXACTLY the text the model
 *   would receive; below, separated, its tokens (approximate and real cl100k), whether it was
 *   truncated or an error, and the time.
 *
 * Arguments: a JSON object (`'{"query": "resolve"}'`), or `key=value` pairs, which are easier to
 * type in PowerShell, where quotes inside arguments get mangled (`query=resolve match=prefix`).
 * Values are read as JSON when they parse (numbers, booleans, arrays), else as plain strings.
 */
import { ALL_TOOLS, createToolContext, jsonSchemaOf, runTool, TOOLS, toolDefinitions, type Tool } from "@codegraph/core";
import type { Command } from "commander";
import { getEncoding } from "js-tiktoken";

export function registerToolsCommands(program: Command): void {
  program
    .command("tools")
    .description("Lista las tools para el LLM: nombre, descripción, schema de entrada y ejemplos")
    .option("--json", "las definiciones tal como se le pasan al modelo (name, description, inputSchema)")
    .option("--short", "Una linea por tool: para qué sirve y sus argumentos (* = obligatorio")
    .action((opts: { json?: boolean; short?: boolean}) => {
      if (opts.json) {
        console.log(JSON.stringify(toolDefinitions(), null, 2));
        return;
      }
      if (opts.short) {
        console.log(ALL_TOOLS.map(formatShort).join("\n\n"));
        return;
      }
      const blocks = TOOLS.map((tool) =>
        [
          `── ${tool.name} ${"─".repeat(Math.max(0, 68 - tool.name.length))}`,
          tool.description,
          "",
          "Schema:",
          indent(JSON.stringify(jsonSchemaOf(tool), null, 2)),
          "Ejemplos:",
          ...tool.examples.map((e) => `  ${JSON.stringify(e)}`),
        ].join("\n"),
      );
      console.log(`${TOOLS.length} tools\n\n${blocks.join("\n\n")}`);
    });

  program
    .command("tool")
    .description("Ejecuta una tool sobre un repo indexado e imprime exactamente lo que recibiría el modelo")
    .argument("<repo>", "path local o URL del repo (ya indexado con `codegraph index`)")
    .argument("<nombre>", "nombre de la tool (ver `codegraph tools`)")
    .argument("[args...]", "argumentos: un objeto JSON, o pares clave=valor")
    .action(async (repo: string, name: string, rawArgs: string[]) => {
      const args = parseArgs(rawArgs);
      const ctx = createToolContext(repo);
      try {
        const result = await runTool(ctx, name, args);
        process.stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
        const cl100k = getEncoding("cl100k_base").encode(result.text).length;
        console.log(
          [
            "",
            "─".repeat(72),
            `Tokens: ${result.tokens} (aprox. caracteres/3) · cl100k real: ${cl100k} · ` +
              `truncado: ${result.truncated ? "sí" : "no"} · error: ${result.isError ? "sí" : "no"} · ${Math.round(result.ms)} ms`,
          ].join("\n"),
        );
        if (result.isError) process.exitCode = 1;
      } finally {
        await ctx.close();
      }
    });
}

/** `['{"a":1}']` → the object; `['a=1', 'b=x']` → { a: 1, b: "x" }; nothing → {}. */
function parseArgs(raw: readonly string[]): unknown {
  if (raw.length === 0) return {};
  const joined = raw.join(" ").trim();
  if (joined.startsWith("{")) return joined; // runTool parses it (and explains if it is not valid JSON)
  const out: Record<string, unknown> = {};
  for (const pair of raw) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`argumento "${pair}": usá un objeto JSON o pares clave=valor (ej.: query=resolve match=prefix)`);
    const value = pair.slice(eq + 1);
    try {
      out[pair.slice(0, eq)] = JSON.parse(value);
    } catch {
      out[pair.slice(0, eq)] = value;
    }
  }
  return out;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n");
}

function formatShort(tool: Tool): string {
  const schema = jsonSchemaOf(tool) as {
    properties?: Record<string, { enum?: unknown[]; default?: unknown }>;
    required?: string[];
  };

  const required = new Set(schema.required ?? []);
  const args = Object.entries(schema.properties ?? {}).map(([name, prop]) => {
    let arg = required.has(name) ? `${name}*` : name;
    if (prop.enum) arg += ` (${prop.enum.join("|")})`;
    else if (prop.default !== undefined) arg += ` (default ${JSON.stringify(prop.default)})`;
    return arg;
  });
  const summary = tool.description.trim().split(/(?<=\.)\s/)[0];
  return `${tool.name}\n  ${summary}\n  args: ${args.join(", ") || "—"}`;
}
