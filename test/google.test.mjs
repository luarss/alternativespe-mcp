import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createBearerAuthenticator } from "../dist/auth.js";
import { httpAuthConfigFromEnv } from "../dist/auth-config.js";
import { serviceTokenConfigFromEnv } from "../dist/google.js";
import {
  bearer,
  certsUrl,
  closedPort,
  generateSigningKey,
  oidcConfig,
  postListTools,
  rejectionMessages,
  SERVICE_CALLER,
  serviceClaims,
  serviceTokenConfig,
  signedToken,
  SIGNING_KEY_ID,
  startEntryPoint,
  startFakeGoogleCerts,
  startFakeOkta,
  startMcp,
  unsignedToken,
} from "./helpers.mjs";

const OIDC_ENV = {
  ALTDMP_OIDC_ISSUER: "https://okta.example.com",
  ALTDMP_OIDC_CLIENT_ID: "test-client",
  ALTDMP_OIDC_CLIENT_SECRET: "test-secret",
};
const introspectionRequests = [];
const logEntries = [];
const signingKey = generateSigningKey();
const impostorKey = generateSigningKey(SIGNING_KEY_ID);
const rotatedKey = generateSigningKey("rotated-key");
const certs = { keys: [signingKey], requests: 0, status: 200 };
let fakeOkta;
let fakeGoogleCerts;
let mcpServer;

