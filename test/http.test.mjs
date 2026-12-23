import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AltDmpClient } from "../dist/client.js";
import { startHttpServer } from "../dist/http.js";
import { buildServer } from "../dist/server.js";

const TOKEN_PATH = "/v3/token/issue/";
const MAX_ROWS = 50;
const SAMPLE_UUID = "c16a0ffd-4dbb-4f7b-a9ca-a3a47f93be67";

function unsignedToken(claims) {
  const segment = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "none" })}.${segment(claims)}.signature`;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function startStubApi(upstreamRequests) {
  return listen(
    createServer((request, response) => {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname !== TOKEN_PATH) {
        upstreamRequests.push({ path: url.pathname, limit: url.searchParams.get("limit") });
      }
      request.resume();
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          url.pathname === TOKEN_PATH
            ? { access_token: "stub", token_duration: 1440, expires_at: "2999-01-01T00:00:00Z" }
            : { count: 0, results: [] },
        ),
      );
    }),
  );
}

async function startMcp(stubApi, clientOptions, logEntries) {
  const altDmpClient = new AltDmpClient({
    apiKey: "stub",
    baseUrl: `http://127.0.0.1:${stubApi.address().port}/v3`,
    ...clientOptions,
  });
  return startHttpServer({
    host: "127.0.0.1",
    port: 0,
    buildServer: (serverOptions) => buildServer(altDmpClient, serverOptions),
    log: (entry) => logEntries.push(entry),
  });
}

async function connect(mcpServer, headers = {}) {
  const client = new Client({ name: "http-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpServer.address().port}/mcp`), {
      requestInit: { headers },
    }),
  );
  return client;
}

const upstreamRequests = [];
const logEntries = [];
let stubApi;
let mcpServer;

before(async () => {
  stubApi = await startStubApi(upstreamRequests);
  mcpServer = await startMcp(stubApi, { maxRowsPerCall: MAX_ROWS }, logEntries);
});

after(() => {
  mcpServer.close();
  stubApi.close();
});

test("lists the tools over stateless HTTP and states the row cap", async () => {
  const client = await connect(mcpServer);
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "search_capital_receivers"));
  assert.match(client.getInstructions(), new RegExp(`at most ${MAX_ROWS} rows`));
  await client.close();
});

test("lowers a limit above the row cap and keeps a limit below it", async () => {
  const client = await connect(mcpServer);
  upstreamRequests.length = 0;
  await client.callTool({ name: "search_capital_receivers", arguments: { limit: 1000 } });
  await client.callTool({ name: "search_capital_receivers", arguments: { limit: 5 } });
  await client.callTool({
    name: "get_entity_related",
    arguments: { entity: "capital_receiver", uuid: SAMPLE_UUID, resource: "deals", limit: 1000 },
  });
  assert.deepEqual(
    upstreamRequests.map((request) => request.limit),
    [String(MAX_ROWS), "5", String(MAX_ROWS)],
  );
  await client.close();
});

test("caps a call without a limit when the row cap is below the API default", async () => {
  const smallCapLog = [];
  const smallCapServer = await startMcp(stubApi, { maxRowsPerCall: 10 }, smallCapLog);
  const client = await connect(smallCapServer);
  upstreamRequests.length = 0;
  await client.callTool({ name: "search_capital_receivers", arguments: {} });
  await client.callTool({
    name: "get_entity_related",
    arguments: { entity: "person", uuid: SAMPLE_UUID, resource: "roles" },
  });
  await client.callTool({ name: "get_person", arguments: { uuid: SAMPLE_UUID } });
  assert.deepEqual(
    upstreamRequests.map((request) => request.limit),
    ["10", "10", null],
  );
  await client.close();
  smallCapServer.close();
});

test("logs the sub claim when the bearer token has no email", async () => {
  const client = await connect(mcpServer, {
    Authorization: `Bearer ${unsignedToken({ sub: "107000000000000000001" })}`,
  });
  logEntries.length = 0;
  await client.callTool({ name: "search_funds", arguments: {} });
  assert.equal(logEntries[0].sub, "107000000000000000001");
  await client.close();
});

