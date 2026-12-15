/**
 * Runs the codegraph MCP server over Streamable HTTP: the client connects to a URL
 * (`http://127.0.0.1:3333/mcp`) instead of launching a process. Useful when the client runs
 * elsewhere (another machine, a container, a web UI like MCP Inspector) or when several clients
 * should share one server and one open index.
 *
 * Stateless mode (no `Mcp-Session-Id`): every POST gets its own transport and its own protocol
 * `Server` (`createSessionServer()`), and all of them share the index and caches opened once at
 * startup. Why not sessions: the tools are plain request/response (the server never notifies the
 * client), so a session would only be state to keep and to leak (clients that never send DELETE),
 * and a restarted server would answer "session not found" to every connected client. The SDK's
 * stateless transport cannot be reused across requests, hence one per request; building a `Server`
 * only registers two handlers. Only POST is served: GET (the server→client event stream) and DELETE
 * (end a session) answer 405, as the spec allows for a server without notifications or sessions;
 * the SDK's stateless transport would otherwise open a GET stream that never sends anything. For the same reason each POST is answered with plain JSON
 * (`enableJsonResponse`) instead of an SSE stream: nothing is ever sent in the middle of a request
 * (no progress, no logs to the client), and a JSON body with its Content-Length is simpler for
 * proxies and for anyone reading the traffic.
 *
 * Security: there is NO authentication. Anyone who can reach the port reads the repository (the same
 * read-only tools and rules as stdio: files of the index only, no `..`, no secrets). So:
 * - By default it listens on 127.0.0.1 only. Another interface (`host`) is allowed with a warning.
 * - DNS rebinding (a web page whose domain resolves to 127.0.0.1 calling the local server from the
 *   user's browser): on a loopback address the `Host` header must be localhost, 127.0.0.1 or [::1],
 *   and an `Origin` header, when present (browsers send it; other clients usually do not), must be a
 *   loopback origin too. The SDK's own options for this are deprecated in favor of middleware, and
 *   its middleware needs express, so the check is here (a few lines, no dependency).
 * - Only the `/mcp` path; request bodies over 4 MB are refused before parsing.
 */
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { SEARCH_MODES, type SearchMode } from "@codegraph/core";
import { embedderFactory } from "@codegraph/embeddings";
import { freshnessFromEnv } from "./freshness.ts";
import { createCodegraphServer, type CodegraphServer, type CodegraphServerOptions } from "./server.ts";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3333;
export const MCP_HTTP_PATH = "/mcp";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export type HttpServerOptions = {
  /** Interface to listen on (default 127.0.0.1). Anything that is not loopback is reachable from the network. */
  host?: string;
  /** Port (default 3333; 0 = any free port, the result says which). */
  port?: number;
  /**
   * Listen on a local socket instead of host:port: a named pipe on Windows (`\\.\pipe\name`), a
   * Unix socket elsewhere. Same HTTP, no network at all. The tests use it because some antivirus
   * products (Avast's web shield, on the machine this was written on) intercept HTTP over loopback
   * TCP and rewrite the responses to POST requests, which breaks any HTTP server, not only this one.
   */
  socketPath?: string;
  /** Logs for the operator (default: stderr). */
  log?: (message: string) => void;
};

export type RunningHttpServer = {
  /** The endpoint to give the client, e.g. `http://127.0.0.1:3333/mcp` (on a local socket, `http://localhost/mcp`). */
  url: string;
  /** The TCP port (0 on a local socket). */
  port: number;
  /** Stops listening and closes the requests in flight (not the codegraph server: its owner does). */
  close(): Promise<void>;
};

/** Whether an address is the local machine only (then the Host/Origin checks apply). */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTNAMES.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** The hostname of a Host header or of an origin URL, without the port (`[::1]:3333` → `[::1]`). */
function hostnameOf(value: string): string | null {
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname;
  } catch {
    return null;
  }
}

/**
 * Why a request must be refused before it reaches the protocol (DNS rebinding), or null. Only for a
 * server bound to loopback: on another interface the valid host names are not known.
 */
export function rejectReason(headers: http.IncomingHttpHeaders, loopback: boolean): string | null {
  if (!loopback) return null;
  const host = headers.host ? hostnameOf(headers.host) : null;
  if (!host || !isLoopbackHost(host)) return `Host no permitido: ${headers.host ?? "(falta)"}`;
  const origin = headers.origin;
  if (origin !== undefined && origin !== "null") {
    const originHost = hostnameOf(origin);
    if (!originHost || !isLoopbackHost(originHost)) return `Origin no permitido: ${origin}`;
  }
  return null;
}

function sendJsonError(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/**
 * Reads a JSON body with a size limit. Undefined for an empty body (the transport answers that).
 * With events, not `for await`: async iteration destroys the request when it ends, and destroying
 * the request closes the response before the transport could write it.
 */
async function readJsonBody(req: http.IncomingMessage): Promise<{ ok: true; body: unknown } | { ok: false; status: number; message: string }> {
  const raw = await new Promise<string | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners("data");
        req.resume(); // drain the rest without keeping it
        resolve(null);
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
  if (raw === null) return { ok: false, status: 413, message: `El cuerpo supera ${MAX_BODY_BYTES} bytes` };
  if (raw.trim() === "") return { ok: true, body: undefined };
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, message: "JSON inválido" };
  }
}

