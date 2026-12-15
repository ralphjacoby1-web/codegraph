/**
 * Against real models. They run only with `pnpm test:live` (which sets CODEGRAPH_LIVE=1 and loads
 * `.env`), never in `pnpm test`: they are slow (a local model takes minutes) or cost money.
 *
 * - Ollama: runs when the local server answers and has the default model (qwen3:8b). Free.
 * - OpenAI: runs when OPENAI_API_KEY is set. Two short questions with the cheapest model
 *   (gpt-5-nano; `CODEGRAPH_LIVE_OPENAI_MODEL` picks another, e.g. the production default), well
 *   under one cent: the test checks the adapter and the cache, not how good the model is. Also
 *   checks that OpenAI's automatic prompt cache hits on the second question.
 * - Anthropic: runs when ANTHROPIC_API_KEY is set. Two short questions with Haiku 5.5, well under
 *   one cent; also checks that the prompt cache hits on the second question about the same snapshot.
 *
 * All of them check what a scripted client cannot: that the real model accepts the requests as the loop
 * builds them, uses the tools, and cites real lines.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createToolContext, indexRepo, type ToolContext } from "@codegraph/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askRepo, DEFAULT_MODELS, DEFAULT_OLLAMA_HOST } from "../src/index.ts";

const live = process.env.CODEGRAPH_LIVE === "1";
const openaiModel = process.env.CODEGRAPH_LIVE_OPENAI_MODEL ?? "gpt-6-luna";
const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
const ollamaReady = live && (await ollamaHasModel(DEFAULT_MODELS.ollama));

async function ollamaHasModel(model: string): Promise<boolean> {
  try {
    const host = (process.env.OLLAMA_HOST ?? DEFAULT_OLLAMA_HOST).replace(/\/+$/, "");
    const res = await fetch(`${/^https?:\/\//.test(host) ? host : `http://${host}`}/api/show`, { method: "POST", body: JSON.stringify({ model }) });
    return res.ok;
  } catch {
    return false;
  }
}

let repoDir: string;
let workDir: string;
let ctx: ToolContext;

beforeAll(async () => {
  if (!live) return;
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-live-repo-"));
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-live-work-"));
  await fs.mkdir(path.join(repoDir, "src"));
  await fs.writeFile(
    path.join(repoDir, "src", "price.ts"),
    ["/** Price with VAT included. */", "export function withVat(net: number): number {", "  return net * VAT_RATE;", "}", "", "export const VAT_RATE = 1.21;", ""].join("\n"),
  );
  await fs.writeFile(path.join(repoDir, "src", "cart.ts"), 'import { withVat } from "./price";\nexport function total(items: number[]) { return withVat(items.reduce((a, b) => a + b, 0)); }\n');
  await indexRepo(repoDir, { dbPath: path.join(workDir, "index.db") });
  ctx = createToolContext(repoDir, { dbPath: path.join(workDir, "index.db") });
});

afterAll(async () => {
  if (!live) return;
  await ctx?.close();
  await fs.rm(repoDir, { recursive: true, force: true, maxRetries: 5 });
  await fs.rm(workDir, { recursive: true, force: true, maxRetries: 5 });
});

const QUESTION = "What VAT rate does withVat apply, and where is it defined?";

describe.skipIf(!ollamaReady)(`Ollama local (${DEFAULT_MODELS.ollama})`, () => {
  it("usa las tools y responde con el dato del código", async () => {
    const result = await askRepo(repoDir, QUESTION, { provider: "ollama", toolContext: ctx, transcriptDir: path.join(workDir, "transcripts") });
    expect(result.stop.reason).toBe("answered");
    expect(result.answer).toContain("1.21");
    expect(result.costUsd).toBe(0);
  }, 600_000);
});

describe.skipIf(!live || !process.env.OPENAI_API_KEY)(`API de OpenAI (${openaiModel}, con OPENAI_API_KEY)`, () => {
  it("responde citando líneas reales, y la segunda pregunta lee de la caché", async () => {
    const options = { provider: "openai" as const, model: openaiModel, toolContext: ctx, transcriptDir: path.join(workDir, "transcripts") };
    const first = await askRepo(repoDir, QUESTION, options);
    expect(first.stop.reason).toBe("answered");
    expect(first.answer).toContain("1.21");
    expect(first.citations.length).toBeGreaterThan(0);
    expect(first.citations.every((c) => c.valid)).toBe(true);
    const second = await askRepo(repoDir, "Who calls withVat?", options);
    expect(second.answer).toContain("total");
    expect(first.costUsd).not.toBeNull(); // priced even though OpenAI reports the dated snapshot
    // OpenAI caches automatically once a prefix passes ~1024 tokens: tools + system + map do.
    expect(second.transcript.turns[0]?.usage.cacheReadTokens).toBeGreaterThan(0);
  }, 180_000);
});

describe.skipIf(!live || !hasKey)("API de Anthropic (con ANTHROPIC_API_KEY)", () => {
  it("responde citando líneas reales, y la segunda pregunta lee de la caché", async () => {
    const options = { provider: "anthropic" as const, toolContext: ctx, transcriptDir: path.join(workDir, "transcripts") };
    const first = await askRepo(repoDir, QUESTION, options);
    expect(first.stop.reason).toBe("answered");
    expect(first.answer).toContain("1.21");
    expect(first.citations.length).toBeGreaterThan(0);
    expect(first.citations.every((c) => c.valid)).toBe(true);

    const second = await askRepo(repoDir, "Who calls withVat?", options);
    expect(second.answer).toContain("total");
    // Same snapshot → same tools + system + map: the first request of the second run reads them from the cache.
    expect(second.transcript.turns[0]?.usage.cacheReadTokens).toBeGreaterThan(0);
  }, 120_000);
});
