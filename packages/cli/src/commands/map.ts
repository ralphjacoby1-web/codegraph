/**
 * `codegraph map <repo>` — phase 7 debug command: the repo map (the most important files and
 * signatures, within a token budget), as an LLM would get it. Reads the index; never indexes.
 *
 * The map goes first, exactly as it would go in a prompt; the stats go below, after a separator.
 * `--tokenizer` picks the counter the budget is measured with: the core's approximation (default)
 * or a real OpenAI tokenizer (js-tiktoken). The stats always show the real cl100k count too, to see
 * the margin of the approximation.
 */
import path from "node:path";
import {
  approxTokens,
  buildRepoMap,
  DEFAULT_MAP_TOKENS,
  openIndex,
  RANK_VERSION,
  resolveFocus,
  type RepoMap,
  type TestCodeMode,
  type TokenCounter,
} from "@codegraph/core";
import { getEncoding } from "js-tiktoken";
import { InvalidArgumentError, Option, type Command } from "commander";
import { toRepoPath } from "../shared.ts";

type Tokenizer = "approx" | "cl100k" | "o200k";

type MapOptions = {
  tokens?: number;
  focus?: string[];
  path?: string;
  docs?: boolean;
  tests: TestCodeMode;
  tokenizer: Tokenizer;
  json?: boolean;
};

export function registerMapCommand(program: Command): void {
  program
    .command("map")
    .description("Mapa del repo: los archivos y firmas más importantes (según el ranking), dentro de un presupuesto de tokens")
    .argument("<repo>", "path local o URL del repo (ya indexado con `codegraph index`)")
    .option("--tokens <n>", `presupuesto de tokens (default ${DEFAULT_MAP_TOKENS})`, parseNonNegativeInt)
    .option("--focus <archivo|símbolo...>", "personalizar hacia estos archivos o símbolos (que no aparecen en el mapa)")
    .option("--path <dir>", "solo símbolos bajo este directorio (o archivo) del repo")
    .option("--docs", "agregar la primera oración de la documentación de cada símbolo")
    .addOption(
      new Option("--tests <modo>", "código de tests, ejemplos y fixtures: down = más abajo, exclude = afuera, include = como el resto")
        .choices(["down", "exclude", "include"])
        .default("down"),
    )
    .addOption(
      new Option("--tokenizer <nombre>", "con qué se cuentan los tokens del presupuesto: approx = caracteres/3 (sobreestima)")
        .choices(["approx", "cl100k", "o200k"])
        .default("approx"),
    )
    .option("--json", "salida JSON (texto del mapa + datos estructurados + estadísticas)")
    .action(async (repo: string, opts: MapOptions) => {
      const index = await openIndex(repo);
      try {
        const { reader } = index;
        const focus = await Promise.all(
          (opts.focus ?? []).map((arg) => resolveFocus(reader, path.isAbsolute(arg) ? toRepoPath(index.repoPath, arg) : arg)),
        );
        const mapPath = opts.path === undefined ? undefined : path.isAbsolute(opts.path) ? toRepoPath(index.repoPath, opts.path) : opts.path;
        const map = await buildRepoMap(reader, {
          tokens: opts.tokens ?? DEFAULT_MAP_TOKENS,
          focus,
          docs: opts.docs ?? false,
          tests: opts.tests,
          countTokens: tokenCounter(opts.tokenizer),
          ...(mapPath === undefined ? {} : { path: mapPath }),
        });
        const cl100k = tokenCounter("cl100k")(map.text);
        if (opts.json) {
          console.log(JSON.stringify({ ...map, stats: { ...map.stats, tokenizer: opts.tokenizer, cl100kTokens: cl100k } }, null, 2));
          return;
        }
        const commit = index.commit === "" ? "(sin git)" : index.commit.slice(0, 8);
        process.stdout.write(map.text === "" ? "(mapa vacío)\n" : map.text);
        console.log(formatStats(map, { repo: `${index.repo.repoId} @ ${commit}`, tokenizer: opts.tokenizer, cl100k }));
      } finally {
        await index.store.close();
      }
    });
}

function parseNonNegativeInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new InvalidArgumentError("tiene que ser un entero >= 0");
  return n;
}

/** The approximation of core, or a real tokenizer (loaded once; loading takes a moment). */
function tokenCounter(name: Tokenizer): TokenCounter {
  if (name === "approx") return approxTokens;
  const encoding = getEncoding(name === "cl100k" ? "cl100k_base" : "o200k_base");
  return (text) => encoding.encode(text).length;
}

/** Score as a percentage with 3 significant digits (same format as `codegraph rank`). */
function percent(score: number): string {
  const p = score * 100;
  return `${p >= 1 ? p.toFixed(2) : p.toPrecision(3)}%`;
}

function formatStats(map: RepoMap, info: { repo: string; tokenizer: Tokenizer; cl100k: number }): string {
  const s = map.stats;
  const counter = info.tokenizer === "approx" ? "aprox. caracteres/3" : info.tokenizer;
  const ranking = s.personalized
    ? `personalizado hacia ${s.focus.map((f) => f.id).join(", ")} (el foco no aparece)`
    : "global";
  const lines = [
    "",
    "─".repeat(72),
    `Repo: ${info.repo} · ranking v${RANK_VERSION} ${ranking}${s.path === null ? "" : ` · solo ${s.path}/`}`,
    `Tokens: ${s.tokens} / ${s.budget} (${counter})${info.tokenizer === "cl100k" ? "" : ` · cl100k real: ${info.cl100k}`}`,
    `Archivos: ${s.fileCount} · símbolos: ${s.symbolCount}${s.contextCount > 0 ? ` (+ ${s.contextCount} de contexto)` : ""}` +
      ` · score del último que entró: ${s.lastScore === null ? "-" : percent(s.lastScore)}`,
    `${s.truncated ? "Cortado por el presupuesto" : "Entraron todos los candidatos"} · ${s.nodesRead} nodos del ranking leídos · ${Math.round(s.ms)} ms`,
  ];
  return lines.join("\n");
}