function hmacToken(claims) {
  const secret = signingKey.publicKey.export({ format: "pem", type: "spki" });
  const segment = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${segment({ alg: "HS256", kid: SIGNING_KEY_ID })}.${segment(claims)}`;
  return `${signingInput}.${createHmac("sha256", secret).update(signingInput).digest("base64url")}`;
}

function authenticatorWith(certsServer, now) {
  return createBearerAuthenticator(
    { oidc: oidcConfig(fakeOkta), serviceTokens: serviceTokenConfig() },
    { certsUrl: certsUrl(certsServer), now },
  );
}

async function withCerts(certsState, run) {
  const certsServer = await startFakeGoogleCerts(certsState);
  try {
    await run(certsServer);
  } finally {
    certsServer.close();
  }
}

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
  fakeGoogleCerts = await startFakeGoogleCerts(certs);
  mcpServer = await startMcp({ authenticate: authenticatorWith(fakeGoogleCerts), logEntries });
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

const nowSeconds = Math.floor(Date.now() / 1000);
const rejectedTokens = [
  ["a wrong audience", () => signedToken(serviceClaims({ aud: "https://other.example.com" }), signingKey), "google_audience"],
  ["an audience list", () => signedToken(serviceClaims({ aud: ["https://mcp.example.com"] }), signingKey), "google_audience"],
  ["an expired token", () => signedToken(serviceClaims({ iat: nowSeconds - 3700, exp: nowSeconds - 100 }), signingKey), "google_expired"],
  ["a token with no exp", () => signedToken(serviceClaims({ exp: undefined }), signingKey), "google_expired"],
  ["a token issued in the future", () => signedToken(serviceClaims({ iat: nowSeconds + 600 }), signingKey), "google_not_yet_valid"],
  ["a token not valid yet", () => signedToken(serviceClaims({ nbf: nowSeconds + 600 }), signingKey), "google_not_yet_valid"],
  ["a bad signature", () => signedToken(serviceClaims(), impostorKey), "google_signature"],
  ["a tampered payload", () => tamperedToken(), "google_signature"],
  ["an unknown kid", () => signedToken(serviceClaims(), rotatedKey), "google_unknown_key"],
  ["alg none", () => unsignedToken(serviceClaims()), "google_algorithm"],
  ["alg HS256", () => hmacToken(serviceClaims()), "google_algorithm"],
  ["an email not in the callers", () => signedToken(serviceClaims({ email: "other@example.iam.gserviceaccount.com" }), signingKey), "google_caller"],
  ["email_verified false", () => signedToken(serviceClaims({ email_verified: false }), signingKey), "google_email_unverified"],
  ["email_verified as a string", () => signedToken(serviceClaims({ email_verified: "true" }), signingKey), "google_email_unverified"],
  ["a token that is not a JWT", () => `x.${Buffer.from(JSON.stringify({ iss: "accounts.google.com" })).toString("base64url")}`, "google_malformed"],
];

function tamperedToken() {
  const [header, , signature] = signedToken(serviceClaims(), signingKey).split(".");
  const forgedClaims = Buffer.from(JSON.stringify(serviceClaims({ email: "other@example.iam.gserviceaccount.com" }))).toString("base64url");
  return `${header}.${forgedClaims}.${signature}`;
}

for (const [description, buildToken, reason] of rejectedTokens) {
  test(`answers 401 ${reason} for ${description} and never calls Okta`, async () => {
    const response = await postListTools(mcpServer, { Authorization: `Bearer ${buildToken()}` });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
    assert.deepEqual(rejectionMessages(logEntries), [`bearer token rejected: ${reason}`]);
    assert.equal(introspectionRequests.length, 0);
  });
}

test("rejects the forged unsigned token that the old version trusted", async () => {
  const forged = unsignedToken({ iss: "https://accounts.google.com", email: SERVICE_CALLER });
  const response = await postListTools(mcpServer, { Authorization: `Bearer ${forged}` });
  assert.equal(response.status, 401);
  assert.deepEqual(rejectionMessages(logEntries), ["bearer token rejected: google_algorithm"]);
  assert.equal(introspectionRequests.length, 0);
});

test("compares the caller email without regard to case", async () => {
  const token = signedToken(serviceClaims({ email: SERVICE_CALLER.toUpperCase() }), signingKey);
  const response = await postListTools(mcpServer, { Authorization: `Bearer ${token}` });
  assert.equal(response.status, 200);
});

test("allows 60 seconds of clock skew on exp", async () => {
  const token = signedToken(serviceClaims({ exp: Math.floor(Date.now() / 1000) - 30 }), signingKey);
  const response = await postListTools(mcpServer, { Authorization: `Bearer ${token}` });
  assert.equal(response.status, 200);
});

test("answers 401 google_keys_unreachable when Google's keys cannot be fetched", async () => {
  const unreachableLog = [];
  const authenticate = createBearerAuthenticator(
    { oidc: oidcConfig(fakeOkta), serviceTokens: serviceTokenConfig() },
    { certsUrl: `http://127.0.0.1:${await closedPort()}/oauth2/v3/certs` },
  );
  const isolatedServer = await startMcp({ authenticate, logEntries: unreachableLog });
  const token = signedToken(serviceClaims(), signingKey);
  const response = await postListTools(isolatedServer, { Authorization: `Bearer ${token}` });
  assert.equal(response.status, 401);
  assert.deepEqual(rejectionMessages(unreachableLog), ["bearer token rejected: google_keys_unreachable"]);
  assert.equal(introspectionRequests.length, 0);
  isolatedServer.close();
});

test("answers google_keys_unreachable when the keys endpoint fails", async () => {
  await withCerts({ keys: [signingKey], requests: 0, status: 503 }, async (certsServer) => {
    const identity = await authenticatorWith(certsServer)(bearer(signedToken(serviceClaims(), signingKey)));
    assert.deepEqual(identity, { kind: "rejected", status: 401, reason: "google_keys_unreachable" });
  });
});

test("refuses every Google token with google_not_configured when the service variables are unset", async () => {
  const authenticate = createBearerAuthenticator({ oidc: oidcConfig(fakeOkta) });
  const identity = await authenticate(bearer(signedToken(serviceClaims(), signingKey)));
  assert.deepEqual(identity, { kind: "rejected", status: 401, reason: "google_not_configured" });
  assert.equal(introspectionRequests.length, 0);
});

