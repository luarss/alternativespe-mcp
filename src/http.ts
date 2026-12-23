import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  type CallerAuthenticator,
  type CallerIdentity,
  type CallerRejection,
  type RejectionReason,
  serviceCaller,
} from "./auth.js";
import { connectorKeyProblem } from "./connector-key.js";
import {
  bearerChallenge,
  isMetadataPath,
  metadataDocument,
  type ProtectedResource,
} from "./protected-resource.js";
import { isLoopbackHost } from "./loopback.js";
import type { PrincipalBudgets } from "./rate-budget.js";
import type { BuildServerOptions } from "./server.js";

export interface HttpServerOptions {
  port: number;
  host: string;
  buildServer: (serverOptions: BuildServerOptions) => McpServer;
  userBudgets?: PrincipalBudgets;
  log?: (entry: Record<string, unknown>) => void;
  authenticate?: CallerAuthenticator;
  protectedResource?: ProtectedResource;
  connectorKey?: string;
}

const REASONS_WITHOUT_TOKEN_CHECK = new Set<RejectionReason>([
  "missing_token",
  "missing_connector_key",
  "wrong_connector_key",
]);
const SERVER_ERROR_CODE = -32000;
const INVALID_REQUEST_CODE = -32600;
const BATCH_REFUSAL =
  "Batch requests are not supported. Send one JSON-RPC request per HTTP request.";
const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const MAX_BODY_BYTES = 65_536;
const METADATA_CACHE_CONTROL = "public, max-age=3600";

function logToStderr(entry: Record<string, unknown>): void {
  console.error(JSON.stringify(entry));
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  response.end(JSON.stringify(body));
}

function sendRpcError(
  response: ServerResponse,
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
  code = SERVER_ERROR_CODE,
): void {
  sendJson(response, status, { jsonrpc: "2.0", error: { code, message }, id: null }, extraHeaders);
}

function sendRejection(
  response: ServerResponse,
  rejection: CallerRejection,
  protectedResource: ProtectedResource | undefined,
): void {
  if (rejection.status === 503) {
    sendRpcError(response, 503, "The bearer token could not be checked now. Retry later.", {
      "Retry-After": String(rejection.retryAfterSeconds),
    });
    return;
  }
  if (rejection.status === 403) {
    sendRpcError(response, 403, "The bearer token was not issued to this server's client.");
    return;
  }
  const tokenWasSent = !REASONS_WITHOUT_TOKEN_CHECK.has(rejection.reason);
  sendRpcError(response, 401, "A valid bearer token is required.", {
    "WWW-Authenticate": bearerChallenge(protectedResource, tokenWasSent),
  });
}

async function identifyCaller(
  request: IncomingMessage,
  options: HttpServerOptions,
): Promise<CallerIdentity> {
  const keyProblem = connectorKeyProblem(request.headers, options.connectorKey);
  if (keyProblem) return { kind: "rejected", status: 401, reason: keyProblem };
  if (!options.authenticate) return serviceCaller(request.headers, "none");
  return options.authenticate(request.headers);
}

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body is too large.");
    this.name = "BodyTooLargeError";
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function rebindingProtection(host: string, port: number) {
  if (!isLoopbackHost(host)) return {};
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
  const log = options.log ?? logToStderr;
  const caller = await identifyCaller(request, options);
  if (caller.kind === "rejected") {
    request.resume();
    log({ severity: "WARNING", message: `bearer token rejected: ${caller.reason}`, status: caller.status });
    sendRejection(response, caller, options.protectedResource);
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch (err) {
    const closeConnection: Record<string, string> =
      err instanceof BodyTooLargeError ? { Connection: "close" } : {};
    sendRpcError(response, 400, err instanceof Error ? err.message : "Invalid request body.", closeConnection);
    return;
  }
  if (Array.isArray(body)) {
    sendRpcError(response, 400, BATCH_REFUSAL, {}, INVALID_REQUEST_CODE);
    return;
  }
  const server = options.buildServer({
    onToolCall: (event) =>
      log({
        severity: event.ok ? "INFO" : "WARNING",
        message: "tool_call",
        tool: event.tool,
        sub: caller.principal,
        obo: caller.onBehalfOf,
        client: caller.authenticatedBy,
        ok: event.ok,
        rows: event.rows,
        duration_ms: event.durationMs,
        ...(event.vendorFailure ? { vendor_error: event.vendorFailure } : {}),
      }),
    callerBudget: caller.kind === "user" ? options.userBudgets?.budgetFor(caller.principal) : undefined,
    offerFeedback: false,
  });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    ...rebindingProtection(options.host, listeningPort),
  });
  response.on("close", () => {
    transport.close().catch((err) => logFailure(log, "transport close failed", err));
    server.close().catch((err) => logFailure(log, "server close failed", err));
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

function requestPath(rawUrl: string | undefined): string | undefined {
  try {
    return new URL(rawUrl ?? "/", "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

function logFailure(log: (entry: Record<string, unknown>) => void, message: string, err: unknown): void {
  log({
    severity: "ERROR",
    message,
    error: err instanceof Error ? `${err.name}: ${err.message}` : "non-error thrown",
  });
}

function answerFailure(
  response: ServerResponse,
  log: (entry: Record<string, unknown>) => void,
  err: unknown,
): void {
  try {
    logFailure(log, "request failed", err);
    if (response.headersSent) {
      response.destroy();
      return;
    }
    sendRpcError(response, 500, "Internal server error.");
  } catch {
    response.destroy();
  }
}

function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: HttpServerOptions,
  listeningPort: number,
): Promise<void> | undefined {
  const path = requestPath(request.url);
  if (path === undefined) {
    sendJson(response, 400, { error: "Bad request target." });
    return undefined;
  }
  if (path === HEALTH_PATH && request.method === "GET") {
    sendJson(response, 200, { status: "ok" });
    return undefined;
  }
  const { protectedResource } = options;
  if (protectedResource && request.method === "GET" && isMetadataPath(path)) {
    sendJson(response, 200, metadataDocument(protectedResource), {
      "Cache-Control": METADATA_CACHE_CONTROL,
    });
    return undefined;
  }
  if (path !== MCP_PATH) {
    sendJson(response, 404, { error: "Not found." });
    return undefined;
  }
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendRpcError(response, 405, "Method not allowed. This server is stateless: use POST.");
    return undefined;
  }
  return handleMcpPost(request, response, options, listeningPort);
}

export function startHttpServer(options: HttpServerOptions): Promise<Server> {
  if (!options.authenticate && !isLoopbackHost(options.host)) {
    return Promise.reject(
      new Error(`Refusing to serve HTTP on ${options.host} without an authenticator.`),
    );
  }
  const log = options.log ?? logToStderr;
  const httpServer = createServer((request, response) => {
    try {
      const listeningPort = (httpServer.address() as { port: number }).port;
      routeRequest(request, response, options, listeningPort)?.catch((err) =>
        answerFailure(response, log, err),
      );
    } catch (err) {
      answerFailure(response, log, err);
    }
  });
  return new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, options.host, () => resolve(httpServer));
  });
}
