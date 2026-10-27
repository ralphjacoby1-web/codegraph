/**
 * Where an eval run lives on disk: `<codegraph home>/evals/runs/<id>/`.
 *
 *   config.json                 what was run: configuration + fingerprint (hashes and versions)
 *   results/<case>/<rep>.json   one result per case and repetition, written atomically
 *   transcripts/                the agent transcripts (each result points to its own)
 *   summary.json                state (complete, stopped by budget…) and the aggregate
 *
 * One file per result, written with a temporary name and renamed, is what makes a run resumable:
 * a run cut in the middle (budget, Ctrl+C, a crash) leaves only complete results, and resuming
 * skips the (case, repetition) pairs that already have one.
 */
import { createHash } from "node:crypto";
import type { SearchMode } from "@codegraph/core";
import fs from "node:fs/promises";
import path from "node:path";
import type { AskLimits, Effort, Provider } from "@codegraph/agent";
import { codegraphHome } from "@codegraph/core";
import type { EvalSet } from "./dataset.ts";
import type { JudgeConfig, Verdict } from "./judge.ts";
import type { CaseMetrics } from "./metrics.ts";

export type RunConfig = {
  /** Free label, part of the id ("base", "no-map"…). */
  name: string;
  set: EvalSet | "all";
  repeat: number;
  agent: {
    provider: Provider;
    model: string;
    effort: Effort | null;
    mapTokens: number;
    tools: string[];
    limits: AskLimits;
    /**
     * code_search_semantic (phase 11), only when `tools` has it: ranking mode and the embedding model
     * whose vectors it uses (e.g. "ollama:bge-m3"). Absent in runs without the tool, so their
     * configuration (and its hash) is the same as before phase 11.
     */
    semantic?: { mode: SearchMode; model: string };
  };
  judge: JudgeConfig;
  /**
   * OpenAI's Flex tier for the agent and the judge: half the price, same models, slower (times are
   * not comparable with a standard run). Ignored for other providers.
   */
  flex: boolean;
  concurrency: number;
  budgetUsd: number | null;
};

/** What has to be equal for two runs to be comparable (and for a run to be resumed). */
export type RunFingerprint = {
  datasetHash: string;
  systemPromptHash: string;
  toolsHash: string;
  judgePromptHash: string;
  extractorVersion: string;
  resolverVersion: string;
  rankVersion: string;
  /** This project's commit when the run was made, and whether it had uncommitted changes. */
  codegraphCommit: string | null;
  codegraphDirty: boolean;
  repos: { name: string; commit: string; language: string; checkout: string }[];
  /**
   * With code_search_semantic: the chunker and embed versions of the semantic index it read, and the
   * version of the BM25 query (absent in runs made before it existed: those are version "1").
   */
  semantic?: { chunkerVersion: string; embedVersion: string; keywordQueryVersion?: string };
};

export type RunMeta = {
  id: string;
  createdAt: string;
  dataset: { target: string; cases: number };
  config: RunConfig;
  fingerprint: RunFingerprint;
};

export type CaseResult = {
  caseId: string;
  rep: number;
  repo: string;
  language: string;
  type: string;
  set: string;
  /** "error": the agent run failed (API error, cancelled); it is counted apart, not as a wrong answer. */
  status: "ok" | "error";
  error: string | null;
  answer: string;
  transcriptPath: string | null;
  metrics: CaseMetrics | null;
  judge: { verdict: Verdict | null; error: string | null; model: string; attempts: number } | null;
  /** What a failed request still cost (the turns before the failure); 0 for finished answers. */
  errorCostUsd: number;
  startedAt: string;
  finishedAt: string;
};

export type RunState = {
  state: "running" | "complete" | "stopped-budget" | "interrupted";
  done: number;
  total: number;
  spentUsd: number;
  updatedAt: string;
  note: string | null;
};

export type RunHandle = { id: string; dir: string; meta: RunMeta };

export function runsDir(home: string = codegraphHome()): string {
  return path.join(home, "evals", "runs");
}

/** "2026-10-21T14-05-base": sortable by date, readable by label. */
export function newRunId(name: string, now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 16).replace(":", "-");
  const slug = name.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug ? `${stamp}-${slug}` : stamp;
}

