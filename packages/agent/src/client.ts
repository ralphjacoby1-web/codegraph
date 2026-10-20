/**
 * The real `ModelClient`: the Anthropic API through the official SDK.
 *
 * - Streaming (`client.beta.messages.stream` + `finalMessage()`): text arrives as it is
 *   generated (the CLI shows the answer while it is written) and long responses cannot hit an
 *   HTTP timeout. The beta namespace is needed for context editing and fallbacks.
 * - Retries: the SDK already retries 408/409/429/5xx and connection errors with backoff
 *   (`maxRetries`, default 2); what still fails after that reaches the loop as an API error.
 * - Tools are sent with `eager_input_streaming`, so the API does not validate their inputs: an
 *   input that is not even parseable JSON makes `finalMessage()` reject with a non-API error, and
 *   the request is repeated (at most twice). Schema validation happens in `runTool`, which turns
 *   a bad input into an error result the model can fix.
 */
import Anthropic from "@anthropic-ai/sdk";
import { AskError, ProviderError, type ModelClient } from "./types.ts";

export type AnthropicClientOptions = {
  /** Default: the ANTHROPIC_API_KEY environment variable. */
  apiKey?: string;
  /** SDK retries for rate limits, overload and network errors. Default 2. */
  maxRetries?: number;
};

/** Repeats of a request whose tool input was not parseable JSON. */
const MAX_JSON_RETRIES = 2;

export function anthropicClient(options: AnthropicClientOptions = {}): ModelClient {
  const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new AskError(
      "missing-api-key",
      "Falta la API key de Anthropic: poné ANTHROPIC_API_KEY=… en el archivo .env de la raíz del proyecto " +
        "(copiá .env.example) o definila como variable de entorno. Se crea en https://platform.claude.com/settings/keys",
    );
  }
  const client = new Anthropic({ apiKey, maxRetries: options.maxRetries ?? 2 });
  return {
    async createMessage(request, { onText, signal }) {
      for (let attempt = 0; ; attempt++) {
        const stream = client.beta.messages.stream(request, signal ? { signal } : {});
        if (onText) stream.on("text", (delta) => onText(delta));
        try {
          return await stream.finalMessage();
        } catch (err) {
          // API errors (status codes, network, abort) are final: the SDK already retried them.
          if (err instanceof Anthropic.APIError || attempt >= MAX_JSON_RETRIES) throw err;
        }
      }
    },
  };
}

/** A readable one-line description of an API failure, and its HTTP status if any. */
export function describeApiError(err: unknown): { message: string; status: number | null } {
  if (err instanceof ProviderError) return { message: err.message, status: err.status };
  if (err instanceof Anthropic.AuthenticationError) return { message: "la API key de Anthropic no es válida (401)", status: 401 };
  if (err instanceof Anthropic.PermissionDeniedError) return { message: "la API key no tiene permiso para este modelo o función (403)", status: 403 };
  if (err instanceof Anthropic.NotFoundError) return { message: "el modelo no existe o no está disponible para esta cuenta (404)", status: 404 };
  if (err instanceof Anthropic.RateLimitError) return { message: "límite de uso de la API alcanzado (429), aun después de reintentar", status: 429 };
  if (err instanceof Anthropic.BadRequestError) return { message: `la API rechazó el pedido (400): ${err.message}`, status: 400 };
  if (err instanceof Anthropic.APIConnectionError) return { message: "no se pudo conectar con la API de Anthropic (red)", status: null };
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === "number" ? err.status : null;
    const overloaded = status === 529 ? "la API está sobrecargada (529)" : `error de la API${status ? ` (${status})` : ""}`;
    return { message: `${overloaded}, aun después de reintentar: ${err.message}`, status };
  }
  return { message: err instanceof Error ? err.message : String(err), status: null };
}

/** True if the error is the user cancelling the request (AbortSignal): the SDK's, or `fetch`'s (Ollama). */
export function isAbort(err: unknown): boolean {
  return err instanceof Anthropic.APIUserAbortError || (err instanceof Error && err.name === "AbortError");
}
