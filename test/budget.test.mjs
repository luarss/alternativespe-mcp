import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { createBearerAuthenticator } from "../dist/auth.js";
import { AltDmpClient } from "../dist/client.js";
import { PrincipalBudgets } from "../dist/rate-budget.js";
import {
  ACTIVE_TOKEN,
  connect,
  googleIdToken,
  listen,
  mcpUrl,
  oidcConfig,
  OTHER_USER_TOKEN,
  startFakeOkta,
  startMcpWithClient,
} from "./helpers.mjs";

const TOKEN_PATH = "/v3/token/issue/";
const PER_USER_BUDGET = 3;
const upstreamPaths = [];
let stubApi;
let fakeOkta;
let mcpServer;

function startRecordingApi() {
  return listen(
    createServer((request, response) => {
      if (!request.url.startsWith(TOKEN_PATH)) upstreamPaths.push(request.url);
      request.resume();
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          request.url.startsWith(TOKEN_PATH)
            ? { access_token: "stub", token_duration: 1440, expires_at: "2999-01-01T00:00:00Z" }
            : { count: 0, results: [] },
        ),
      );
    }),
  );
}

before(async () => {
  stubApi = await startRecordingApi();
  fakeOkta = await startFakeOkta([]);
});

beforeEach(async () => {
  upstreamPaths.length = 0;
  const altDmpClient = new AltDmpClient({
    apiKey: "stub",
    baseUrl: `http://127.0.0.1:${stubApi.address().port}/v3`,
  });
  mcpServer?.close();
  mcpServer = await startMcpWithClient(altDmpClient, [], {
    authenticate: createBearerAuthenticator({ oidc: oidcConfig(fakeOkta), trustCloudRunIam: true }),
    userBudgets: new PrincipalBudgets(PER_USER_BUDGET),
  });
});

after(() => {
  mcpServer.close();
  stubApi.close();
  fakeOkta.close();
});

async function searchFundsTimes(token, times) {
  const client = await connect(mcpServer, { Authorization: `Bearer ${token}` });
  const results = [];
  for (let call = 0; call < times; call++) {
    results.push(await client.callTool({ name: "search_funds", arguments: {} }));
  }
  await client.close();
  return results;
}

test("refuses a JSON-RPC batch with 400 and calls no tool", async () => {
  const batch = Array.from({ length: 5 }, (_, index) => ({
    jsonrpc: "2.0",
    id: index + 1,
    method: "tools/call",
    params: { name: "search_funds", arguments: {} },
  }));
  const response = await fetch(mcpUrl(mcpServer), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${ACTIVE_TOKEN}`,
    },
    body: JSON.stringify(batch),
  });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.error.code, -32600);
  assert.match(body.error.message, /Batch requests are not supported/);
  assert.deepEqual(upstreamPaths, []);
});

test("refuses a user's calls above the per-user budget and names the wait", async () => {
  const results = await searchFundsTimes(ACTIVE_TOKEN, PER_USER_BUDGET + 1);
  assert.deepEqual(
    results.map((result) => Boolean(result.isError)),
    [false, false, false, true],
  );
  assert.match(
    results[PER_USER_BUDGET].content[0].text,
    new RegExp(`${PER_USER_BUDGET} API requests per minute for each user, and your budget is spent\\. Retry in \\d+ seconds\\.`),
  );
  assert.equal(upstreamPaths.length, PER_USER_BUDGET);
});

test("keeps a separate budget for each user", async () => {
  await searchFundsTimes(ACTIVE_TOKEN, PER_USER_BUDGET + 1);
  const otherUserResults = await searchFundsTimes(OTHER_USER_TOKEN, PER_USER_BUDGET);
  assert.ok(otherUserResults.every((result) => !result.isError));
});

test("does not apply the per-user budget to service callers", async () => {
  const results = await searchFundsTimes(googleIdToken(), PER_USER_BUDGET + 3);
  assert.ok(results.every((result) => !result.isError));
});
