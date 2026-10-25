/**
 * Calibrating the judge: a person grades some answers with the same rubric, and the judge's
 * grades are compared with theirs. Until they agree, the judge's numbers are not to be trusted:
 * an LLM judge can be lenient, or read a fact differently from the person who wrote it.
 *
 * Two steps, through a file (`<run>/calibration.yaml`):
 * 1. `selectForCalibration` picks ~15 answers (a third per judge score, every question type, one per
 *    case when possible) and `writeCalibrationFile` writes them with their reference and empty
 *    grades. It is blind: no judge verdicts, opaque ids and random order; where each answer comes
 *    from goes to a separate key (`calibrationKey`, `<run>/calibration-key.json`).
 * 2. Once the person has filled it, `readCalibrationFile` + `agreement` compare: exact score
 *    agreement, quadratically weighted kappa (scores are ordinal: 0 vs 2 is worse than 1 vs 2),
 *    per-fact agreement and kappa, and the list of disagreements to read side by side.
 * Another judge model can grade the same answers (`eval calibrate --judge-model`), to choose the
 * judge by how well it agrees with the person, not by its price or its name.
 */
import fs from "node:fs/promises";
import YAML from "yaml";
import type { EvalCase } from "./dataset.ts";
import { ruleScore, type FactVerdict, type ForbiddenVerdict, type Verdict } from "./judge.ts";
import type { CaseResult } from "./runStore.ts";
import { cohenKappa, seededRandom } from "./stats.ts";

export type CalibrationItem = {
  /** Opaque id in the file (`r01`…): says nothing about the run, the case or the judge's score. */
  ref: string;
  /** Run the answer comes from (kept out of the file, in the key: a run's name hints at its quality). */
  run: string;
  caseId: string;
  rep: number;
  question: string;
  type: string;
  facts: { id: string; text: string }[];
  forbidden: { id: string; text: string }[];
  answer: string;
};

export type HumanGrade = {
  facts: Record<string, FactVerdict>;
  forbidden: Record<string, ForbiddenVerdict>;
  score: 0 | 1 | 2;
  note: string;
};

/** A judged answer that can be picked for calibration, with the run it belongs to. */
export type CalibrationCandidate = { run: string; result: CaseResult };

/**
 * Picks up to `n` judged answers for a person to grade, stratified by the judge's score: a third
 * each for 0, 1 and 2, so agreement is measured on bad answers too (a good agent has few of them,
 * and a sample that follows the run's distribution would be almost all 2s: high agreement that
 * says nothing about whether the judge catches a wrong answer). Within a score, question types in
 * turn and one answer per case first, so every type shows up.
 *
 * `extra` are answers from other runs graded by the same judge on the same dataset (the caller
 * checks that): they are used only for a score the main run does not have enough of. A score that
 * no run has gives its share to the others. The result is shuffled and numbered `r01`… so the order
 * and the ids do not give the score away.
 */
export function selectForCalibration(
  main: readonly CalibrationCandidate[],
  cases: readonly EvalCase[],
  n = 15,
  options: { extra?: readonly CalibrationCandidate[]; seed?: number } = {},
): CalibrationItem[] {
  const random = seededRandom(options.seed ?? 7);
  const usable = (cs: readonly CalibrationCandidate[]) =>
    cs
      .filter(({ result: r }) => r.status === "ok" && r.judge?.verdict && r.answer.trim() !== "")
      .map((c) => ({ c, key: random() }))
      .sort((x, y) => x.key - y.key)
      .map((x) => x.c);
  const pools = [usable(main), usable(options.extra ?? [])];
  const score = (c: CalibrationCandidate) => c.result.judge?.verdict?.score;
  const picked: CalibrationCandidate[] = [];
  const usedCases = new Set<string>();

  /** Takes up to `quota` answers with this score: main run first, then the extra runs. */
  const take = (s: number, quota: number): number => {
    let taken = 0;
    for (const pool of pools) {
      const byType = new Map<string, CalibrationCandidate[]>();
      for (const c of pool) if (score(c) === s) byType.set(c.result.type, [...(byType.get(c.result.type) ?? []), c]);
      const queues = [...byType.values()];
      const typeCount = (t: string) => picked.filter((p) => p.result.type === t).length;
      // Two passes: first cases not picked yet, then (if still short) other repetitions. Each pick
      // comes from the type with the fewest answers picked so far (across all scores), so with few
      // answers per score the types still spread instead of always starting from the same one.
      for (const allowRepeatCase of [false, true]) {
        while (taken < quota) {
          const options = queues
            .map((q) => q.find((x) => !picked.includes(x) && (allowRepeatCase || !usedCases.has(x.result.caseId))))
            .filter((c): c is CalibrationCandidate => c !== undefined)
            .sort((a, b) => typeCount(a.result.type) - typeCount(b.result.type) || (a.result.type < b.result.type ? -1 : 1));
          const c = options[0];
          if (!c) break;
          picked.push(c);
          usedCases.add(c.result.caseId);
          taken++;
        }
      }
    }
    return taken;
  };

  // A third per score (the remainder to 2, then 1); what a score cannot fill goes to the next ones.
  const quotas = new Map([2, 1, 0].map((s, i) => [s, Math.floor(n / 3) + (i < n % 3 ? 1 : 0)]));
  let short = 0;
  for (const s of [0, 1, 2]) short += (quotas.get(s) ?? 0) - take(s, quotas.get(s) ?? 0);
  for (const s of [1, 2, 0]) if (short > 0) short -= take(s, short);

  const byId = new Map(cases.map((c) => [c.id, c]));
  const items = picked
    .map((c) => ({ c, key: random() }))
    .sort((x, y) => x.key - y.key)
    .flatMap(({ c: { run, result: r } }) => {
      const c = byId.get(r.caseId);
      if (!c) return [];
      return [{ ref: "", run, caseId: r.caseId, rep: r.rep, question: c.question, type: c.type, facts: c.expected.facts, forbidden: c.expected.forbidden, answer: r.answer }];
    });
  return items.map((it, i) => ({ ...it, ref: `r${String(i + 1).padStart(2, "0")}` }));
}

