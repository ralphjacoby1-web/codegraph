import { describe, expect, it } from "vitest";
import { modelFeatures, requestCost } from "../src/index.ts";

const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 };

describe("precios por modelo", () => {
  it("el modelo que respondió viene con fecha de snapshot: se cobra con la tabla del alias", () => {
    // gpt-5-nano: $0.05 input + $0.40 output + $0.005 cached, per million.
    expect(requestCost("openai", "gpt-5-nano", usage)).toBeCloseTo(0.455, 6);
    expect(requestCost("openai", "gpt-5-nano-2025-08-07", usage)).toBeCloseTo(0.455, 6);
    // Haiku 5.5 under its 100k long-prompt threshold: $0.10 input + $0.50 output per million.
    const small = { inputTokens: 10_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(requestCost("anthropic", "claude-haiku-5-5-20260901", small)).toBeCloseTo(0.006, 9);
    expect(modelFeatures("anthropic", "claude-opus-5-5-20260901").serverFallback).toBe(true);
  });

  it("desconocido: sin costo estimado (null); local: 0", () => {
    expect(requestCost("openai", "gpt-unknown", usage)).toBeNull();
    expect(requestCost("openai", "gpt-unknown-2025-08-07", usage)).toBeNull();
    expect(requestCost("ollama", "qwen3:8b", usage)).toBe(0);
  });
});
