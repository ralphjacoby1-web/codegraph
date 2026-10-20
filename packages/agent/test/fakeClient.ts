/**
 * A scripted `ModelClient` for tests: no API calls. Each step is the response to one request
 * (or a function of the request, or an error to throw), and every request is recorded (deep
 * copied, since the loop keeps appending to its message array) so tests can check what the
 * model would have received.
 */
import type { BetaContentBlock, BetaMessage, ModelClient, ModelRequest } from "../src/index.ts";

type Step = BetaMessage | Error | ((request: ModelRequest) => BetaMessage);

export class FakeClient implements ModelClient {
  readonly requests: ModelRequest[] = [];
  private next = 0;

  constructor(private readonly steps: Step[]) {}

  async createMessage(request: ModelRequest, options: { onText?: (delta: string) => void }): Promise<BetaMessage> {
    this.requests.push(structuredClone(request));
    const step = this.steps[this.next++];
    if (step === undefined) throw new Error(`FakeClient: no scripted response for request #${this.next}`);
    if (step instanceof Error) throw step;
    const message = typeof step === "function" ? step(request) : step;
    for (const block of message.content) if (block.type === "text") options.onText?.(block.text);
    return message;
  }

  get calls(): number {
    return this.next;
  }
}

type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };

/** A complete response message (fields the loop does not read get neutral values). */
export function reply(content: unknown[], options: { stop?: BetaMessage["stop_reason"]; usage?: Usage; model?: string; refusal?: string } = {}): BetaMessage {
  const hasTools = content.some((b) => (b as { type: string }).type === "tool_use");
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    type: "message",
    role: "assistant",
    model: options.model ?? "claude-haiku-5-5",
    content: content as BetaContentBlock[],
    stop_reason: options.stop ?? (hasTools ? "tool_use" : "end_turn"),
    stop_sequence: null,
    stop_details: options.refusal ? ({ type: "refusal", category: options.refusal, explanation: "declined" } as unknown as BetaMessage["stop_details"]) : null,
    container: null,
    context_management: null,
    diagnostics: null,
    usage: {
      input_tokens: options.usage?.input ?? 100,
      output_tokens: options.usage?.output ?? 50,
      cache_read_input_tokens: options.usage?.cacheRead ?? 0,
      cache_creation_input_tokens: options.usage?.cacheWrite ?? 0,
    },
  } as unknown as BetaMessage;
}

export const text = (t: string) => ({ type: "text", text: t, citations: null });
export const thinking = () => ({ type: "thinking", thinking: "", signature: "sig-abc" });
let ids = 0;
export const toolUse = (name: string, input: unknown, id = `toolu_${++ids}`) => ({ type: "tool_use", id, name, input });
