import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ToolCallEvent } from "./server.js";

export interface Caller {
  principal: string;
  onBehalfOf: string;
}

export interface HttpServerOptions {
  port: number;
  host: string;
  buildServer: (onToolCall: (event: ToolCallEvent) => void) => McpServer;
  log?: (entry: Record<string, unknown>) => void;
}

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const MAX_BODY_BYTES = 1_048_576;
const MAX_EMAIL_LENGTH = 254;
const PLAIN_EMAIL = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
const SUBJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const ABSENT = "-";
const INVALID = "invalid";

function auditEmail(value: unknown): string {
  if (value === undefined || value === "") return ABSENT;
  if (typeof value !== "string" || value.length > MAX_EMAIL_LENGTH || !PLAIN_EMAIL.test(value)) {
    return INVALID;
  }
  return value;
}

function auditSubject(value: unknown): string {
  if (value === undefined || value === "") return ABSENT;
  return typeof value === "string" && SUBJECT_ID.test(value) ? value : INVALID;
}

function bearerPrincipal(authorization: string | undefined): string {
  const payloadSegment = authorization?.match(/^Bearer [^.]+\.([^.]+)\./i)?.[1];
  if (!payloadSegment) return ABSENT;
  try {
    const claims = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8"));
    if (claims.email !== undefined) return auditEmail(claims.email);
    return auditSubject(claims.sub);
  } catch {
    return INVALID;
  }
}

export function callerOf(request: IncomingMessage): Caller {
  const onBehalfOf = request.headers["x-on-behalf-of"];
  return {
    principal: bearerPrincipal(request.headers.authorization),
    onBehalfOf: auditEmail(Array.isArray(onBehalfOf) ? onBehalfOf[0] : onBehalfOf),
  };
}

function logToStderr(entry: Record<string, unknown>): void {
  console.error(JSON.stringify(entry));
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function sendRpcError(response: ServerResponse, status: number, message: string): void {
  sendJson(response, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function rebindingProtection(host: string, port: number) {
  if (!LOOPBACK_HOSTS.has(host)) return {};
  return {
    enableDnsRebindingProtection: true,
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`],
  };
}

async function handleMcpPost(
  request: IncomingMessage,
  response: ServerResponse,
  options: HttpServerOptions,
  listeningPort: number,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch (err) {
    sendRpcError(response, 400, err instanceof Error ? err.message : "Invalid request body.");
    return;
  }
  const caller = callerOf(request);
  const log = options.log ?? logToStderr;
  const server = options.buildServer((event) =>
    log({
      severity: event.ok ? "INFO" : "WARNING",
      message: "tool_call",
      tool: event.tool,
      sub: caller.principal,
      obo: caller.onBehalfOf,
      ok: event.ok,
      duration_ms: event.durationMs,
    }),
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    ...rebindingProtection(options.host, listeningPort),
  });
  response.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

export function startHttpServer(options: HttpServerOptions): Promise<Server> {
  const httpServer = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === HEALTH_PATH && request.method === "GET") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (path !== MCP_PATH) {
      sendJson(response, 404, { error: "Not found." });
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      sendRpcError(response, 405, "Method not allowed. This server is stateless: use POST.");
      return;
    }
    const listeningPort = (httpServer.address() as { port: number }).port;
    handleMcpPost(request, response, options, listeningPort).catch((err) => {
      console.error("MCP request failed:", err);
      if (!response.headersSent) sendRpcError(response, 500, "Internal server error.");
    });
  });
  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => resolve(httpServer));
  });
}
