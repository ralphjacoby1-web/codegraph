/**
 * The eval dataset: YAML files under `evals/`, one per repository, versioned with the code.
 *
 * Why YAML: cases are written by hand and need comments (why a line range, how sure the author is)
 * and long text. Why zod: like the tools (phase 8), one schema gives the type, the validation and
 * clear errors. Every error says which file, which case and which field:
 *
 *   evals/express.yaml › cases[3] (express-x) › expected.locations[1].lines: "340-3" is not a line range
 *
 * Shape of a file:
 *
 *   repo: { name, source: <git URL or path relative to this file>, commit: <full sha>, language }
 *   cases:
 *     - id, set: dev|holdout, type: locate|usages|flow|conceptual|absent, question, tags, confidence,
 *       expected: { locations: [...], facts: [{id, text}], forbidden: [{id, text}] }, notes
 *
 * The repository is pinned to a commit so the right answer does not move when the repo does.
 * Whether symbols and line ranges actually exist at that commit is checked later, against its
 * index (`resolveExpected`): this module only knows the files.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRemoteUrl } from "@codegraph/core";
import YAML from "yaml";
import { z } from "zod";

export const QUESTION_TYPES = ["locate", "usages", "flow", "conceptual", "absent"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
export const LANGUAGES = ["typescript", "javascript", "java", "python"] as const;
export const SETS = ["dev", "holdout"] as const;
export type EvalSet = (typeof SETS)[number];

const ID = /^[a-z0-9][a-z0-9._-]*$/;

/** "340-343" or 340 → { start, end }; anything else is an error with the value in it. */
const lineRange = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(String(value).trim());
  const start = m ? Number(m[1]) : Number.NaN;
  const end = m ? Number(m[2] ?? m[1]) : Number.NaN;
  if (!m || start < 1 || end < start) {
    ctx.addIssue({ code: "custom", message: `"${value}" is not a line range (expected "12" or "12-30", start ≤ end)` });
    return z.NEVER;
  }
  return { start, end };
});

const location = z
  .object({
    path: z.string().min(1).refine((p) => !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes(".."), "repo-relative path with /"),
    symbol: z.string().min(1).optional(),
    kind: z.string().min(1).optional(),
    lines: lineRange.optional(),
    note: z.string().optional(),
  })
  .strict()
  .refine((l) => !(l.symbol && l.lines), "a location is a symbol OR a line range, not both")
  .refine((l) => !l.kind || l.symbol, "`kind` only goes with `symbol`");

const fact = z.object({ id: z.string().regex(ID, "lowercase id: letters, digits, - . _"), text: z.string().min(5) }).strict();

const evalCase = z
  .object({
    id: z.string().regex(ID, "lowercase id: letters, digits, - . _"),
    set: z.enum(SETS),
    type: z.enum(QUESTION_TYPES),
    question: z.string().min(5),
    tags: z.array(z.string()).default([]),
    confidence: z.enum(["high", "medium", "low"]),
    expected: z
      .object({
        locations: z.array(location).default([]),
        facts: z.array(fact).min(1, "at least one key fact"),
        forbidden: z.array(fact).default([]),
      })
      .strict(),
    notes: z.string().optional(),
  })
  .strict();

const datasetFile = z
  .object({
    repo: z
      .object({
        name: z.string().regex(ID, "lowercase name: letters, digits, - . _"),
        source: z.string().min(1),
        commit: z.string().regex(/^[0-9a-f]{40}$/, "the full 40-character commit sha"),
        language: z.enum(LANGUAGES),
      })
      .strict(),
    cases: z.array(evalCase).min(1),
  })
  .strict();

export type ExpectedLocation = z.output<typeof location>;
export type Fact = z.output<typeof fact>;

/** A repository of the dataset, with its source resolved (URL, or absolute local path). */
export type RepoSpec = {
  name: string;
  /** Git URL, or absolute path of a local repository. */
  source: string;
  commit: string;
  language: (typeof LANGUAGES)[number];
  /** The YAML file it came from (for messages). */
  file: string;
};

export type EvalCase = z.output<typeof evalCase> & { repo: string };

export type Dataset = {
  /** What was loaded: a file or a directory. */
  target: string;
  files: string[];
  repos: RepoSpec[];
  cases: EvalCase[];
  /** sha256 of the normalized content: two runs with the same hash used the same questions and truths. */
  hash: string;
};

