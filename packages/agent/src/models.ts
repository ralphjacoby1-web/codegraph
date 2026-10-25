/**
 * What the loop needs to know about each model: which request features it accepts, and its
 * prices (to estimate the cost of a run).
 *
 * Prices are per million tokens, checked on `PRICES_AS_OF[provider]`:
 * - OpenAI: https://developers.openai.com/api/docs/pricing (prompts up to 272k tokens). Cached
 *   input is cheaper and there is no cache-write charge. Two tiers: standard, and Flex (half the
 *   price: same model, slower, sometimes a 429 when there is no capacity, which is not charged;
 *   requested with `service_tier: "flex"`). A request is priced by the tier its response reports.
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing. Cache writes use the
 *   5-minute TTL (1.25x input), the one this agent uses.
 * - Ollama: local, free.
 * Unknown models still run, without a cost estimate, and with only the features every model accepts.
 */
import type { Provider } from "./types.ts";

/** Request features that differ between models. */
export type ModelFeatures = {
  /** Reasoning effort: `output_config.effort` (Anthropic), `reasoning.effort` (OpenAI). */
  effort: boolean;
  /**
   * Operator messages in the middle of the conversation (`role: "system"`; OpenAI calls them
   * `developer`): where the limit notice goes. Without them it goes as text after the tool results.
   */
  systemMessages: boolean;
  /** Anthropic's server-side refusal fallback `fallbacks: "default"` (none for Haiku 5.5). */
  serverFallback: boolean;
};

type Rates = { input: number; output: number; cacheWrite: number; cacheRead: number };
type ModelInfo = ModelFeatures & {
  rates: Rates;
  /** A second rate card for long prompts (Haiku 5.5 over 100k tokens). */
  longPrompt?: { overTokens: number; rates: Rates };
  /** The Flex tier's rates (OpenAI), when the model has one. */
  flex?: Rates;
};

export const PRICES_AS_OF: Readonly<Record<Provider, string>> = { openai: "2026-10-21", anthropic: "2026-10-17", ollama: "-" };

/** Current OpenAI models: all take function tools, reasoning effort and developer messages. */
const OPENAI = { effort: true, systemMessages: true, serverFallback: false };

/** Flex costs exactly half of standard for every OpenAI model that lists it (checked 2026-10-21). */
const half = (r: Rates): Rates => ({ input: r.input / 2, output: r.output / 2, cacheWrite: r.cacheWrite / 2, cacheRead: r.cacheRead / 2 });
const withFlex = (rates: Rates) => ({ ...OPENAI, rates, flex: half(rates) });

const MODELS: Readonly<Record<Exclude<Provider, "ollama">, Readonly<Record<string, ModelInfo>>>> = {
  openai: {
    "gpt-6-luna": withFlex({ input: 0.1, output: 0.5, cacheWrite: 0, cacheRead: 0.01 }),
    "gpt-5.6-luna": withFlex({ input: 0.2, output: 1.2, cacheWrite: 0, cacheRead: 0.02 }),
    "gpt-5-nano": withFlex({ input: 0.05, output: 0.4, cacheWrite: 0, cacheRead: 0.005 }),
    "gpt-6.1-sol": withFlex({ input: 2, output: 10, cacheWrite: 0, cacheRead: 0.1 }),
    "gpt-6-astra": { ...OPENAI, rates: { input: 10, output: 50, cacheWrite: 0, cacheRead: 1 } },
  },
  anthropic: {
    "claude-haiku-5-5": {
      effort: true,
      systemMessages: true,
      serverFallback: false,
      rates: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
      longPrompt: { overTokens: 100_000, rates: { input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 } },
    },
    "claude-sonnet-5-5": { effort: true, systemMessages: true, serverFallback: true, rates: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 } },
    "claude-opus-5-5": { effort: true, systemMessages: true, serverFallback: true, rates: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 } },
  },
};

const UNKNOWN: ModelFeatures = { effort: false, systemMessages: false, serverFallback: false };

/**
 * A pinned snapshot's date suffix: OpenAI answers a request for `gpt-5-nano` with
 * `gpt-5-nano-2025-08-07`, Anthropic dates its snapshots as `-20251001`.
 */
const SNAPSHOT_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

/**
 * The table entry for a model, by exact name or, failing that, by its alias without the snapshot
 * date. The loop prices each turn by the model that ANSWERED (it can differ from the one asked
 * for), and providers report dated snapshots.
 */
function lookup(provider: Exclude<Provider, "ollama">, model: string): ModelInfo | undefined {
  return MODELS[provider][model] ?? MODELS[provider][model.replace(SNAPSHOT_SUFFIX, "")];
}

/**
 * What a model accepts. An OpenAI model not in the table still gets OpenAI's request features
 * (they are the same across its current models); local models (Ollama) get none.
 */
export function modelFeatures(provider: Provider, model: string): ModelFeatures {
  if (provider === "ollama") return UNKNOWN;
  return lookup(provider, model) ?? (provider === "openai" ? OPENAI : UNKNOWN);
}

/**
 * Estimated cost in USD of ONE request (the rate card can depend on that request's prompt size and
 * on the tier that served it): 0 for a local model, null for a model without known prices. A Flex
 * response of a model without Flex rates is priced at standard rates (an overestimate, never less).
 */
export function requestCost(
  provider: Provider,
  model: string,
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
  serviceTier: string | null = null,
): number | null {
  if (provider === "ollama") return 0; // a local model costs time, not money
  const info = lookup(provider, model);
  if (!info) return null;
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const rates =
    serviceTier === "flex" && info.flex ? info.flex : info.longPrompt && prompt > info.longPrompt.overTokens ? info.longPrompt.rates : info.rates;
  return (
    (usage.inputTokens * rates.input +
      usage.outputTokens * rates.output +
      usage.cacheWriteTokens * rates.cacheWrite +
      usage.cacheReadTokens * rates.cacheRead) /
    1_000_000
  );
}