test("fetches Google's keys once for repeated requests", async () => {
  const counted = { keys: [signingKey], requests: 0, status: 200 };
  await withCerts(counted, async (certsServer) => {
    const authenticate = authenticatorWith(certsServer);
    const token = bearer(signedToken(serviceClaims(), signingKey));
    assert.equal((await authenticate(token)).kind, "service");
    assert.equal((await authenticate(token)).kind, "service");
    assert.equal(counted.requests, 1);
  });
});

test("refetches the keys for an unknown kid at most once a minute", async () => {
  const startMs = Date.now();
  let clockMs = startMs;
  const rotating = { keys: [signingKey], requests: 0, status: 200 };
  await withCerts(rotating, async (certsServer) => {
    const authenticate = authenticatorWith(certsServer, () => clockMs);
    const rotatedToken = bearer(signedToken(serviceClaims({}, startMs), rotatedKey));
    assert.equal((await authenticate(rotatedToken)).reason, "google_unknown_key");
    rotating.keys = [signingKey, rotatedKey];
    clockMs = startMs + 30_000;
    assert.equal((await authenticate(rotatedToken)).reason, "google_unknown_key");
    assert.equal(rotating.requests, 1);
    clockMs = startMs + 61_000;
    assert.equal((await authenticate(rotatedToken)).kind, "service");
    assert.equal(rotating.requests, 2);
  });
});

test("keeps the keys for the Cache-Control max-age", async () => {
  const startMs = Date.now();
  let clockMs = startMs;
  const shortLived = { keys: [signingKey], requests: 0, status: 200, cacheControl: "public, max-age=120" };
  await withCerts(shortLived, async (certsServer) => {
    const authenticate = authenticatorWith(certsServer, () => clockMs);
    const token = bearer(signedToken(serviceClaims({}, startMs), signingKey));
    await authenticate(token);
    clockMs = startMs + 100_000;
    await authenticate(token);
    assert.equal(shortLived.requests, 1);
    clockMs = startMs + 121_000;
    assert.equal((await authenticate(token)).kind, "service");
    assert.equal(shortLived.requests, 2);
  });
});

test("reads the service settings as a pair and lowercases the callers", () => {
  assert.equal(serviceTokenConfigFromEnv({}), undefined);
  const config = serviceTokenConfigFromEnv({
    ALTDMP_SERVICE_AUDIENCE: "https://mcp.example.com",
    ALTDMP_SERVICE_CALLERS: " Caller@Example.iam.gserviceaccount.com, ,second@example.iam.gserviceaccount.com",
  });
  assert.deepEqual(config, {
    audience: "https://mcp.example.com",
    callers: new Set([SERVICE_CALLER, "second@example.iam.gserviceaccount.com"]),
  });
  assert.throws(
    () => serviceTokenConfigFromEnv({ ALTDMP_SERVICE_CALLERS: SERVICE_CALLER }),
    /ALTDMP_SERVICE_AUDIENCE must also be set/,
  );
  assert.throws(
    () => serviceTokenConfigFromEnv({ ALTDMP_SERVICE_AUDIENCE: "https://mcp.example.com", ALTDMP_SERVICE_CALLERS: " , " }),
    /must list at least one service account email/,
  );
});

test("keeps Google service tokens off when OIDC is set without the service pair", () => {
  assert.equal(httpAuthConfigFromEnv(OIDC_ENV).serviceTokens, undefined);
  assert.equal(httpAuthConfigFromEnv({}), undefined);
});

test("exits at start-up when only one service variable is set", () => {
  const result = startEntryPoint({ ...OIDC_ENV, ALTDMP_SERVICE_AUDIENCE: "https://mcp.example.com" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ALTDMP_SERVICE_CALLERS must also be set/);
});

test("exits at start-up when the service variables are set without OIDC", () => {
  const result = startEntryPoint({
    ALTDMP_SERVICE_AUDIENCE: "https://mcp.example.com",
    ALTDMP_SERVICE_CALLERS: SERVICE_CALLER,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set the ALTDMP_OIDC_\* variables to use ALTDMP_SERVICE_AUDIENCE, ALTDMP_SERVICE_CALLERS/);
});
