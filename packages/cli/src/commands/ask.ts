/**
 * `codegraph ask <repo> "<question>"` — phase 9: an LLM answers a question about an indexed repo,
 * exploring it with the phase 8 tools. A thin adapter over `askRepo` (@codegraph/agent).
 *
 * Output: progress on stderr while it works (one line per tool call, with its arguments), the
 * answer on stdout as it is written, then, separated, the stats: turns, tool calls, tokens (cache
 * apart), estimated cost, time, citations and where the transcript went. When the citations need
 * the repair request, the rewrite is printed after the first answer, under a separator (both were
 * streamed as written). `--json` prints the whole transcript instead.
 */
import path from "node:path";
import {
  AskError,
  askRepo,
  DEFAULT_ASK_LIMITS,
  DEFAULT_ASK_MAP_TOKENS,
  DEFAULT_MODELS,
  DEFAULT_NUM_CTX,
  DEFAULT_PROVIDER,
  type AskEvent,
  type AskResult,
  type CitationRepair,
  type Effort,
  type Provider,
} from "@codegraph/agent";
import { InvalidArgumentError, Option, type Command } from "commander";
import { toRepoPath } from "../shared.ts";

type AskCliOptions = {
  provider: Provider;
  model?: string;
  numCtx?: number;
  effort?: Effort;
  focus?: string[];
  maxTurns?: number;
  maxToolCalls?: number;
  maxTokens?: number;
  mapTokens?: number;
  verbose?: boolean;
  json?: boolean;
  transcript: boolean;
  repairCitations: boolean;
  flex?: boolean;
};

