import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createBearerAuthenticator } from "../dist/auth.js";
import {
  ACTIVE_TOKEN,
  CONNECTOR_KEY,
  googleIdToken,
  mcpUrl,
  oidcConfig,
  postListTools,
  rejectionMessages,
  startFakeOkta,
  startMcp,
} from "./helpers.mjs";

const PUBLIC_URL = "https://mcp.example.com/mcp";
const METADATA_POINTER = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';
const introspectionRequests = [];
const logEntries = [];
let fakeOkta;
let mcpServer;

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
  const oidc = oidcConfig(fakeOkta);
  mcpServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc, trustCloudRunIam: false }),
    logEntries,
    protectedResource: { resource: PUBLIC_URL, authorizationServer: oidc.issuer },
    connectorKey: CONNECTOR_KEY,
  });
});

beforeEach(() => {
  introspectionRequests.length = 0;
  logEntries.length = 0;
});

after(() => {
  mcpServer.close();
  fakeOkta.close();
});

test("answers 401 missing_connector_key before any token check", async () => {
  const response = await postListTools(mcpServer, { Authorization: `Bearer ${ACTIVE_TOKEN}` });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), METADATA_POINTER);
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: missing_connector_key"]);
  assert.equal(introspectionRequests.length, 0);
});

test("answers 401 wrong_connector_key before any token check and never logs the key", async () => {
  for (const wrongKey of ["wrong", `${CONNECTOR_KEY}x`, CONNECTOR_KEY.slice(0, -1)]) {
    const response = await postListTools(mcpServer, {
      Authorization: `Bearer ${ACTIVE_TOKEN}`,
      "X-Connector-Key": wrongKey,
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), METADATA_POINTER);
  }
  assert.deepEqual(rejectionMessages(logEntries), Array(3).fill("bearer token rejected: wrong_connector_key"));
  assert.equal(introspectionRequests.length, 0);
  assert.ok(!JSON.stringify(logEntries).includes(CONNECTOR_KEY.slice(0, 8)));
});

test("checks the bearer token with Okta once the connector key matches", async () => {
  const response = await postListTools(mcpServer, {
    Authorization: `Bearer ${ACTIVE_TOKEN}`,
    "X-Connector-Key": CONNECTOR_KEY,
  });
  assert.equal(response.status, 200);
  assert.equal(introspectionRequests.length, 1);
  assert.ok(!JSON.stringify(logEntries).includes(CONNECTOR_KEY));
});

test("still refuses a Google token with the right connector key", async () => {
  const response = await postListTools(mcpServer, {
    Authorization: `Bearer ${googleIdToken()}`,
    "X-Connector-Key": CONNECTOR_KEY,
  });
  assert.equal(response.status, 401);
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: google_not_trusted"]);
});

test("keeps /health and the resource metadata open without the connector key", async () => {
  assert.equal((await fetch(mcpUrl(mcpServer, "/health"))).status, 200);
  const metadata = await fetch(mcpUrl(mcpServer, "/.well-known/oauth-protected-resource"));
  assert.equal(metadata.status, 200);
});
