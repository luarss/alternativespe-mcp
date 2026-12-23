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
