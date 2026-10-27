import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { indexRepo } from "@codegraph/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCodegraphServer, isLoopbackHost, rejectReason, startHttpServer, type CodegraphServer, type RunningHttpServer } from "../src/index.ts";

/*
 * Real HTTP/1.1 with the SDK's HTTP client, in this process, over a LOCAL SOCKET (a named pipe on
 * Windows) instead of loopback TCP: on the machine this was written on, Avast's web shield rewrites
 * the responses to POST requests on 127.0.0.1 (even a bare `http.createServer` breaks: it turns
 * `content-length` into `transfer-encoding: chunked` without chunking the body). The server code is
 * the same; only where it listens changes. The TCP test at the end runs only where loopback HTTP is
 * not intercepted, and says so when it is skipped.
 */

// The same kind of small repo as server.test.ts: the HTTP server must answer exactly like stdio.
const FILES: Record<string, string> = {
  ".env": "SECRET=hunter2\n",
  "notes.md": "# Notes\n\nThe payment gateway retries three times.\n",
  "src/stock.ts": [
    "/** Orders warehouses before allocating stock. */",
    "export function sortStocks(stocks: number[]): number[] {",
    "  return [...stocks].sort();",
    "}",
    "",
  ].join("\n"),
  "src/order.ts": ['import { sortStocks } from "./stock";', "export function allocate(): number[] {", "  return sortStocks([3, 1]);", "}", ""].join("\n"),
};

const socketPath =
  process.platform === "win32" ? `\\\\.\\pipe\\codegraph-mcp-test-${process.pid}-${Date.now()}` : path.join(os.tmpdir(), `codegraph-mcp-${process.pid}-${Date.now()}.sock`);

let repoDir: string;
let dbDir: string;
let codegraph: CodegraphServer;
let running: RunningHttpServer;

beforeAll(async () => {
  repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-mcp-http-repo-"));
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "codegraph-mcp-http-db-"));
  const dbPath = path.join(dbDir, "index.db");
  for (const [rel, content] of Object.entries(FILES)) {
    const abs = path.join(repoDir, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  await indexRepo(repoDir, { dbPath });
  codegraph = await createCodegraphServer({ repo: repoDir, dbPath, log: () => undefined });
  running = await startHttpServer(codegraph, { socketPath, log: () => undefined });
});

afterAll(async () => {
  await running?.close();
  await codegraph?.close();
  await fs.rm(repoDir, { recursive: true, force: true });
  await fs.rm(dbDir, { recursive: true, force: true });
});

type RawResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

/** One HTTP request over the local socket (or TCP with `port`), with any headers (fetch cannot set Host). */
function rawRequest(options: { method: string; path?: string; headers?: Record<string, string>; body?: string; port?: number }): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const target = options.port !== undefined ? { host: "127.0.0.1", port: options.port } : { socketPath };
    const req = http.request({ ...target, path: options.path ?? "/mcp", method: options.method, headers: options.headers ?? {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

/** A `fetch` for the SDK client that sends real HTTP requests over the local socket. */
const socketFetch: FetchLike = async (url, init) => {
  const target = new URL(url);
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const body = typeof init?.body === "string" ? init.body : undefined;
  return new Promise<Response>((resolve, reject) => {
    const req = http.request({ socketPath, path: target.pathname + target.search, method: init?.method ?? "GET", headers: { ...headers, host: target.host } }, (res) => {
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) responseHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
      const noBody = res.statusCode === 204 || res.statusCode === 304;
      resolve(new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream), { status: res.statusCode ?? 0, headers: responseHeaders }));
    });
    req.on("error", reject);
    init?.signal?.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
    req.end(body);
  });
};

/** An SDK client over HTTP to the running server. */
async function httpClient(): Promise<Client> {
  const client = new Client({ name: "test-http", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(running.url), { fetch: socketFetch }) as Transport);
  return client;
}