export function registerAskCommand(program: Command): void {
  program
    .command("ask")
    .description("Responde una pregunta sobre un repo indexado con un LLM que explora el código con las tools (fase 9)")
    .argument("<repo>", "path local o URL del repo (ya indexado con `codegraph index`)")
    .argument("<pregunta>", "la pregunta, entre comillas")
    .addOption(
      new Option("--provider <proveedor>", "openai (API, necesita OPENAI_API_KEY), ollama (modelo local, gratis) o anthropic (API, necesita ANTHROPIC_API_KEY)")
        .choices(["openai", "ollama", "anthropic"])
        .default(DEFAULT_PROVIDER),
    )
    .option("--model <modelo>", `modelo (default: ${DEFAULT_MODELS.openai} con openai, ${DEFAULT_MODELS.ollama} con ollama, ${DEFAULT_MODELS.anthropic} con anthropic)`)
    .option("--num-ctx <n>", `ventana de contexto del modelo local (default ${DEFAULT_NUM_CTX}); más grande usa más memoria de la GPU`, positiveInt)
    .addOption(
      new Option("--effort <nivel>", "cuánto piensa y explora el modelo (con ollama solo cuenta low: apaga el razonamiento, más rápido)").choices([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]),
    )
    .option("--focus <archivo|símbolo...>", "archivos o símbolos sobre los que es la pregunta (personaliza el mapa)")
    .option("--max-turns <n>", `máximo de pedidos al modelo (default ${DEFAULT_ASK_LIMITS.maxTurns})`, positiveInt)
    .option("--max-tool-calls <n>", `máximo de llamadas a tools (default ${DEFAULT_ASK_LIMITS.maxToolCalls})`, positiveInt)
    .option("--max-tokens <n>", `máximo de tokens procesados en total (default ${DEFAULT_ASK_LIMITS.maxTotalTokens})`, positiveInt)
    .option("--map-tokens <n>", `tamaño del mapa precargado (default: ${DEFAULT_ASK_MAP_TOKENS.openai} con openai y anthropic, ${DEFAULT_ASK_MAP_TOKENS.ollama} con ollama)`, positiveInt)
    .option("--verbose", "mostrar también lo que devuelve cada tool")
    .option("--json", "imprimir el transcript completo en JSON")
    .option("--no-transcript", "no guardar el transcript en disco")
    .option("--flex", "con openai: nivel Flex (mitad de precio, más lento; a veces sin capacidad, sin cobrar)")
    .option("--no-repair-citations", "no pedir que reescriba la respuesta cuando sus citas path:línea faltan o casi todas son inválidas")
    .action(async (repo: string, question: string, opts: AskCliOptions) => {
      const limits = {
        ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
        ...(opts.maxToolCalls ? { maxToolCalls: opts.maxToolCalls } : {}),
        ...(opts.maxTokens ? { maxTotalTokens: opts.maxTokens } : {}),
      };
      const focus = (opts.focus ?? []).map((f) => (path.isAbsolute(f) ? toRepoPath(path.resolve(repo), f) : f));
      const progress = opts.json ? () => undefined : progressPrinter(Boolean(opts.verbose));
      try {
        const result = await askRepo(repo, question, {
          provider: opts.provider,
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.numCtx ? { ollama: { numCtx: opts.numCtx } } : {}),
          ...(opts.effort ? { effort: opts.effort } : {}),
          ...(focus.length > 0 ? { focus } : {}),
          ...(opts.mapTokens ? { mapTokens: opts.mapTokens } : {}),
          limits,
          onEvent: progress,
          ...(opts.transcript ? {} : { transcriptDir: false as const }),
          ...(opts.repairCitations ? {} : { repairCitations: false }),
          ...(opts.flex ? { serviceTier: "flex" as const } : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify(result.transcript, null, 2));
          return;
        }
        console.log(formatStats(result));
      } catch (err) {
        if (err instanceof AskError) {
          console.error(`\nError: ${err.message}`);
          if (err.details.transcriptPath) console.error(`Transcript: ${err.details.transcriptPath}`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
    });
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("tiene que ser un entero >= 1");
  return n;
}

/**
 * Progress on stderr and the answer on stdout, streamed as it arrives. A tool's line is printed
 * when its result comes back (calls of one turn run in parallel), with the arguments remembered
 * from its `tool_call` event.
 */
function progressPrinter(verbose: boolean): (event: AskEvent) => void {
  const inputs = new Map<string, unknown>();
  let answering = false;
  return (event) => {
    switch (event.type) {
      case "start":
        process.stderr.write(`Repo: ${event.repoId} @ ${event.commit === "" ? "(sin git)" : event.commit.slice(0, 8)} · modelo ${event.model}\n`);
        break;
      case "tool_call":
        inputs.set(event.id, event.input);
        break;
      case "tool_result": {
        const args = clip(JSON.stringify(inputs.get(event.id) ?? {}), 160);
        const mark = event.isError ? " · ERROR" : event.truncated ? " · truncado" : "";
        process.stderr.write(`  → ${event.name} ${args} · ${event.tokens} tok · ${(event.ms / 1000).toFixed(1)} s${mark}\n`);
        if (verbose) process.stderr.write(`${indent(event.text)}\n`);
        break;
      }
      case "limit":
        process.stderr.write(`  ! límite alcanzado (${event.detail}): se le pide que responda con lo que tiene\n`);
        break;
      case "citation_repair": {
        // The first answer is already on stdout: the rewrite follows it, under a separator.
        const what = event.valid + event.invalid === 0 ? "no tiene citas path:línea" : `tiene ${event.invalid} citas inválidas y ${event.valid} válidas`;
        process.stderr.write(`\n\n  ! la respuesta ${what}: se le pide que la reescriba citando bien\n`);
        process.stdout.write("\n── la misma respuesta, con las citas corregidas ──\n");
        break;
      }
      case "text":
        if (!answering) {
          answering = true;
          process.stdout.write("\n");
        }
        process.stdout.write(event.delta);
        break;
      default:
        break;
    }
  };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `      ${l}`)
    .join("\n");
}

function n(value: number): string {
  return value.toLocaleString("es-AR");
}

function formatStats(r: AskResult): string {
  const t = r.transcript;
  const errors = t.toolCalls.filter((c) => c.isError && !c.skipped).length;
  const invalid = r.citations.filter((c) => !c.valid);
  const stops: Record<string, string> = {
    answered: "respondió",
    max_turns: "cortado por máximo de turnos (respondió con lo que tenía)",
    max_tool_calls: "cortado por máximo de llamadas a tools (respondió con lo que tenía)",
    max_total_tokens: "cortado por máximo de tokens (respondió con lo que tenía)",
    refusal: `el modelo se negó (${r.stop.detail ?? "sin categoría"})`,
    truncated: "respuesta cortada por el máximo de salida",
  };
  const lines = [
    "",
    "",
    "─".repeat(72),
    `Turnos: ${r.turns} · llamadas a tools: ${r.toolCalls}${errors > 0 ? ` (${errors} con error)` : ""} · ${stops[r.stop.reason] ?? r.stop.reason}`,
    `Tokens: entrada ${n(r.usage.inputTokens)} · salida ${n(r.usage.outputTokens)} · caché leída ${n(r.usage.cacheReadTokens)} · caché escrita ${n(r.usage.cacheWriteTokens)}`,
    t.provider === "ollama"
      ? `Costo: US$ 0 (modelo local ${t.model}) · tiempo ${(t.durationMs / 1000).toFixed(1)} s · ${tokensPerSecond(t)} tokens/s de salida`
      : `Costo estimado: ${r.costUsd === null ? `desconocido (${t.cost.note ?? "sin precios"})` : `US$ ${r.costUsd.toFixed(4)}`} (precios al ${t.cost.pricesAsOf}${t.turns.some((turn) => turn.serviceTier === "flex") ? ", nivel Flex" : ""}) · tiempo ${(t.durationMs / 1000).toFixed(1)} s`,
    `Citas: ${r.citations.length - invalid.length} válidas${invalid.length > 0 ? ` · ${invalid.length} inválidas: ${invalid.map((c) => `${c.text} (${c.reason})`).join(", ")}` : ""}`,
    ...(t.citationRepair ? [repairLine(t.citationRepair)] : []),
    ...(r.transcriptPath ? [`Transcript: ${r.transcriptPath}`] : []),
  ];
  return lines.join("\n");
}

/** What happened with the citation repair, in one line of the stats. */
function repairLine(repair: CitationRepair): string {
  const before = `antes ${repair.before.valid} válidas y ${repair.before.invalid} inválidas`;
  if (repair.kept === "rewrite") return `Citas corregidas: se pidió reescribir la respuesta (${before}); quedó la reescrita`;
  if (repair.turn === null) return `Citas sin corregir: hacía falta reescribir la respuesta pero no entraba en los límites (${repair.note ?? ""})`;
  return `Citas sin corregir: se pidió reescribir la respuesta (${before}) y quedó la primera (${repair.note ?? ""})`;
}

/** Output speed of a local model: generated tokens over the time spent in model turns. */
function tokensPerSecond(t: AskResult["transcript"]): string {
  const ms = t.turns.reduce((sum, turn) => sum + turn.ms, 0);
  return ms > 0 ? (t.usage.outputTokens / (ms / 1000)).toFixed(0) : "-";
}
