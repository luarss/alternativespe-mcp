import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createBearerAuthenticator } from "../dist/auth.js";
import { httpAuthConfigFromEnv } from "../dist/auth-config.js";
import {
  INACTIVE_TOKEN,
  mcpUrl,
  oidcConfig,
  postListTools,
  startEntryPoint,
  startFakeOkta,
  startMcp,
} from "./helpers.mjs";

const PUBLIC_URL = "https://mcp.example.com/mcp";
const METADATA_POINTER = 'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';
const OIDC_ENV = {
  ALTDMP_OIDC_ISSUER: "https://okta.example.com",
  ALTDMP_OIDC_CLIENT_ID: "test-client",
  ALTDMP_OIDC_CLIENT_SECRET: "test-secret",
};
const introspectionRequests = [];
let fakeOkta;
let discoverableServer;
let plainServer;

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
  const oidc = oidcConfig(fakeOkta);
  discoverableServer = await startMcp({
    authenticate: createBearerAuthenticator({ oidc, trustCloudRunIam: false }),
    logEntries: [],
    protectedResource: { resource: PUBLIC_URL, authorizationServer: oidc.issuer },
  });
  plainServer = await startMcp({ authenticate: createBearerAuthenticator({ oidc, trustCloudRunIam: false }), logEntries: [] });
});

after(() => {
  discoverableServer.close();
  plainServer.close();
  fakeOkta.close();
});

for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
  test(`serves the protected resource metadata at ${path}`, async () => {
    const response = await fetch(mcpUrl(discoverableServer, path));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
    assert.deepEqual(await response.json(), {
      resource: PUBLIC_URL,
      authorization_servers: [oidcConfig(fakeOkta).issuer],
      scopes_supported: ["openid", "profile", "email"],
      bearer_methods_supported: ["header"],
    });
  });

  test(`answers 404 at ${path} when ALTDMP_PUBLIC_URL is unset`, async () => {
    assert.equal((await fetch(mcpUrl(plainServer, path))).status, 404);
  });
}

test("points a request without a token to the metadata and names no error", async () => {
  const response = await postListTools(discoverableServer);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), `Bearer ${METADATA_POINTER}`);
});

test("points a request with a rejected token to the metadata and names invalid_token", async () => {
  const response = await postListTools(discoverableServer, { Authorization: `Bearer ${INACTIVE_TOKEN}` });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), `Bearer ${METADATA_POINTER}, error="invalid_token"`);
});

test("keeps the old challenge when ALTDMP_PUBLIC_URL is unset", async () => {
  const response = await postListTools(plainServer);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
});

test("keeps unknown paths at 404 and /health unchanged", async () => {
  assert.equal((await fetch(mcpUrl(discoverableServer, "/.well-known/other"))).status, 404);
  assert.equal((await fetch(mcpUrl(discoverableServer, "/.well-known/oauth-protected-resource/x"))).status, 404);
  const health = await fetch(mcpUrl(discoverableServer, "/health"));
  assert.deepEqual(await health.json(), { status: "ok" });
});

test("reads ALTDMP_PUBLIC_URL as the resource and the issuer as its authorization server", () => {
  const config = httpAuthConfigFromEnv({ ...OIDC_ENV, ALTDMP_PUBLIC_URL: PUBLIC_URL });
  assert.deepEqual(config.protectedResource, {
    resource: PUBLIC_URL,
    authorizationServer: "https://okta.example.com",
  });
  assert.equal(httpAuthConfigFromEnv(OIDC_ENV).protectedResource, undefined);
});

test("refuses a public URL that is not https or has a fragment", () => {
  assert.throws(
    () => httpAuthConfigFromEnv({ ...OIDC_ENV, ALTDMP_PUBLIC_URL: "http://mcp.example.com/mcp" }),
    /ALTDMP_PUBLIC_URL must use https/,
  );
  assert.throws(
    () => httpAuthConfigFromEnv({ ...OIDC_ENV, ALTDMP_PUBLIC_URL: "https://mcp.example.com/mcp#x" }),
    /must not contain a fragment/,
  );
  assert.equal(
    httpAuthConfigFromEnv({ ...OIDC_ENV, ALTDMP_PUBLIC_URL: "http://127.0.0.1:8080/mcp" }).protectedResource.resource,
    "http://127.0.0.1:8080/mcp",
  );
});

test("exits at start-up when ALTDMP_PUBLIC_URL is set without OIDC", () => {
  const result = startEntryPoint({ ALTDMP_PUBLIC_URL: PUBLIC_URL });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set the ALTDMP_OIDC_\* variables to use ALTDMP_PUBLIC_URL/);
});
