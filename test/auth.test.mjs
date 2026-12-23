import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createOktaAuthenticator, oidcConfigFromEnv } from "../dist/auth.js";
import { AltDmpClient } from "../dist/client.js";
import { startHttpServer } from "../dist/http.js";
import { buildServer } from "../dist/server.js";

const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-secret";
const INTROSPECTION_PATH = "/oauth2/v1/introspect";
const ENTRY_POINT = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const ACTIVE_TOKEN = "okta-active-token";
const OTHER_CLIENT_TOKEN = "okta-other-client-token";
const INACTIVE_TOKEN = "okta-inactive-token";
const CACHED_TOKEN = "okta-cached-token";
const LIST_TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function unsignedToken(claims) {
  const segment = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "none" })}.${segment(claims)}.signature`;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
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

function startFakeOkta(introspectionRequests) {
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

function startMcp(stubApi, authenticate, logEntries) {
  const altDmpClient = new AltDmpClient({
    apiKey: "stub",
    baseUrl: `http://127.0.0.1:${stubApi.address().port}/v3`,
  });
  return startHttpServer({
    host: "127.0.0.1",
    port: 0,
    buildServer: (onToolCall) => buildServer(altDmpClient, { onToolCall }),
    log: (entry) => logEntries.push(entry),
    authenticate,
  });
}

function oktaAuthenticator(issuerPort) {
  return createOktaAuthenticator({
    issuer: `http://127.0.0.1:${issuerPort}`,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
}

async function connect(mcpServer, headers) {
  const client = new Client({ name: "auth-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpServer.address().port}/mcp`), {
      requestInit: { headers },
    }),
  );
  return client;
}

function postListTools(mcpServer, headers = {}) {
  return fetch(`http://127.0.0.1:${mcpServer.address().port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(LIST_TOOLS),
  });
}

function rejectionMessages(logEntries) {
  return logEntries
    .filter((entry) => entry.message.startsWith("bearer token rejected"))
    .map((entry) => entry.message);
}

const introspectionRequests = [];
const logEntries = [];
let fakeOkta;
let stubApi;
let mcpServer;

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
  stubApi = await startStubApi();
  mcpServer = await startMcp(stubApi, oktaAuthenticator(fakeOkta.address().port), logEntries);
});

beforeEach(() => {
  introspectionRequests.length = 0;
  logEntries.length = 0;
});

after(() => {
  mcpServer.close();
  stubApi.close();
  fakeOkta.close();
});

test("leaves OIDC off when no ALTDMP_OIDC_* variable is set", () => {
  assert.equal(oidcConfigFromEnv({}), undefined);
});

test("refuses a non-https issuer unless it is a loopback host", () => {
  const settings = { ALTDMP_OIDC_CLIENT_ID: CLIENT_ID, ALTDMP_OIDC_CLIENT_SECRET: CLIENT_SECRET };
  assert.throws(
    () => oidcConfigFromEnv({ ...settings, ALTDMP_OIDC_ISSUER: "http://okta.example.com" }),
    /must use https/,
  );
  assert.equal(
    oidcConfigFromEnv({ ...settings, ALTDMP_OIDC_ISSUER: "https://okta.example.com/" }).issuer,
    "https://okta.example.com",
  );
  assert.equal(
    oidcConfigFromEnv({ ...settings, ALTDMP_OIDC_ISSUER: "http://127.0.0.1:9" }).issuer,
    "http://127.0.0.1:9",
  );
});

test("exits at start-up when OIDC is only partly configured", () => {
  const result = spawnSync(process.execPath, [ENTRY_POINT], {
    env: {
      PATH: process.env.PATH,
      MCP_TRANSPORT: "http",
      HOST: "127.0.0.1",
      ALTDMP_OIDC_ISSUER: "https://okta.example.com",
    },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALTDMP_OIDC_CLIENT_ID, ALTDMP_OIDC_CLIENT_SECRET must also be set/);
});

test("serves /health without a bearer token", async () => {
  const health = await fetch(`http://127.0.0.1:${mcpServer.address().port}/health`);
  assert.equal(health.status, 200);
});

test("answers 401 when the request has no bearer token", async () => {
  const response = await postListTools(mcpServer);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: missing_token"]);
  assert.equal(introspectionRequests.length, 0);
});

test("accepts a Google-issued token without X-Serverless-Authorization and never sends it to Okta", async () => {
  const client = await connect(mcpServer, {
    Authorization: `Bearer ${unsignedToken({
      iss: "https://accounts.google.com",
      email: "job@example.iam.gserviceaccount.com",
    })}`,
    "X-On-Behalf-Of": "analyst@example.com",
  });
  await client.callTool({ name: "search_funds", arguments: {} });
  const toolCall = logEntries.find((entry) => entry.message === "tool_call");
  assert.equal(toolCall.sub, "job@example.iam.gserviceaccount.com");
  assert.equal(toolCall.obo, "analyst@example.com");
  assert.equal(introspectionRequests.length, 0);
  await client.close();
});

test("sends a Google-issued token with X-Serverless-Authorization to Okta", async () => {
  const googleToken = unsignedToken({ iss: "accounts.google.com", sub: "107000000000000000001" });
  const response = await postListTools(mcpServer, {
    Authorization: `Bearer ${googleToken}`,
    "X-Serverless-Authorization": `Bearer ${googleToken}`,
  });
  assert.equal(response.status, 401);
  assert.equal(introspectionRequests.length, 1);
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: inactive"]);
});

test("accepts an active Okta token for this client and logs the user name", async () => {
  const client = await connect(mcpServer, {
    Authorization: `Bearer ${ACTIVE_TOKEN}`,
    "X-On-Behalf-Of": "someone-else@example.com",
  });
  await client.callTool({ name: "search_funds", arguments: {} });
  const toolCall = logEntries.find((entry) => entry.message === "tool_call");
  assert.equal(toolCall.sub, "user@example.com");
  assert.equal(toolCall.obo, "-");
  const expectedCredentials = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
  assert.deepEqual(introspectionRequests[0], {
    path: "/oauth2/v1/introspect",
    authorization: `Basic ${expectedCredentials}`,
    token: ACTIVE_TOKEN,
    tokenTypeHint: "access_token",
  });
  assert.ok(!JSON.stringify(logEntries).includes(ACTIVE_TOKEN));
  await client.close();
});

test("answers 401 for an inactive Okta token", async () => {
  const response = await postListTools(mcpServer, { Authorization: `Bearer ${INACTIVE_TOKEN}` });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: inactive"]);
  assert.ok(!JSON.stringify(logEntries).includes(INACTIVE_TOKEN));
});

test("answers 403 for an active Okta token issued to another client", async () => {
  const response = await postListTools(mcpServer, { Authorization: `Bearer ${OTHER_CLIENT_TOKEN}` });
  assert.equal(response.status, 403);
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: wrong_client"]);
});

test("answers 401 when Okta cannot be reached", async () => {
  const closedServer = await listen(createServer());
  const closedPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));
  const unreachableLog = [];
  const isolatedServer = await startMcp(stubApi, oktaAuthenticator(closedPort), unreachableLog);
  const response = await postListTools(isolatedServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  assert.deepEqual(rejectionMessages(unreachableLog), [
    "bearer token rejected: introspection_unreachable",
  ]);
  isolatedServer.close();
});

test("reuses a positive introspection result for the same token", async () => {
  const headers = { Authorization: `Bearer ${CACHED_TOKEN}` };
  const firstResponse = await postListTools(mcpServer, headers);
  const secondResponse = await postListTools(mcpServer, headers);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(introspectionRequests.length, 1);
});
