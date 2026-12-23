import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createBearerAuthenticator, oidcConfigFromEnv } from "../dist/auth.js";
import {
  ACTIVE_TOKEN,
  CACHED_TOKEN,
  certsUrl,
  CLIENT_ID,
  CLIENT_SECRET,
  closedPort,
  connect,
  generateSigningKey,
  INACTIVE_TOKEN,
  mcpUrl,
  OTHER_CLIENT_TOKEN,
  oidcConfig,
  postListTools,
  rejectionMessages,
  SERVICE_CALLER,
  serviceClaims,
  serviceTokenConfig,
  signedToken,
  startEntryPoint,
  startFakeGoogleCerts,
  startFakeOkta,
  startMcp,
} from "./helpers.mjs";

const introspectionRequests = [];
const logEntries = [];
const signingKey = generateSigningKey();
const certs = { keys: [signingKey], requests: 0, status: 200 };
let fakeOkta;
let fakeGoogleCerts;
let mcpServer;

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
  fakeGoogleCerts = await startFakeGoogleCerts(certs);
  const authenticate = createBearerAuthenticator(
    { oidc: oidcConfig(fakeOkta), serviceTokens: serviceTokenConfig() },
    { certsUrl: certsUrl(fakeGoogleCerts) },
  );
  mcpServer = await startMcp({ authenticate, logEntries });
});

beforeEach(() => {
  introspectionRequests.length = 0;
  logEntries.length = 0;
});

after(() => {
  mcpServer.close();
  fakeGoogleCerts.close();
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

test("accepts a verified Google service token, logs its email and never sends it to Okta", async () => {
  const client = await connect(mcpServer, {
    Authorization: `Bearer ${signedToken(serviceClaims(), signingKey)}`,
    "X-On-Behalf-Of": "analyst@example.com",
  });
  await client.callTool({ name: "search_funds", arguments: {} });
  const toolCall = logEntries.find((entry) => entry.message === "tool_call");
  assert.equal(toolCall.sub, SERVICE_CALLER);
  assert.equal(toolCall.obo, "analyst@example.com");
  assert.equal(introspectionRequests.length, 0);
  await client.close();
});

test("accepts a verified Google service token that also has X-Serverless-Authorization", async () => {
  const googleToken = signedToken(serviceClaims({ iss: "accounts.google.com" }), signingKey);
  const response = await postListTools(mcpServer, {
    Authorization: `Bearer ${googleToken}`,
    "X-Serverless-Authorization": `Bearer ${googleToken}`,
  });
  assert.equal(response.status, 200);
  assert.equal(introspectionRequests.length, 0);
  assert.deepEqual(rejectionMessages(logEntries), []);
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
  const unreachableOkta = {
    issuer: `http://127.0.0.1:${await closedPort()}`,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  };
  const unreachableLog = [];
  const isolatedServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc: unreachableOkta }),
    logEntries: unreachableLog,
  });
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
