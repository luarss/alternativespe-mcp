import { spawn, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AltDmpClient } from "../dist/client.js";
import { startHttpServer } from "../dist/http.js";
import { buildServer } from "../dist/server.js";

export const CLIENT_ID = "test-client";
export const CLIENT_SECRET = "test-secret";
export const ACTIVE_TOKEN = "okta-active-token";
export const OTHER_CLIENT_TOKEN = "okta-other-client-token";
export const INACTIVE_TOKEN = "okta-inactive-token";
export const CACHED_TOKEN = "okta-cached-token";
export const SERVICE_AUDIENCE = "https://mcp.example.com";
export const SERVICE_CALLER = "caller@example.iam.gserviceaccount.com";
export const SIGNING_KEY_ID = "test-key-1";
const ENTRY_POINT = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const RAW_REQUEST_TIMEOUT_MS = 2_000;
const ENTRY_POINT_TIMEOUT_MS = 10_000;
const LIST_TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function base64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function unsignedToken(claims) {
  return `${base64urlJson({ alg: "none" })}.${base64urlJson(claims)}.signature`;
}

export function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

export async function closedPort() {
  const server = await listen(createServer());
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function introspectionAnswer(token) {
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const activeFor = (clientId) => ({
    active: true,
    client_id: clientId,
    username: "user@example.com",
    sub: "00u000000000000000",
    exp: expiry,
  });
  if (token === ACTIVE_TOKEN || token === CACHED_TOKEN) return activeFor(CLIENT_ID);
  if (token === OTHER_CLIENT_TOKEN) return activeFor("another-client");
  return { active: false };
}

export function startFakeOkta(introspectionRequests) {
  return listen(
    createServer(async (request, response) => {
      const form = new URLSearchParams(await readBody(request));
      introspectionRequests.push({
        path: request.url,
        authorization: request.headers.authorization,
        token: form.get("token"),
        tokenTypeHint: form.get("token_type_hint"),
      });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(introspectionAnswer(form.get("token"))));
    }),
  );
}

export function oidcConfig(oktaServer) {
  return {
    issuer: `http://127.0.0.1:${oktaServer.address().port}`,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  };
}

export function serviceTokenConfig() {
  return { audience: SERVICE_AUDIENCE, callers: new Set([SERVICE_CALLER]) };
}

export function generateSigningKey(kid = SIGNING_KEY_ID) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    publicKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
  };
}

export function startFakeGoogleCerts(certs) {
  return listen(
    createServer((request, response) => {
      request.resume();
      certs.requests += 1;
      if (certs.status !== 200) {
        response.writeHead(certs.status);
        response.end();
        return;
      }
      const headers = { "Content-Type": "application/json" };
      if (certs.cacheControl) headers["Cache-Control"] = certs.cacheControl;
      response.writeHead(200, headers);
      response.end(JSON.stringify({ keys: certs.keys.map((signingKey) => signingKey.jwk) }));
    }),
  );
}

export function certsUrl(certsServer) {
  return `http://127.0.0.1:${certsServer.address().port}/oauth2/v3/certs`;
}

export function signedToken(claims, signingKey, header = {}) {
  const signingInput = `${base64urlJson({ alg: "RS256", kid: signingKey.kid, typ: "JWT", ...header })}.${base64urlJson(claims)}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), signingKey.privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

export function serviceClaims(overrides = {}, nowMs = Date.now()) {
  const nowSeconds = Math.floor(nowMs / 1000);
  return {
    iss: "https://accounts.google.com",
    aud: SERVICE_AUDIENCE,
    sub: "107000000000000000001",
    email: SERVICE_CALLER,
    email_verified: true,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
    ...overrides,
  };
}

export function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

function startStubApi() {
  return listen(
    createServer((request, response) => {
      request.resume();
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          request.url.startsWith("/v3/token/issue/")
            ? { access_token: "stub", token_duration: 1440, expires_at: "2999-01-01T00:00:00Z" }
            : { count: 0, results: [] },
        ),
      );
    }),
  );
}

export function startMcpWithClient(altDmpClient, logEntries, { authenticate, protectedResource } = {}) {
  return startHttpServer({
    host: "127.0.0.1",
    port: 0,
    buildServer: (onToolCall) => buildServer(altDmpClient, { onToolCall }),
    log: (entry) => logEntries.push(entry),
    authenticate,
    protectedResource,
  });
}

export async function startMcp({ authenticate, logEntries, protectedResource }) {
  const stubApi = await startStubApi();
  const altDmpClient = new AltDmpClient({
    apiKey: "stub",
    baseUrl: `http://127.0.0.1:${stubApi.address().port}/v3`,
  });
  const mcpServer = await startMcpWithClient(altDmpClient, logEntries, { authenticate, protectedResource });
  mcpServer.on("close", () => stubApi.close());
  return mcpServer;
}

export function mcpUrl(mcpServer, path = "/mcp") {
  return `http://127.0.0.1:${mcpServer.address().port}${path}`;
}

export async function connect(mcpServer, headers) {
  const client = new Client({ name: "auth-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl(mcpServer)), { requestInit: { headers } }));
  return client;
}

export function postListTools(mcpServer, headers = {}) {
  return fetch(mcpUrl(mcpServer), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(LIST_TOOLS),
  });
}

export function rejectionMessages(logEntries) {
  return logEntries
    .filter((entry) => entry.message.startsWith("bearer token rejected"))
    .map((entry) => entry.message);
}

export function startEntryPoint(env) {
  return spawnSync(process.execPath, [ENTRY_POINT], {
    env: { PATH: process.env.PATH, MCP_TRANSPORT: "http", HOST: "127.0.0.1", ...env },
    encoding: "utf8",
    timeout: 10_000,
  });
}

export function sendRawRequestLine(port, requestTarget) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () =>
      socket.write(`GET ${requestTarget} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`),
    );
    socket.setTimeout(RAW_REQUEST_TIMEOUT_MS, () => socket.destroy());
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk;
    });
    socket.on("close", () => resolve(received.split("\r\n")[0]));
    socket.on("error", () => resolve(""));
  });
}

export async function runEntryPointUntilReady(env) {
  const port = await closedPort();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENTRY_POINT], {
      env: { PATH: process.env.PATH, MCP_TRANSPORT: "http", PORT: String(port), ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const giveUp = setTimeout(() => child.kill(), ENTRY_POINT_TIMEOUT_MS);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("running on")) child.kill();
    });
    child.on("exit", (code) => {
      clearTimeout(giveUp);
      resolve({ exitCode: code, stderr, started: stderr.includes("running on") });
    });
  });
}
