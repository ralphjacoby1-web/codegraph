/**
 * Public API of @codegraph/agent (phase 9): the agent loop that answers questions about an indexed
 * repository with an LLM and the read-only tools of phase 8.
 *
 * `core` never depends on an LLM; this package does (the Anthropic SDK), and adapters (CLI, a chat
 * platform, the eval of phase 10) use it through `askRepo`.
 */
export { askRepo, LOCAL_TOOL_RESPONSE_TOKENS } from "./loop.ts";
export { anthropicClient, type AnthropicClientOptions } from "./client.ts";
export { DEFAULT_NUM_CTX, DEFAULT_OLLAMA_HOST, ollamaClient, type OllamaClientOptions } from "./ollama.ts";
export { describeOpenAIError, openaiClient, type OpenAIClientOptions } from "./openai.ts";
export { extractCitations, validateCitations } from "./citations.ts";
export { modelFeatures, PRICES_AS_OF, requestCost, type ModelFeatures } from "./models.ts";
export { limitNotice, repositoryBlock, SYSTEM_PROMPT, systemPrompt } from "./prompt.ts";
export { defaultTranscriptDir, definitionsHash, saveTranscript } from "./transcript.ts";
export {
  AskError,
  DEFAULT_ASK_LIMITS,
  DEFAULT_ASK_MAP_TOKENS,
  DEFAULT_EFFORT,
  DEFAULT_MODELS,
  DEFAULT_PROVIDER,
  ProviderError,
  type AskEvent,
  type AskLimits,
  type AskOptions,
  type AskResult,
  type AskStopReason,
  type BetaContentBlock,
  type BetaMessage,
  type BetaMessageParam,
  type Citation,
  type CitationRepair,
  type Effort,
  type ModelClient,
  type ModelRequest,
  type Provider,
  type TokenUsage,
  type ToolCallRecord,
  type Transcript,
  type TurnRecord,
} from "./types.ts";