/** Where each opaque ref of the file comes from: `<run>/calibration-key.json`. */
export type CalibrationKey = Record<string, { run: string; caseId: string; rep: number }>;

export function calibrationKey(items: readonly CalibrationItem[]): CalibrationKey {
  return Object.fromEntries(items.map((it) => [it.ref, { run: it.run, caseId: it.caseId, rep: it.rep }]));
}

/** Stable id of an answer across calibration files: `<run>/<case>#<rep>` (caches are keyed by it). */
export function answerId(it: { run: string; caseId: string; rep: number }): string {
  return `${it.run}/${it.caseId}#${it.rep}`;
}

const HEADER = `# Calibración del juez — completá "grade" en cada respuesta, con la misma rúbrica que usa el juez:
#
#   facts:      por cada hecho clave, present | absent | contradicted
#               present = la respuesta lo dice (con otras palabras o en otro idioma vale) con el detalle que pide;
#               una versión más vaga que pierde lo esencial es absent; contradicted = dice algo incompatible.
#   forbidden:  por cada afirmación prohibida, made | not_made
#   score:      2 = todos los hechos presentes, ninguno contradicho, ninguna prohibida
#               1 = alguno presente, ninguno contradicho, ninguna prohibida, pero faltan otros
#               0 = ninguno presente, o alguno contradicho, o alguna prohibida hecha
#   note:       opcional, por qué (sirve para ajustar la rúbrica si no coincidimos)
#
# Lo que la respuesta agrega fuera de la referencia no suma ni resta (salvo que contradiga o sea prohibido).
# No mires el transcript ni el código: calificá contra la referencia, como el juez. Es a ciegas: no está
# lo que dijo el juez, ni de qué corrida es cada respuesta (puede haber de otras corridas con el mismo
# juez y dataset), y el orden es al azar. Se eligieron cerca de un tercio por cada puntaje del juez, así
# que no esperes que la mayoría estén bien: calificá cada una por lo que dice.
# Cuando termines: pnpm codegraph eval calibrate <corrida>
`;

/** Writes the blind calibration file (grades empty). */
export async function writeCalibrationFile(file: string, items: readonly CalibrationItem[]): Promise<void> {
  const doc = {
    items: items.map((it) => ({
      ref: it.ref,
      type: it.type,
      question: it.question,
      facts: it.facts.map((f) => ({ id: f.id, text: f.text })),
      forbidden: it.forbidden.map((f) => ({ id: f.id, text: f.text })),
      answer: it.answer,
      grade: {
        facts: Object.fromEntries(it.facts.map((f) => [f.id, ""])),
        forbidden: Object.fromEntries(it.forbidden.map((f) => [f.id, ""])),
        score: null,
        note: "",
      },
    })),
  };
  await fs.writeFile(file, `${HEADER}\n${YAML.stringify(doc, { lineWidth: 0 })}`);
}

/**
 * Reads the filled file. Returns the grades of the complete items and, for the rest, what is missing
 * or invalid, so a half-filled file can be checked as the person goes. With `key`, each opaque ref
 * gets its run, case and repetition back; without it (files written before the key existed), the
 * ref is `<case>#<rep>` of `defaultRun`.
 */
