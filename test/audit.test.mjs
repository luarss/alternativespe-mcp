import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { createBearerAuthenticator } from "../dist/auth.js";
import { AltDmpClient } from "../dist/client.js";
import { ACTIVE_TOKEN, connect, googleIdToken, listen, oidcConfig, startFakeOkta, startMcpWithClient } from "./helpers.mjs";

const TOKEN_PATH = "/v3/token/issue/";
const SAMPLE_UUID = "c16a0ffd-4dbb-4f7b-a9ca-a3a47f93be67";
const logEntries = [];
let stubApi;
let fakeOkta;
let authenticatedServer;
let openServer;

function startRowsApi() {
  return listen(
    createServer((request, response) => {
      request.resume();
      response.setHeader("Content-Type", "application/json");
      if (request.url.startsWith(TOKEN_PATH)) {
        response.end(JSON.stringify({ access_token: "stub", token_duration: 1440, expires_at: "2999-01-01T00:00:00Z" }));
        return;
      }
      if (request.url.includes(SAMPLE_UUID)) {
        response.end(JSON.stringify({ uuid: SAMPLE_UUID, name: "secret company" }));
        return;
      }
      response.end(JSON.stringify({ count: 2, results: [{ name: "secret one" }, { name: "secret two" }] }));
    }),
  );
}

before(async () => {
  stubApi = await startRowsApi();
  fakeOkta = await startFakeOkta([]);
  const altDmpClient = new AltDmpClient({ apiKey: "stub", baseUrl: `http://127.0.0.1:${stubApi.address().port}/v3` });
  authenticatedServer = await startMcpWithClient(altDmpClient, logEntries, {
    authenticate: createBearerAuthenticator({ oidc: oidcConfig(fakeOkta), trustCloudRunIam: true }),
  });
  openServer = await startMcpWithClient(altDmpClient, logEntries);
});

beforeEach(() => {
  logEntries.length = 0;
});

after(() => {
  authenticatedServer.close();
  openServer.close();
  stubApi.close();
  fakeOkta.close();
});

async function auditOf(mcpServer, headers, name, args) {
  const client = await connect(mcpServer, headers);
  await client.callTool({ name, arguments: args });
  await client.close();
  const toolCall = logEntries.find((entry) => entry.message === "tool_call");
  logEntries.length = 0;
  return toolCall;
}

test("logs the number of rows of a list and - for a single record", async () => {
  const listed = await auditOf(openServer, {}, "search_people", { search: "secret search" });
  const detailed = await auditOf(openServer, {}, "get_person", { uuid: SAMPLE_UUID });
  assert.equal(listed.rows, 2);
  assert.equal(detailed.rows, "-");
});

test("logs - as rows for a failed call", async () => {
  const refused = await auditOf(openServer, {}, "get_entity_related", {
    entity: "person",
    uuid: SAMPLE_UUID,
    resource: "deals",
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.rows, "-");
});

test("logs how the caller was authenticated", async () => {
  const okta = await auditOf(authenticatedServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` }, "search_funds", {});
  const google = await auditOf(authenticatedServer, { Authorization: `Bearer ${googleIdToken()}` }, "search_funds", {});
  const none = await auditOf(openServer, {}, "search_funds", {});
  assert.deepEqual([okta.client, google.client, none.client], ["okta", "google", "none"]);
});

test("never logs arguments, returned data or tokens", async () => {
  const client = await connect(authenticatedServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` });
  await client.callTool({ name: "search_people", arguments: { search: "secret search" } });
  await client.callTool({ name: "get_person", arguments: { uuid: SAMPLE_UUID } });
  await client.close();
  const logged = JSON.stringify(logEntries);
  for (const secret of ["secret", SAMPLE_UUID, ACTIVE_TOKEN]) assert.ok(!logged.includes(secret), secret);
});