/** Every problem of a dataset at once (fixing them one run at a time is slow). */
export class DatasetError extends Error {
  constructor(readonly issues: string[]) {
    super(`El dataset tiene ${issues.length} ${issues.length === 1 ? "problema" : "problemas"}:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "DatasetError";
  }
}

/** Loads a dataset file, or every `.yaml`/`.yml` file of a directory (in name order), and validates it. */
export async function loadDataset(target: string): Promise<Dataset> {
  const stat = await fs.stat(target).catch(() => null);
  if (!stat) throw new DatasetError([`${target}: no existe`]);
  const files = stat.isDirectory()
    ? (await fs.readdir(target)).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => path.join(target, f))
    : [target];
  if (files.length === 0) throw new DatasetError([`${target}: no hay archivos .yaml`]);

  const issues: string[] = [];
  const repos: RepoSpec[] = [];
  const cases: EvalCase[] = [];
  for (const file of files) {
    const label = path.relative(process.cwd(), file).split(path.sep).join("/") || file;
    const doc = YAML.parseDocument(await fs.readFile(file, "utf8"), { prettyErrors: true });
    if (doc.errors.length > 0) {
      issues.push(...doc.errors.map((e) => `${label}: YAML inválido: ${e.message.split("\n")[0]}`));
      continue;
    }
    const raw: unknown = doc.toJS();
    const parsed = datasetFile.safeParse(raw);
    if (!parsed.success) {
      issues.push(...parsed.error.issues.map((issue) => `${label} › ${issuePath(raw, issue.path)}: ${issue.message}`));
      continue;
    }
    const { repo, cases: fileCases } = parsed.data;
    const source = isRemoteUrl(repo.source) ? repo.source : path.resolve(path.dirname(file), repo.source);
    if (!isRemoteUrl(repo.source) && !(await fs.stat(source).catch(() => null))?.isDirectory()) {
      issues.push(`${label} › repo.source: "${repo.source}" no es una URL git ni un directorio (relativo a este archivo)`);
    }
    if (repos.some((r) => r.name === repo.name)) issues.push(`${label} › repo.name: "${repo.name}" ya está en otro archivo`);
    repos.push({ ...repo, source, file: label });
    fileCases.forEach((c, i) => {
      const where = `${label} › cases[${i}] (${c.id})`;
      issues.push(...caseProblems(c).map((p) => `${where} › ${p}`));
      if (cases.some((other) => other.id === c.id)) issues.push(`${where} › id: repetido`);
      cases.push({ ...c, repo: repo.name });
    });
  }
  if (issues.length > 0) throw new DatasetError(issues);
  return { target, files, repos, cases, hash: datasetHash(repos, cases) };
}

/** Checks the schema cannot express: ids unique within a case, what each question type needs. */
function caseProblems(c: z.output<typeof evalCase>): string[] {
  const problems: string[] = [];
  const ids = [...c.expected.facts, ...c.expected.forbidden].map((f) => f.id);
  for (const id of new Set(ids)) if (ids.filter((x) => x === id).length > 1) problems.push(`expected: el id "${id}" está repetido entre facts y forbidden`);
  if (c.type !== "absent" && c.expected.locations.length === 0) problems.push(`expected.locations: una pregunta "${c.type}" necesita al menos una ubicación esperada`);
  return problems;
}

/** "cases[3] (express-x) › expected.locations[1].lines": the zod path, with the case id added. */
function issuePath(raw: unknown, issuePathParts: readonly PropertyKey[]): string {
  const parts = issuePathParts.map(String);
  if (parts[0] === "cases" && parts[1] !== undefined) {
    const id = (raw as { cases?: { id?: unknown }[] })?.cases?.[Number(parts[1])]?.id;
    const rest = formatPath(parts.slice(2));
    return `cases[${parts[1]}]${typeof id === "string" ? ` (${id})` : ""}${rest ? ` › ${rest}` : ""}`;
  }
  return formatPath(parts) || "(raíz)";
}

function formatPath(parts: readonly string[]): string {
  return parts.reduce((acc, p) => (/^\d+$/.test(p) ? `${acc}[${p}]` : acc ? `${acc}.${p}` : p), "");
}

/** sha256 of the dataset's content (repos as written, cases in order), not of the file bytes. */
function datasetHash(repos: readonly RepoSpec[], cases: readonly EvalCase[]): string {
  const normalized = JSON.stringify({
    repos: repos.map((r) => ({ name: r.name, commit: r.commit, language: r.language })),
    cases,
  });
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** The cases of one set ("all": both). */
export function selectCases(dataset: Dataset, set: EvalSet | "all"): EvalCase[] {
  return set === "all" ? dataset.cases : dataset.cases.filter((c) => c.set === set);
}
