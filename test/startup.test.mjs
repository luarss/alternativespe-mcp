import assert from "node:assert/strict";
import { test } from "node:test";
import { startHttpServer } from "../dist/http.js";
import { runEntryPointUntilReady } from "./helpers.mjs";

const OIDC_ENV = {
  ALTDMP_OIDC_ISSUER: "https://okta.example.com",
  ALTDMP_OIDC_CLIENT_ID: "test-client",
  ALTDMP_OIDC_CLIENT_SECRET: "test-secret",
};

for (const host of ["0.0.0.0", "::", "192.0.2.10"]) {
  test(`refuses to start on ${host} without the ALTDMP_OIDC_* variables`, async () => {
    const result = await runEntryPointUntilReady({ HOST: host });
    assert.equal(result.started, false);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, new RegExp(`Refusing to serve HTTP on ${host} without ALTDMP_OIDC_\\*`));
  });
}

for (const host of ["127.0.0.1", "localhost", "::1"]) {
  test(`starts on ${host} without the ALTDMP_OIDC_* variables and warns`, async () => {
    const result = await runEntryPointUntilReady({ HOST: host });
    assert.equal(result.started, true);
    assert.match(result.stderr, /Warning: ALTDMP_OIDC_\* is not set\. Callers are not authenticated/);
  });
}

test("starts on 0.0.0.0 with the ALTDMP_OIDC_* variables", async () => {
  const result = await runEntryPointUntilReady({ HOST: "0.0.0.0", ...OIDC_ENV });
  assert.equal(result.started, true);
  assert.doesNotMatch(result.stderr, /Callers are not authenticated/);
});

test("startHttpServer refuses a non-loopback host without an authenticator", async () => {
  const starting = startHttpServer({ host: "0.0.0.0", port: 0, buildServer: () => undefined });
  const outcome = await starting.then(
    (server) => {
      server.close();
      return "listening";
    },
    (err) => err.message,
  );
  assert.match(outcome, /Refusing to serve HTTP on 0\.0\.0\.0 without an authenticator/);
});

const REFUSED_COMBINATIONS = [
  {
    env: { ...OIDC_ENV, ALTDMP_TRUST_CLOUD_RUN_IAM: "1", ALTDMP_PUBLIC_URL: "https://mcp.example.com/mcp" },
    message: /ALTDMP_TRUST_CLOUD_RUN_IAM must not be set together with ALTDMP_PUBLIC_URL: a public service must never trust unverified Google tokens/,
  },
  {
    env: { ...OIDC_ENV, ALTDMP_TRUST_CLOUD_RUN_IAM: "1", ALTDMP_CONNECTOR_KEY: "k" },
    message: /ALTDMP_TRUST_CLOUD_RUN_IAM must not be set together with ALTDMP_CONNECTOR_KEY/,
  },
  {
    env: { ALTDMP_CONNECTOR_KEY: "k" },
    message: /Set the ALTDMP_OIDC_\* variables to use ALTDMP_CONNECTOR_KEY/,
  },
  {
    env: { ALTDMP_PUBLIC_URL: "https://mcp.example.com/mcp" },
    message: /Set the ALTDMP_OIDC_\* variables to use ALTDMP_PUBLIC_URL/,
  },
  {
    env: { ALTDMP_TRUST_CLOUD_RUN_IAM: "1" },
    message: /Set the ALTDMP_OIDC_\* variables to use ALTDMP_TRUST_CLOUD_RUN_IAM/,
  },
  {
    env: { ...OIDC_ENV, ALTDMP_TRUST_CLOUD_RUN_IAM: "yes" },
    message: /ALTDMP_TRUST_CLOUD_RUN_IAM must be 1 or unset/,
  },
];

for (const { env, message } of REFUSED_COMBINATIONS) {
  test(`exits at start-up for ${Object.keys(env).filter((name) => !name.startsWith("ALTDMP_OIDC")).join(" + ")}${"ALTDMP_OIDC_ISSUER" in env ? " with OIDC" : " without OIDC"}`, async () => {
    const result = await runEntryPointUntilReady({ HOST: "127.0.0.1", ...env });
    assert.equal(result.started, false);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, message);
  });
}

test("states the auth mode of the IAM-protected service at start-up", async () => {
  const result = await runEntryPointUntilReady({ HOST: "0.0.0.0", ...OIDC_ENV, ALTDMP_TRUST_CLOUD_RUN_IAM: "1" });
  assert.equal(result.started, true);
  assert.match(
    result.stderr,
    /Auth mode: okta_check=https:\/\/okta\.example\.com trust_cloud_run_iam=yes connector_key=no public_url=none/,
  );
});

test("states the auth mode of the public service at start-up and never prints the connector key", async () => {
  const connectorKey = "secret-connector-key-value";
  const result = await runEntryPointUntilReady({
    HOST: "0.0.0.0",
    ...OIDC_ENV,
    ALTDMP_CONNECTOR_KEY: connectorKey,
    ALTDMP_PUBLIC_URL: "https://mcp.example.com/mcp",
  });
  assert.equal(result.started, true);
  assert.match(
    result.stderr,
    /Auth mode: okta_check=https:\/\/okta\.example\.com trust_cloud_run_iam=no connector_key=yes public_url=https:\/\/mcp\.example\.com\/mcp/,
  );
  assert.ok(!result.stderr.includes(connectorKey));
});

test("states the auth mode of an unauthenticated loopback server at start-up", async () => {
  const result = await runEntryPointUntilReady({ HOST: "127.0.0.1" });
  assert.match(result.stderr, /Auth mode: okta_check=off trust_cloud_run_iam=no connector_key=no public_url=none/);
});

test("exits at start-up when ALTDMP_MAX_REQUESTS_PER_MINUTE_PER_USER is not a positive integer", async () => {
  const result = await runEntryPointUntilReady({ HOST: "127.0.0.1", ALTDMP_MAX_REQUESTS_PER_MINUTE_PER_USER: "0" });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /ALTDMP_MAX_REQUESTS_PER_MINUTE_PER_USER must be a positive integer, got "0"/);
});
