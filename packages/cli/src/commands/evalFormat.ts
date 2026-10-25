/**
 * Text formatting of the eval commands: the report of a run, the comparison of two, the estimate
 * and the calibration agreement. The numbers come from @codegraph/eval; this file only lays them
 * out (in Spanish, like every CLI text).
 */
import {
  EFFICIENCY_METRICS,
  fewCases,
  type Agreement,
  type CaseSummary,
  type CostEstimate,
  type DeltaInterval,
  type EfficiencyMetric,
  type GroupSummary,
  type RunAggregate,
  type RunComparison,
  type RunMeta,
  type RunState,
} from "@codegraph/eval";

const STATES: Record<RunState["state"], string> = {
  running: "en curso (o cortada sin cerrar)",
  complete: "completa",
  "stopped-budget": "cortada por el tope de presupuesto",
  interrupted: "interrumpida",
};

export function num(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined || Number.isNaN(value) ? "—" : value.toFixed(digits);
}

export function pct(value: number | null | undefined): string {
  return value === null || value === undefined || Number.isNaN(value) ? "—" : `${Math.round(value * 100)}%`;
}

export function usd(value: number | null | undefined): string {
  return value === null || value === undefined ? "desconocido" : `US$ ${value.toFixed(value < 0.1 ? 4 : 2)}`;
}

function signed(value: number, digits = 2): string {
  return `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(digits)}`;
}