/** Hash of what must not change between a run and its resumption (concurrency and budget may). */
export function resumeKey(meta: Pick<RunMeta, "config" | "fingerprint">): string {
  const { concurrency: _c, budgetUsd: _b, ...config } = meta.config;
  const { codegraphDirty: _d, codegraphCommit: _cc, ...fingerprint } = meta.fingerprint;
  return createHash("sha256").update(JSON.stringify({ config, fingerprint })).digest("hex").slice(0, 16);
}

export async function createRun(meta: RunMeta, home?: string): Promise<RunHandle> {
  let id = meta.id;
  let dir = path.join(runsDir(home), id);
  // Two runs started in the same minute with the same label get a suffix.
  for (let n = 2; await exists(dir); n++) {
    id = `${meta.id}-${n}`;
    dir = path.join(runsDir(home), id);
  }
  const final = { ...meta, id };
  await fs.mkdir(path.join(dir, "results"), { recursive: true });
  await writeJson(path.join(dir, "config.json"), final);
  return { id, dir, meta: final };
}

/**
 * Finds a run by id, by a unique prefix of its id, by "last" (the most recent), or by path.
 * The error lists the runs there are when the reference matches none or several.
 */
export async function openRun(ref: string, home?: string): Promise<RunHandle> {
  const base = runsDir(home);
  let dir: string | null = null;
  if (await exists(path.join(ref, "config.json"))) dir = path.resolve(ref);
  else {
    const ids = (await fs.readdir(base).catch(() => [] as string[])).sort();
    const matches = ref === "last" ? ids.slice(-1) : ids.includes(ref) ? [ref] : ids.filter((id) => id.startsWith(ref));
    if (matches.length !== 1) {
      const listed = ids.slice(-10).map((id) => `  ${id}`).join("\n");
      throw new Error(
        `${matches.length === 0 ? "No hay una corrida" : "Hay varias corridas"} que coincidan con "${ref}" en ${base}.${ids.length > 0 ? `\nÚltimas corridas:\n${listed}` : ""}`,
      );
    }
    dir = path.join(base, matches[0] as string);
  }
  const meta = JSON.parse(await fs.readFile(path.join(dir, "config.json"), "utf8")) as RunMeta;
  return { id: meta.id, dir, meta };
}

export function transcriptsDir(run: RunHandle): string {
  return path.join(run.dir, "transcripts");
}

function resultPath(run: RunHandle, caseId: string, rep: number): string {
  return path.join(run.dir, "results", caseId, `${rep}.json`);
}

/** Writes one result atomically: a reader (or a resumed run) never sees half a file. */
export async function writeResult(run: RunHandle, result: CaseResult): Promise<void> {
  const file = resultPath(run, result.caseId, result.rep);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeJson(file, result);
}

export async function readResults(run: RunHandle): Promise<CaseResult[]> {
  const root = path.join(run.dir, "results");
  const out: CaseResult[] = [];
  for (const caseId of (await fs.readdir(root).catch(() => [] as string[])).sort()) {
    for (const f of (await fs.readdir(path.join(root, caseId)).catch(() => [] as string[])).filter((x) => /^\d+\.json$/.test(x))) {
      out.push(JSON.parse(await fs.readFile(path.join(root, caseId, f), "utf8")) as CaseResult);
    }
  }
  return out.sort((a, b) => (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : a.rep - b.rep));
}

export async function writeSummary(run: RunHandle, summary: { state: RunState; aggregate: unknown }): Promise<void> {
  await writeJson(path.join(run.dir, "summary.json"), summary);
}

export async function readSummary(run: RunHandle): Promise<{ state: RunState; aggregate: unknown } | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(run.dir, "summary.json"), "utf8")) as { state: RunState; aggregate: unknown };
  } catch {
    return null;
  }
}

/** Every result of every previous run (to estimate costs from what was actually spent). */
export async function allPreviousResults(home?: string): Promise<{ meta: RunMeta; results: CaseResult[] }[]> {
  const base = runsDir(home);
  const out: { meta: RunMeta; results: CaseResult[] }[] = [];
  for (const id of await fs.readdir(base).catch(() => [] as string[])) {
    try {
      const run = await openRun(path.join(base, id));
      out.push({ meta: run.meta, results: await readResults(run) });
    } catch {
      // a folder that is not a run: skip it
    }
  }
  return out;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(tmp, file);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