export async function readCalibrationFile(
  file: string,
  options: { key?: CalibrationKey | undefined; defaultRun?: string } = {},
): Promise<{ items: (CalibrationItem & { grade: HumanGrade })[]; problems: string[] }> {
  const raw = YAML.parse(await fs.readFile(file, "utf8")) as { items?: unknown[] } | null;
  const problems: string[] = [];
  const items: (CalibrationItem & { grade: HumanGrade })[] = [];
  for (const [i, entry] of (raw?.items ?? []).entries()) {
    const it = entry as { ref?: string; type?: string; question?: string; answer?: string; facts?: { id: string; text: string }[]; forbidden?: { id: string; text: string }[]; grade?: Record<string, unknown> };
    const where = `items[${i}] (${it.ref ?? "?"})`;
    const g = it.grade ?? {};
    const facts = (g.facts ?? {}) as Record<string, string>;
    const forbidden = (g.forbidden ?? {}) as Record<string, string>;
    const own: string[] = [];
    for (const f of it.facts ?? []) if (!["present", "absent", "contradicted"].includes(String(facts[f.id] ?? ""))) own.push(`facts.${f.id}: "${facts[f.id] ?? ""}" (present | absent | contradicted)`);
    for (const f of it.forbidden ?? []) if (!["made", "not_made"].includes(String(forbidden[f.id] ?? ""))) own.push(`forbidden.${f.id}: "${forbidden[f.id] ?? ""}" (made | not_made)`);
    if (![0, 1, 2].includes(g.score as number)) own.push(`score: ${String(g.score)} (0 | 1 | 2)`);
    if (own.length > 0) {
      problems.push(`${where}: ${own.join("; ")}`);
      continue;
    }
    const [refCase = "", refRep = "0"] = String(it.ref).split("#");
    const source = options.key?.[String(it.ref)] ?? { run: options.defaultRun ?? "", caseId: refCase, rep: Number(refRep) };
    items.push({
      ref: String(it.ref),
      run: source.run,
      caseId: source.caseId,
      rep: source.rep,
      type: String(it.type ?? ""),
      question: String(it.question ?? ""),
      answer: String(it.answer ?? ""),
      facts: it.facts ?? [],
      forbidden: it.forbidden ?? [],
      grade: { facts: facts as Record<string, FactVerdict>, forbidden: forbidden as Record<string, ForbiddenVerdict>, score: g.score as 0 | 1 | 2, note: String(g.note ?? "") },
    });
  }
  return { items, problems };
}

export type Agreement = {
  items: number;
  scoreExact: number;
  scoreKappa: number;
  /** confusion[human][judge] over the scores 0..2. */
  scoreConfusion: number[][];
  facts: number;
  factExact: number;
  factKappa: number;
  forbidden: number;
  forbiddenExact: number;
  /** Items where the person's score breaks the rubric's rule (worth a second look at the rubric or the grade). */
  humanRuleBreaks: string[];
  disagreements: { ref: string; human: number; judge: number; justification: string; factDiffs: string[] }[];
};

const FACT_INDEX: Record<FactVerdict, number> = { present: 0, absent: 1, contradicted: 2 };

/** Agreement between a person's grades and a judge's verdicts over the same answers. */
export function agreement(items: readonly (CalibrationItem & { grade: HumanGrade })[], judgeVerdicts: ReadonlyMap<string, Verdict>): Agreement {
  const pairs = items.filter((it) => judgeVerdicts.has(it.ref)).map((it) => ({ it, j: judgeVerdicts.get(it.ref) as Verdict }));
  const human = pairs.map((p) => p.it.grade.score);
  const judge = pairs.map((p) => p.j.score);
  const confusion = [0, 1, 2].map((h) => [0, 1, 2].map((k) => pairs.filter((p) => p.it.grade.score === h && p.j.score === k).length));
  const factH: number[] = [];
  const factJ: number[] = [];
  let forbiddenTotal = 0;
  let forbiddenSame = 0;
  for (const { it, j } of pairs) {
    for (const f of j.facts) {
      const h = it.grade.facts[f.id];
      if (!h) continue;
      factH.push(FACT_INDEX[h]);
      factJ.push(FACT_INDEX[f.verdict]);
    }
    for (const f of j.forbidden) {
      const h = it.grade.forbidden[f.id];
      if (!h) continue;
      forbiddenTotal++;
      if (h === f.verdict) forbiddenSame++;
    }
  }
  const ratio = (same: number, total: number) => (total === 0 ? Number.NaN : same / total);
  return {
    items: pairs.length,
    scoreExact: ratio(human.filter((h, i) => h === judge[i]).length, pairs.length),
    scoreKappa: cohenKappa(human, judge, 3, { weights: "quadratic" }),
    scoreConfusion: confusion,
    facts: factH.length,
    factExact: ratio(factH.filter((h, i) => h === factJ[i]).length, factH.length),
    factKappa: cohenKappa(factH, factJ, 3),
    forbidden: forbiddenTotal,
    forbiddenExact: ratio(forbiddenSame, forbiddenTotal),
    humanRuleBreaks: items
      .filter((it) => ruleScore({ facts: Object.entries(it.grade.facts).map(([id, verdict]) => ({ id, verdict, quote: "" })), forbidden: Object.entries(it.grade.forbidden).map(([id, verdict]) => ({ id, verdict, quote: "" })) }) !== it.grade.score)
      .map((it) => it.ref),
    disagreements: pairs
      .filter((p) => p.it.grade.score !== p.j.score)
      .map((p) => ({
        ref: p.it.ref,
        human: p.it.grade.score,
        judge: p.j.score,
        justification: p.j.justification,
        factDiffs: p.j.facts.filter((f) => p.it.grade.facts[f.id] !== f.verdict).map((f) => `${f.id}: vos ${p.it.grade.facts[f.id] ?? "?"}, juez ${f.verdict}${f.quote ? ` («${f.quote}»)` : ""}`),
      })),
  };
}