function minutes(ms: number): string {
  return ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

/** One line describing what a run measured: agent, map, tools, judge. */
export function configLine(meta: Pick<RunMeta, "config">): string {
  const a = meta.config.agent;
  const base = ["code_repo_map", "code_find_symbol", "code_get_symbol", "code_references", "code_read_file", "code_grep"];
  const tools =
    a.tools.length === 6 && base.every((t) => a.tools.includes(t))
      ? "todas (6)"
      : a.tools.length === 7 && base.every((t) => a.tools.includes(t))
        ? "todas (6) + search_semantic"
        : a.tools.map((t) => t.replace(/^code_/, "")).join(" + ");
  const map = a.mapTokens === 0 ? "sin mapa" : `mapa ${a.mapTokens}`;
  const semantic = a.semantic ? ` · semántica ${a.semantic.mode} (${a.semantic.model})` : "";
  return `Agente: ${a.provider} ${a.model} · esfuerzo ${a.effort ?? "—"} · ${map} · tools ${tools}${semantic} · juez ${meta.config.judge.model} (${meta.config.judge.effort ?? "—"})${meta.config.flex ? " · Flex" : ""}`;
}

export function formatEstimate(e: CostEstimate, budget: number | null): string {
  const range = (r: { mean: number; high: number } | null) => (r ? `≈ ${usd(r.mean)} (hasta ${usd(r.high)})` : "desconocido");
  return [
    `Costo estimado de ${e.tasks} respuestas: ${range(e.total)} · agente ${range(e.agent)} · juez ${range(e.judge)}`,
    ...e.assumptions.map((a) => `  · ${a}`),
    ...(budget !== null ? [`  · tope: US$ ${budget} (la corrida frena antes de pasarlo y guarda lo hecho)`] : []),
  ].join("\n");
}

function groupRow(label: string, g: GroupSummary, width: number): string {
  return `  ${label.padEnd(width)} ${String(g.cases).padStart(5)} ${num(g.correctness).padStart(11)} ${num(g.noise).padStart(7)} ${num(g.factRecall).padStart(7)} ${num(g.touchedRecall).padStart(8)} ${num(g.citedRecall).padStart(8)}`;
}

function groupTable(title: string, groups: Record<string, GroupSummary>): string[] {
  const width = Math.max(10, ...Object.keys(groups).map((k) => k.length));
  return [
    title,
    `  ${"".padEnd(width)} casos  corrección  ±ruido  hechos  tocadas  citadas`,
    ...Object.entries(groups).map(([k, g]) => groupRow(k, g, width)),
  ];
}

/** The report of one run (`eval report`, and the end of `eval run`). */
export function formatReport(meta: RunMeta, state: RunState | null, agg: RunAggregate, options: { worst?: number } = {}): string {
  const o = agg.overall;
  const b = agg.behavior;
  const toolsByName = Object.entries(b.toolCallsByName)
    .sort(([, x], [, y]) => y - x)
    .map(([name, n]) => `${name.replace(/^code_/, "")} ${num(b.answers ? n / b.answers : null, 1)}`)
    .join(", ");
  const worst = [...agg.cases]
    .filter((c) => c.correctnessMean !== null)
    .sort((x, y) => (x.correctnessMean as number) - (y.correctnessMean as number))
    .slice(0, options.worst ?? 5);
  return [
    `Corrida ${meta.id} · ${state ? STATES[state.state] : "sin resumen"} · ${b.answers} respuestas${agg.errors > 0 ? ` (+${agg.errors} con error de la API)` : ""} · ${usd(agg.cost.totalUsd)}${agg.cost.unknown ? " (+ costo desconocido)" : ""} (agente ${usd(agg.cost.agentUsd)} · juez ${usd(agg.cost.judgeUsd)}) · agente ${minutes(agg.time.agentMs)}`,
    configLine(meta),
    `Dataset: ${meta.dataset.target} (hash ${meta.fingerprint.datasetHash}) · set ${meta.config.set} · ${o.cases} casos × ${meta.config.repeat}`,
    ...(state?.note ? [`Nota: ${state.note}`] : []),
    "",
    `Corrección (juez, 0–1):  ${num(o.correctness)} · ruido entre repeticiones ±${num(o.noise)} · puntaje 2 en ${pct(o.fullyCorrect)} · puntaje 0 en ${pct(o.wrong)}`,
    `Hechos clave presentes:  ${num(o.factRecall)} · respuestas con una afirmación prohibida: ${o.forbiddenAnswers} · que contradicen un hecho: ${o.contradictingAnswers}`,
    `Ubicaciones esperadas:   tocadas ${num(o.touchedRecall)} · citadas ${num(o.citedRecall)}`,
    `Citas:                   ${b.citationsValid} válidas · ${b.citationsInvalid} inválidas · reescrituras pedidas ${b.repairsRequested} (quedó la reescrita en ${b.repairsKept})`,
    `Comportamiento:          turnos ${num(b.turnsMean, 1)} · tools ${num(b.toolCallsMean, 1)} por respuesta (${toolsByName || "ninguna"}) · errores de tools ${b.toolErrors} · sin usar tools ${b.noToolAnswers} · cortadas por un límite ${b.hitLimit}`,
    ...(Object.keys(b.requestsByTier ?? {}).some((t) => t !== "unknown")
      ? [`Nivel de OpenAI:         ${Object.entries(b.requestsByTier).map(([t, n]) => `${n} pedidos del agente en ${t === "flex" ? "Flex" : t === "default" ? "estándar" : t}`).join(" · ")}`]
      : []),
    `Juez:                    ${agg.judge.judged} juzgadas · ${agg.judge.notJudged} sin juzgar · ${agg.judge.inconsistent} con puntaje que no sigue la regla`,
    `Tokens:                  entrada ${agg.usage.inputTokens.toLocaleString("es-AR")} · caché leída ${agg.usage.cacheReadTokens.toLocaleString("es-AR")} · salida ${agg.usage.outputTokens.toLocaleString("es-AR")} · tiempo medio ${minutes(agg.time.agentMsMean ?? 0)} por respuesta`,
    "",
    ...groupTable("Por tipo de pregunta", agg.byType),
    "",
    ...groupTable("Por repo", agg.byRepo),
    "",
    ...groupTable("Por lenguaje", agg.byLanguage),
    "",
    "Casos con menor corrección (para leer qué pasó):",
    ...worst.flatMap((c) => worstCase(c)),
  ].join("\n");
}

function worstCase(c: CaseSummary): string[] {
  return [
    `  ${c.caseId} (${c.type}, ${c.repo}) · ${num(c.correctnessMean)} [${c.correctness.map((v) => num(v, 1)).join(", ")}] · tocadas ${num(c.touchedRecall)}`,
    ...c.transcripts.map((t) => `      rep ${t.rep}: ${t.path ?? "(sin transcript)"}`),
  ];
}

function intervalText(d: DeltaInterval): string {
  const verdict = d.beyondNoise ? (d.mean > 0 ? "MEJORA más allá del ruido" : "EMPEORA más allá del ruido") : fewCases(d) ? "dentro del ruido (pocos casos: no concluyente)" : "dentro del ruido";
  return `Δ ${signed(d.mean)} (IC 95% ${signed(d.low)} a ${signed(d.high)}) · n=${d.cases} · ${verdict}`;
}

/** How each efficiency measure is printed: cost in thousandths of a dollar and time in seconds read better. */
const EFFICIENCY_LABELS: Record<EfficiencyMetric, { label: string; digits: number; scale: number }> = {
  inputTokens: { label: "tokens de entrada (todos)", digits: 0, scale: 1 },
  uncachedInputTokens: { label: "  de esos, sin caché", digits: 0, scale: 1 },
  outputTokens: { label: "tokens de salida", digits: 0, scale: 1 },
  toolCalls: { label: "llamadas a tools", digits: 1, scale: 1 },
  toolErrors: { label: "errores de tools", digits: 2, scale: 1 },
  agentUsd: { label: "costo del agente (mUS$)", digits: 2, scale: 1000 },
  agentMs: { label: "tiempo del agente (s)", digits: 0, scale: 1 / 1000 },
};

/** The comparison of two runs (`eval report A --compare B`): what changed and whether it is beyond the noise. */
export function formatComparison(cmp: RunComparison, a: RunMeta, b: RunMeta): string {
  const lines = [
    `Comparación de ${({ correctness: "corrección", factRecall: "hechos presentes", touchedRecall: "ubicaciones tocadas", citedRecall: "ubicaciones citadas" } as const)[cmp.metric]}: A = ${a.id} → B = ${b.id}`,
    `  A: ${configLine(a)}`,
    `  B: ${configLine(b)}`,
    "",
    "Qué cambia entre A y B:",
    ...(cmp.differences.length > 0 ? cmp.differences.map((d) => `  ${d.field}: ${d.a} → ${d.b}`) : ["  (nada en la configuración: las diferencias son ruido)"]),
    ...(cmp.warnings.length > 0 ? ["", "Avisos:", ...cmp.warnings.map((w) => `  ! ${w}`)] : []),
    "",
    `Global: A ${num(cmp.overall.meanA)} → B ${num(cmp.overall.meanB)} · ${intervalText(cmp.overall)}`,
    `  Casos: mejoraron ${cmp.counts.improved} · empeoraron ${cmp.counts.worse} · iguales (dentro del ruido) ${cmp.counts.same}${cmp.counts.missing ? ` · sin par ${cmp.counts.missing}` : ""} · test de signos p = ${num(cmp.overall.signP, 3)}`,
    "",
    "Por tipo de pregunta:",
    ...Object.entries(cmp.byType).map(([type, d]) => `  ${type.padEnd(11)} ${intervalText(d)}`),
    "",
    "Otras métricas:",
    ...Object.entries(cmp.secondary).map(([m, d]) => `  ${({ factRecall: "hechos presentes", touchedRecall: "ubicaciones tocadas", citedRecall: "ubicaciones citadas" } as Record<string, string>)[m]}: ${d ? intervalText(d) : "—"}`),
    "",
    "Eficiencia (media por respuesta):",
    ...EFFICIENCY_METRICS.map((m) => {
      const d = cmp.efficiency[m];
      const { label, digits, scale } = EFFICIENCY_LABELS[m];
      if (!d) return `  ${label.padEnd(26)} —`;
      const f = (v: number) => (v * scale).toFixed(digits);
      const rel = d.meanA > 0 ? ` (${signed((d.meanB / d.meanA - 1) * 100, 0)}%)` : "";
      const verdict = d.beyondNoise ? (d.mean > 0 ? "SUBE más allá del ruido" : "BAJA más allá del ruido") : "dentro del ruido";
      const sign = (v: number) => `${v >= 0 ? "+" : "−"}${f(Math.abs(v))}`;
      return `  ${label.padEnd(26)} A ${f(d.meanA)} → B ${f(d.meanB)}${rel} · Δ ${sign(d.mean)} (IC 95% ${sign(d.low)} a ${sign(d.high)}) · ${verdict}`;
    }),
  ];
  for (const [title, verdict] of [
    ["Casos que mejoraron", "improved"],
    ["Casos que empeoraron", "worse"],
  ] as const) {
    const cases = cmp.cases.filter((c) => c.verdict === verdict);
    lines.push("", `${title} (${cases.length}):`);
    for (const c of cases) {
      lines.push(`  ${c.caseId} (${c.type}, ${c.repo}) · A [${c.a.map((v) => num(v, 1)).join(", ")}] → B [${c.b.map((v) => num(v, 1)).join(", ")}] · Δ ${signed(c.delta ?? 0)} (umbral ${num(c.threshold)})`);
      lines.push(...c.transcriptsA.map((t, i) => `      A rep ${i + 1}: ${t ?? "—"}`), ...c.transcriptsB.map((t, i) => `      B rep ${i + 1}: ${t ?? "—"}`));
    }
  }
  return lines.join("\n");
}

/** Judge-vs-person agreement, with the verdict on whether to trust the judge. */
export function formatAgreement(label: string, a: Agreement): string {
  const trust = a.scoreKappa >= 0.6 && a.factExact >= 0.8;
  const confusion = [0, 1, 2].map((h) => `    vos ${h} │ ${[0, 1, 2].map((j) => String(a.scoreConfusion[h]?.[j] ?? 0).padStart(3)).join(" ")}`);
  return [
    `${label}: ${a.items} respuestas calificadas por vos`,
    `  Puntaje: coincide en ${pct(a.scoreExact)} · kappa ponderado ${num(a.scoreKappa)} (1 = perfecto, 0 = al azar)`,
    "    juez →    0   1   2",
    ...confusion,
    `  Hechos: coinciden ${pct(a.factExact)} de ${a.facts} · kappa ${num(a.factKappa)} · prohibidas: coinciden ${pct(a.forbiddenExact)} de ${a.forbidden}`,
    `  ${trust ? "→ Coincide lo suficiente (kappa ≥ 0,6 y hechos ≥ 80%): se puede confiar en sus números." : "→ Coincide poco: ajustar la rúbrica (o los hechos del dataset) antes de confiar en los números."}`,
    `    Con ${a.items} respuestas el margen es grande: tomalo como orientación.`,
    ...(a.humanRuleBreaks.length > 0 ? [`  Tu puntaje no sigue la regla de la rúbrica en: ${a.humanRuleBreaks.join(", ")} (revisalos: la rúbrica es la misma para los dos)`] : []),
    ...(a.disagreements.length > 0
      ? [
          "  Desacuerdos:",
          ...a.disagreements.flatMap((d) => [`    ${d.ref}: vos ${d.human}, juez ${d.judge} — «${d.justification}»`, ...d.factDiffs.map((f) => `        ${f}`)]),
        ]
      : []),
  ].join("\n");
}