/** An SDK client in memory to another server of the same codegraph: what stdio answers. */
async function memoryClient(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await codegraph.createSessionServer().connect(serverSide);
  const client = new Client({ name: "test-memory", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
});
const POST_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("servidor MCP por Streamable HTTP", () => {
  it("tools/list e instrucciones iguales que por stdio (mismo registro)", async () => {
    const [overHttp, inMemory] = [await httpClient(), await memoryClient()];
    try {
      const a = await overHttp.listTools();
      const b = await inMemory.listTools();
      expect(a.tools.map((t) => t.name)).toEqual(["code_repo_map", "code_find_symbol", "code_get_symbol", "code_references", "code_read_file", "code_grep"]);
      expect(a).toEqual(b);
      expect(overHttp.getInstructions()).toBe(inMemory.getInstructions());
      expect(overHttp.getInstructions()).toContain("Start with code_repo_map");
    } finally {
      await overHttp.close();
      await inMemory.close();
    }
  });

  it("tools/call devuelve el mismo texto que por stdio", async () => {
    const [overHttp, inMemory] = [await httpClient(), await memoryClient()];
    try {
      const calls: [string, Record<string, unknown>, string][] = [
        ["code_get_symbol", { symbol: "sortStocks" }, "src/stock.ts:2-4"],
        ["code_references", { symbol: "sortStocks" }, "src/order.ts:3"],
        ["code_grep", { pattern: "payment gateway" }, "notes.md:3"],
      ];
      for (const [name, args, expected] of calls) {
        const r = await overHttp.callTool({ name, arguments: args });
        expect(r.isError, `${name}: ${text(r)}`).toBeFalsy();
        expect(text(r), name).toContain(expected);
        expect(text(r), name).toBe(text(await inMemory.callTool({ name, arguments: args })));
      }
    } finally {
      await overHttp.close();
      await inMemory.close();
    }
  });

  it("los errores siguen siendo resultados de tool: «..», absoluto, secretos, argumentos", async () => {
    const client = await httpClient();
    try {
      const outside = await client.callTool({ name: "code_read_file", arguments: { path: "../etc/passwd" } });
      expect(outside.isError).toBe(true);
      expect(text(outside)).toContain('cannot contain ".."');
      const absolute = await client.callTool({ name: "code_read_file", arguments: { path: "C:\\Windows\\win.ini" } });
      expect(absolute.isError).toBe(true);
      const secret = await client.callTool({ name: "code_read_file", arguments: { path: ".env" } });
      expect(secret.isError).toBe(true);
      expect(text(secret)).not.toContain("hunter2");
      const bad = await client.callTool({ name: "code_find_symbol", arguments: { qurey: "x" } });
      expect(bad.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("varios clientes a la vez comparten el índice", async () => {
    const clients = await Promise.all([httpClient(), httpClient(), httpClient()]);
    try {
      const results = await Promise.all(clients.map((c) => c.callTool({ name: "code_find_symbol", arguments: { query: "sort" } })));
      for (const r of results) expect(text(r)).toContain("sortStocks");
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });

  it("responde JSON con su largo (no un stream SSE) y sin sesión", async () => {
    const r = await rawRequest({ method: "POST", headers: { ...POST_HEADERS, host: "localhost:3333" }, body: INIT });
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toContain("application/json");
    expect(r.headers["mcp-session-id"]).toBeUndefined();
    expect(JSON.parse(r.body).result.serverInfo.name).toBe("codegraph");
  });

  it("rechaza Host y Origin que no son locales (DNS rebinding), otros paths, GET y JSON roto", async () => {
    const evilHost = await rawRequest({ method: "POST", headers: { ...POST_HEADERS, host: "evil.example:3333" }, body: INIT });
    expect(evilHost.status).toBe(403);
    expect(evilHost.body).toContain("Host no permitido");
    const evilOrigin = await rawRequest({ method: "POST", headers: { ...POST_HEADERS, host: "127.0.0.1:3333", origin: "https://evil.example" }, body: INIT });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.body).toContain("Origin no permitido");
    const localOrigin = await rawRequest({ method: "POST", headers: { ...POST_HEADERS, host: "127.0.0.1:3333", origin: "http://localhost:6274" }, body: INIT });
    expect(localOrigin.status).toBe(200);
    expect((await rawRequest({ method: "POST", path: "/otra", headers: { ...POST_HEADERS, host: "localhost" }, body: INIT })).status).toBe(404);
    const get = await rawRequest({ method: "GET", headers: { accept: "text/event-stream", host: "localhost" } });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe("POST");
    expect((await rawRequest({ method: "DELETE", headers: { host: "localhost" } })).status).toBe(405);
    expect((await rawRequest({ method: "POST", headers: { ...POST_HEADERS, host: "localhost" }, body: "{no es json" })).status).toBe(400);
  });

  it("reglas de Host: loopback sí, otro no; en una interfaz que no es loopback no se valida", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(rejectReason({ host: "[::1]:3333" }, true)).toBeNull();
    expect(rejectReason({ host: "localhost" }, true)).toBeNull();
    expect(rejectReason({}, true)).toContain("Host");
    expect(rejectReason({ host: "127.0.0.1.evil.example:3333" }, true)).toContain("Host");
    expect(rejectReason({ host: "mi-servidor:3333", origin: "https://otra" }, false)).toBeNull();
  });
});

/** Whether HTTP over loopback TCP arrives as sent (a bare server, no MCP): false behind Avast's web shield. */
async function loopbackHttpIsClean(): Promise<boolean> {
  const body = "x".repeat(2000);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json", "content-length": body.length }).end(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const r = await rawRequest({ method: "POST", port, headers: { "content-type": "application/json", host: "localhost" }, body: "{}" });
    return r.headers["content-length"] === String(body.length) && r.body === body;
  } catch {
    return false;
  } finally {
    server.close();
  }
}

const tcpClean = await loopbackHttpIsClean();
if (!tcpClean) console.warn("[http.test] HTTP por TCP local interceptado (¿antivirus?): se saltea la prueba por 127.0.0.1");

describe.skipIf(!tcpClean)("servidor MCP por Streamable HTTP en 127.0.0.1 (TCP)", () => {
  it("escucha solo en 127.0.0.1 por defecto, en /mcp, y responde con el cliente del SDK", async () => {
    const tcp = await startHttpServer(codegraph, { port: 0, log: () => undefined });
    try {
      expect(tcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const client = new Client({ name: "test-tcp", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(tcp.url)) as Transport);
      try {
        expect((await client.listTools()).tools).toHaveLength(6);
        const outside = await client.callTool({ name: "code_read_file", arguments: { path: "../etc/passwd" } });
        expect(outside.isError).toBe(true);
      } finally {
        await client.close();
      }
    } finally {
      await tcp.close();
    }
  });
});