test("logs each tool call with the caller and without the arguments", async () => {
  const client = await connect(mcpServer, {
    Authorization: `Bearer ${unsignedToken({ email: "crm@example.iam.gserviceaccount.com" })}`,
    "X-On-Behalf-Of": "analyst@example.com",
  });
  logEntries.length = 0;
  await client.callTool({ name: "search_people", arguments: { search: "private name" } });
  assert.equal(logEntries.length, 1);
  assert.deepEqual(
    { ...logEntries[0], duration_ms: 0 },
    {
      severity: "INFO",
      message: "tool_call",
      tool: "search_people",
      sub: "crm@example.iam.gserviceaccount.com",
      obo: "analyst@example.com",
      client: "none",
      ok: true,
      rows: 0,
      duration_ms: 0,
    },
  );
  assert.ok(!JSON.stringify(logEntries).includes("private name"));
  await client.close();
});

test("logs an absent caller as - and a malformed one as invalid", async () => {
  const anonymous = await connect(mcpServer);
  const malformed = await connect(mcpServer, { "X-On-Behalf-Of": "not an email\tinjected=1" });
  logEntries.length = 0;
  await anonymous.callTool({ name: "search_funds", arguments: {} });
  await malformed.callTool({ name: "search_funds", arguments: {} });
  assert.deepEqual(
    logEntries.map((entry) => [entry.sub, entry.obo]),
    [
      ["-", "-"],
      ["-", "invalid"],
    ],
  );
  await anonymous.close();
  await malformed.close();
});

test("refuses API requests above the per-minute budget", async () => {
  const limitedLog = [];
  const limitedServer = await startMcp(stubApi, { maxRequestsPerMinute: 3 }, limitedLog);
  const client = await connect(limitedServer);
  const results = [];
  for (let call = 0; call < 3; call++) {
    results.push(await client.callTool({ name: "search_funds", arguments: {} }));
  }
  assert.deepEqual(
    results.map((result) => Boolean(result.isError)),
    [false, false, true],
  );
  assert.match(results[2].content[0].text, /3 API requests per minute/);
  assert.equal(limitedLog[2].ok, false);
  await client.close();
  limitedServer.close();
});

test("serves /health and rejects other methods and paths", async () => {
  const base = `http://127.0.0.1:${mcpServer.address().port}`;
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });
  assert.equal((await fetch(`${base}/mcp`)).status, 405);
  assert.equal((await fetch(`${base}/other`)).status, 404);
  const badBody = await fetch(`${base}/mcp`, { method: "POST", body: "{not json" });
  assert.equal(badBody.status, 400);
});

test("rejects a foreign Host header on the loopback interface", async () => {
  const response = await new Promise((resolve, reject) => {
    const request = createRequest(mcpServer.address().port, "evil.example");
    request.on("response", resolve);
    request.on("error", reject);
    request.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  });
  assert.equal(response.statusCode, 403);
});

function createRequest(port, hostHeader) {
  return httpRequest({
    host: "127.0.0.1",
    port,
    path: "/mcp",
    method: "POST",
    headers: {
      Host: hostHeader,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
  });
}

function postRpc(port, body) {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body,
  });
}

function batchRelatedCall(uuids) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "batch_related", arguments: { endpoint: "people_roles", uuids } },
  });
}

test("accepts a batch_related call with 1000 UUIDs and refuses a body above 64 KiB with 400", async () => {
  const port = mcpServer.address().port;
  const thousandUuids = Array.from({ length: 1000 }, (_, index) =>
    `c16a0ffd-4dbb-4f7b-a9ca-${String(index).padStart(12, "0")}`,
  );
  const fullBatch = batchRelatedCall(thousandUuids);
  assert.ok(fullBatch.length < 65_536, `body is ${fullBatch.length} bytes`);
  upstreamRequests.length = 0;
  const accepted = await postRpc(port, fullBatch);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).result.isError, undefined);
  assert.deepEqual(upstreamRequests.map((request) => request.path), ["/v3/partners/people/roles/"]);
  const oversized = await postRpc(port, JSON.stringify({ padding: "x".repeat(65_536) }));
  assert.equal(oversized.status, 400);
  assert.equal(oversized.headers.get("connection"), "close");
  assert.match(await oversized.text(), /too large/);
  const next = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(next.status, 200);
});
