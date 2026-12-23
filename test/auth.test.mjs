import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { createBearerAuthenticator, oidcConfigFromEnv } from "../dist/auth.js";
import {
  ACTIVE_TOKEN,
  CACHED_TOKEN,
  CLIENT_ID,
  CLIENT_SECRET,
  closedPort,
  connect,
  googleIdToken,
  INACTIVE_TOKEN,
  listen,
  mcpUrl,
  NOT_USER_ACCESS_TOKENS,
  OTHER_CLIENT_TOKEN,
  oidcConfig,
  postListTools,
  rejectionMessages,
  SERVICE_CALLER,
  startEntryPoint,
  startFakeOkta,
  startMcp,
} from "./helpers.mjs";

const introspectionRequests = [];
const logEntries = [];
let fakeOkta;
let mcpServer;
let trustingServer;

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
  const oidc = oidcConfig(fakeOkta);
  mcpServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc, trustCloudRunIam: false }),
    logEntries,
  });
  trustingServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc, trustCloudRunIam: true }),
    logEntries,
  });
});

beforeEach(() => {
  introspectionRequests.length = 0;
  logEntries.length = 0;
});

after(() => {
  mcpServer.close();
  trustingServer.close();
  fakeOkta.close();
});

function assertUnavailable(response) {
  assert.equal(response.status, 503);
  assert.match(response.headers.get("retry-after") ?? "", /^[1-9][0-9]*$/);
  assert.equal(response.headers.get("www-authenticate"), null);
}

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
  const result = startEntryPoint({ ALTDMP_OIDC_ISSUER: "https://okta.example.com" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALTDMP_OIDC_CLIENT_ID, ALTDMP_OIDC_CLIENT_SECRET must also be set/);
});

test("serves /health without a bearer token", async () => {
  const health = await fetch(mcpUrl(mcpServer, "/health"));
  assert.equal(health.status, 200);
});

test("answers 401 when the request has no bearer token", async () => {
  const response = await postListTools(mcpServer);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: missing_token"]);
  assert.equal(introspectionRequests.length, 0);
});

test("with ALTDMP_TRUST_CLOUD_RUN_IAM, accepts a Google token that Cloud Run checked and never sends it to Okta", async () => {
  const client = await connect(trustingServer, {
    Authorization: `Bearer ${googleIdToken()}`,
    "X-On-Behalf-Of": "analyst@example.com",
  });
  await client.callTool({ name: "search_funds", arguments: {} });
  const toolCall = logEntries.find((entry) => entry.message === "tool_call");
  assert.equal(toolCall.sub, SERVICE_CALLER);
  assert.equal(toolCall.obo, "analyst@example.com");
  assert.equal(introspectionRequests.length, 0);
  await client.close();
});

test("with ALTDMP_TRUST_CLOUD_RUN_IAM, refuses a Google token next to X-Serverless-Authorization", async () => {
  const response = await postListTools(trustingServer, {
    Authorization: `Bearer ${googleIdToken()}`,
    "X-Serverless-Authorization": `Bearer ${googleIdToken()}`,
  });
  assert.equal(response.status, 401);
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: google_not_trusted"]);
  assert.equal(introspectionRequests.length, 0);
});

test("without ALTDMP_TRUST_CLOUD_RUN_IAM, refuses every Google token without calling Okta", async () => {
  for (const issuer of ["https://accounts.google.com", "accounts.google.com"]) {
    const response = await postListTools(mcpServer, { Authorization: `Bearer ${googleIdToken({ iss: issuer })}` });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
  }
  assert.deepEqual(rejectionMessages(logEntries), [
    "bearer token rejected: google_not_trusted",
    "bearer token rejected: google_not_trusted",
  ]);
  assert.equal(introspectionRequests.length, 0);
});

test("checks Okta tokens the same way with ALTDMP_TRUST_CLOUD_RUN_IAM", async () => {
  const accepted = await postListTools(trustingServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` });
  const refused = await postListTools(trustingServer, { Authorization: `Bearer ${INACTIVE_TOKEN}` });
  assert.equal(accepted.status, 200);
  assert.equal(refused.status, 401);
  assert.equal(introspectionRequests.length, 2);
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

test("answers 503 with Retry-After and no challenge when Okta cannot be reached", async () => {
  const unreachableOkta = {
    issuer: `http://127.0.0.1:${await closedPort()}`,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  };
  const unreachableLog = [];
  const isolatedServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc: unreachableOkta, trustCloudRunIam: false }),
    logEntries: unreachableLog,
  });
  const response = await postListTools(isolatedServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` });
  assertUnavailable(response);
  assert.deepEqual(rejectionMessages(unreachableLog), [
    "bearer token rejected: introspection_unreachable",
  ]);
  isolatedServer.close();
});

test("answers 503 with Retry-After and no challenge when Okta answers with an error", async () => {
  const failingOkta = await listen(
    createServer((request, response) => {
      request.resume();
      response.statusCode = 500;
      response.end("upstream failure");
    }),
  );
  const failingLog = [];
  const isolatedServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc: oidcConfig(failingOkta), trustCloudRunIam: false }),
    logEntries: failingLog,
  });
  const response = await postListTools(isolatedServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` });
  assertUnavailable(response);
  assert.deepEqual(rejectionMessages(failingLog), ["bearer token rejected: introspection_error"]);
  isolatedServer.close();
  failingOkta.close();
});

test("reuses a positive introspection result for the same token", async () => {
  const headers = { Authorization: `Bearer ${CACHED_TOKEN}` };
  const firstResponse = await postListTools(mcpServer, headers);
  const secondResponse = await postListTools(mcpServer, headers);
  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  assert.equal(introspectionRequests.length, 1);
});

for (const token of Object.keys(NOT_USER_ACCESS_TOKENS)) {
  test(`answers 401 not_user_access_token for the active Okta token ${token}`, async () => {
    const response = await postListTools(mcpServer, { Authorization: `Bearer ${token}` });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
    assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: not_user_access_token"]);
  });
}
