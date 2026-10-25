/**
 * Test helpers for the eval: scripted model clients (no API), synthetic results, and a small git
 * repository created in a temporary directory (fixtures are never committed: a .git inside the
 * project would interfere with its own).
 */
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { BetaMessage, ModelClient, ModelRequest } from "@codegraph/agent";
import type { CaseResult } from "../src/index.ts";

const exec = promisify(execFile);

/** An Anthropic-shaped response (the loop and the judge read only these fields). */
export function message(content: unknown[], options: { model?: string; input?: number; output?: number } = {}): BetaMessage {
  const hasTools = content.some((b) => (b as { type: string }).type === "tool_use");
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    type: "message",
    role: "assistant",
    model: options.model ?? "gpt-5-nano-2025-08-07",
    content,
    stop_reason: hasTools ? "tool_use" : "end_turn",
    stop_sequence: null,
    stop_details: null,
    container: null,
    context_management: null,
    usage: { input_tokens: options.input ?? 1000, output_tokens: options.output ?? 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
}

/** A client that answers each request with `respond(request)`, counting calls. */
export function scriptedClient(respond: (request: ModelRequest) => BetaMessage | Promise<BetaMessage>): ModelClient & { calls: number } {
  const client = {
    calls: 0,
    async createMessage(request: ModelRequest): Promise<BetaMessage> {
      client.calls++;
      return respond(request);
    },
  };
  return client;
}

/** The agent's script: first a tool call, then (with the result back) an answer citing `cite`. */
export function agentScript(tool: { name: string; input: unknown }, answer: (question: string) => string): ModelClient & { calls: number } {
  let ids = 0;
  return scriptedClient((request) => {
    const last = request.messages[request.messages.length - 1];
    const gotResults = Array.isArray(last?.content) && (last.content as { type: string }[]).some((b) => b.type === "tool_result");
    if (!gotResults) return message([{ type: "tool_use", id: `t${++ids}`, name: tool.name, input: tool.input }]);
    const first = request.messages[0];
    const question = Array.isArray(first?.content) ? String((first.content as { text?: string }[])[1]?.text ?? "") : "";
    return message([{ type: "text", text: answer(question), citations: null }]);
  });
}

/** A judge that marks every key fact present and no forbidden claim made (score 2). */
export function happyJudge(): ModelClient & { calls: number } {
  return scriptedClient((request) => {
    const text = String((request.messages[0] as { content: string }).content);
    const block = (tag: string) => (new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text)?.[1] ?? "").split("\n").filter((l) => l.includes(":") && l !== "(none)");
    const ids = (tag: string) => block(tag).map((l) => l.slice(0, l.indexOf(":")));
    const verdict = {
      facts: ids("key_facts").map((id) => ({ id, verdict: "present", quote: "q" })),
      forbidden: ids("forbidden_claims").map((id) => ({ id, verdict: "not_made", quote: "" })),
      score: 2,
      justification: "All facts present.",
    };
    return message([{ type: "text", text: JSON.stringify(verdict), citations: null }], { model: "gpt-5.6-luna", input: 2500, output: 300 });
  });
}

/** A synthetic finished result (only what aggregation and comparison read). */
export function result(caseId: string, rep: number, correctness: number | null, extra: Partial<CaseResult> & { type?: string; touched?: number | null } = {}): CaseResult {
  const score = correctness === null ? null : ((correctness * 2) as 0 | 1 | 2);
  return {
    caseId,
    rep,
    repo: extra.repo ?? "r",
    language: extra.language ?? "typescript",
    type: extra.type ?? "flow",
    set: "dev",
    status: extra.status ?? "ok",
    error: null,
    answer: extra.answer ?? "an answer",
    transcriptPath: `/t/${caseId}-${rep}.json`,
    metrics:
      extra.status === "error"
        ? null
        : {
            locations: { total: 2, touched: [], cited: [], touchedRecall: extra.touched ?? 0.5, citedRecall: 0.5 },
            citations: { valid: 2, invalid: 0, repairRequested: false, repairKept: false },
            judge: score === null ? null : { score, factRecall: correctness ?? 0, contradicted: 0, forbiddenMade: 0, consistent: true },
            correctness,
            behavior: { turns: 3, toolCalls: 2, toolCallsByName: { code_grep: 2 }, toolErrors: 0, noToolAnswer: false, stopReason: "answered", hitLimit: false, requestsByTier: { flex: 3 } },
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0 },
            cost: { agentUsd: 0.002, judgeUsd: 0.001 },
            time: { agentMs: 1000, judgeMs: 200 },
          },
    judge: score === null ? null : { verdict: { facts: [], forbidden: [], score, justification: "" }, error: null, model: "gpt-5.6-luna", attempts: 1 },
    errorCostUsd: 0,
    startedAt: "2026-10-21T00:00:00.000Z",
    finishedAt: "2026-10-21T00:00:01.000Z",
    ...extra,
  } as CaseResult;
}

/** A git repository with the given files, committed; returns its path and commit. */
export async function gitFixture(dir: string, files: Record<string, string>): Promise<{ dir: string; commit: string }> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  const git = (...args: string[]) => exec("git", ["-c", "user.email=eval@test", "-c", "user.name=eval", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "--quiet");
  await git("add", ".");
  await git("commit", "--quiet", "-m", "fixture");
  const { stdout } = await git("rev-parse", "HEAD");
  return { dir, commit: stdout.trim() };
}