/**
 * Serves an already built codegraph server over Streamable HTTP. The caller owns `codegraph` (and
 * closes it); the result closes only the HTTP side.
 */
export async function startHttpServer(codegraph: CodegraphServer, options: HttpServerOptions = {}): Promise<RunningHttpServer> {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const loopback = options.socketPath !== undefined || isLoopbackHost(host);
  const log = options.log ?? ((m: string) => process.stderr.write(`[codegraph-mcp] ${m}\n`));

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== MCP_HTTP_PATH) return sendJsonError(res, 404, `No encontrado: el endpoint es ${MCP_HTTP_PATH}`);
      const rejected = rejectReason(req.headers, loopback);
      if (rejected) {
        log(`pedido rechazado (${rejected})`);
        return sendJsonError(res, 403, rejected);
      }
      if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        return sendJsonError(res, 405, `Método no permitido: ${req.method ?? "?"} (este servidor solo atiende POST, sin sesiones)`);
      }
      const read = await readJsonBody(req);
      if (!read.ok) return sendJsonError(res, read.status, read.message);
      const body = read.body;
      // One transport and one protocol server per request (stateless); the index is shared.
      // No sessionIdGenerator = stateless (the SDK's own words: "if not provided, session management is disabled").
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      const server = codegraph.createSessionServer();
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      // The cast only bridges `sessionId: string | undefined` and `sessionId?: string` under
      // exactOptionalPropertyTypes; the SDK's own examples pass this transport as is.
      await server.connect(transport as Transport);
      await transport.handleRequest(req, res, body);
    })().catch((err: unknown) => {
      log(`error atendiendo un pedido: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJsonError(res, 500, "Error interno del servidor");
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    const listening = () => {
      httpServer.off("error", reject);
      resolve();
    };
    if (options.socketPath !== undefined) httpServer.listen(options.socketPath, listening);
    else httpServer.listen(options.port ?? DEFAULT_HTTP_PORT, host, listening);
  });
  const address = httpServer.address();
  const port = options.socketPath !== undefined ? 0 : typeof address === "object" && address ? address.port : (options.port ?? DEFAULT_HTTP_PORT);
  // On a local socket the URL's host is only what the client puts in the Host header.
  const urlHost = options.socketPath !== undefined ? "localhost" : host.includes(":") ? `[${host}]` : host;
  return {
    url: options.socketPath !== undefined ? `http://localhost${MCP_HTTP_PATH}` : `http://${urlHost}:${port}${MCP_HTTP_PATH}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      }),
  };
}

/**
 * The server options the environment sets, as for stdio (CODEGRAPH_SEMANTIC_MODE,
 * CODEGRAPH_EMBED_MODEL; the provider keys are read by `embedderFactory`; CODEGRAPH_AUTO_INDEX and
 * CODEGRAPH_FRESH_* by `freshnessFromEnv`).
 */
export function serverOptionsFromEnv(repo: string, env: NodeJS.ProcessEnv = process.env): CodegraphServerOptions {
  const mode = (env.CODEGRAPH_SEMANTIC_MODE?.trim() || "hybrid") as SearchMode;
  if (!SEARCH_MODES.includes(mode)) throw new Error(`CODEGRAPH_SEMANTIC_MODE="${mode}": tiene que ser ${SEARCH_MODES.join(", ")}`);
  return {
    repo,
    embedderFor: embedderFactory(env),
    semanticMode: mode,
    autoIndex: freshnessFromEnv(env),
    ...(env.CODEGRAPH_EMBED_MODEL ? { preferModel: env.CODEGRAPH_EMBED_MODEL } : {}),
  };
}

/** What `codegraph mcp <repo> --http` runs: builds the server, listens, and stops on Ctrl+C. */
export async function runHttpServer(repo: string, options: HttpServerOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<RunningHttpServer> {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  if (!isLoopbackHost(host)) {
    process.stderr.write(
      `[codegraph-mcp] ATENCIÓN: escuchando en ${host}, no solo en esta máquina. El servidor no tiene autenticación: ` +
        `cualquiera que llegue a ese puerto puede leer el código de ${repo}. Usalo solo en una red de confianza.\n`,
    );
  }
  const codegraph = await createCodegraphServer(serverOptionsFromEnv(repo, env));
  let running: RunningHttpServer;
  try {
    running = await startHttpServer(codegraph, options);
  } catch (err) {
    await codegraph.close().catch(() => undefined);
    throw err;
  }
  const shutdown = async () => {
    await running.close().catch(() => undefined);
    await codegraph.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.stderr.write(`[codegraph-mcp] escuchando por Streamable HTTP en ${running.url} · repo ${repo} (Ctrl+C para cortar)\n`);
  return running;
}
