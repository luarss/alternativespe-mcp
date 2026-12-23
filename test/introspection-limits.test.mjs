import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { createBearerAuthenticator } from "../dist/auth.js";
import {
  ACTIVE_TOKEN,
  CLIENT_ID,
  CLIENT_SECRET,
  INACTIVE_TOKEN,
  listen,
  oidcConfig,
  postListTools,
  rejectionMessages,
  startFakeOkta,
  startMcp,
} from "./helpers.mjs";

const INTROSPECTIONS_PER_MINUTE = 60;
const CONCURRENT_INTROSPECTIONS = 8;
const SLOW_OKTA_DELAY_MS = 300;
const introspectionRequests = [];
let fakeOkta;

before(async () => {
  fakeOkta = await startFakeOkta(introspectionRequests);
});

after(() => {
  fakeOkta.close();
});

async function freshServer(oidc = oidcConfig(fakeOkta)) {
  const logEntries = [];
  const server = await startMcp({
    authenticate: createBearerAuthenticator({ oidc, trustCloudRunIam: false }),
    logEntries,
  });
  return { server, logEntries };
}

function startSlowOkta(state, status = 200) {
  return listen(
    createServer((request, response) => {
      request.resume();
      state.inFlight += 1;
      state.calls += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      setTimeout(() => {
        state.inFlight -= 1;
        response.statusCode = status;
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ active: false }));
      }, SLOW_OKTA_DELAY_MS);
    }),
  );
}

function slowOktaConfig(slowOkta) {
  return { issuer: `http://127.0.0.1:${slowOkta.address().port}`, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
}

test("refuses a malformed token without calling Okta", async () => {
  const { server, logEntries } = await freshServer();
  introspectionRequests.length = 0;
  for (const token of ["a".repeat(4097), "abc!def", "abc+def", "abc/def", "abc~def", "abc=", "abcé"]) {
    const response = await postListTools(server, { Authorization: `Bearer ${token}` });
    assert.equal(response.status, 401);
  }
  assert.deepEqual(rejectionMessages(logEntries), Array(7).fill("bearer token rejected: malformed_token"));
  assert.equal(introspectionRequests.length, 0);
  const longest = await postListTools(server, { Authorization: `Bearer ${"a".repeat(4096)}` });
  assert.equal(longest.status, 401);
  assert.equal(introspectionRequests.length, 1);
  server.close();
});

test("remembers a refused token and does not call Okta for it again", async () => {
  const { server, logEntries } = await freshServer();
  introspectionRequests.length = 0;
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await postListTools(server, { Authorization: `Bearer ${INACTIVE_TOKEN}` });
    assert.equal(response.status, 401);
  }
  assert.equal(introspectionRequests.length, 1);
  assert.deepEqual(rejectionMessages(logEntries), Array(10).fill("bearer token rejected: inactive"));
  server.close();
});

test(`calls Okta at most ${INTROSPECTIONS_PER_MINUTE} times a minute and answers the rest 503 until the window frees a slot`, async () => {
  const { server, logEntries } = await freshServer();
  introspectionRequests.length = 0;
  const statuses = [];
  let lastResponse;
  for (let attempt = 0; attempt < INTROSPECTIONS_PER_MINUTE + 10; attempt++) {
    lastResponse = await postListTools(server, { Authorization: `Bearer junk${attempt}` });
    statuses.push(lastResponse.status);
  }
  assert.deepEqual(statuses.slice(0, INTROSPECTIONS_PER_MINUTE), Array(INTROSPECTIONS_PER_MINUTE).fill(401));
  assert.deepEqual(statuses.slice(INTROSPECTIONS_PER_MINUTE), Array(10).fill(503));
  const retryAfterSeconds = Number(lastResponse.headers.get("retry-after"));
  assert.ok(retryAfterSeconds >= 55 && retryAfterSeconds <= 60, `Retry-After ${retryAfterSeconds}`);
  assert.equal(lastResponse.headers.get("www-authenticate"), null);
  assert.equal(introspectionRequests.length, INTROSPECTIONS_PER_MINUTE);
  const reasons = rejectionMessages(logEntries);
  assert.deepEqual(reasons.slice(-10), Array(10).fill("bearer token rejected: introspection_busy"));
  server.close();
});

test(`runs at most ${CONCURRENT_INTROSPECTIONS} introspections at once`, async () => {
  const slowOktaState = { inFlight: 0, maxInFlight: 0, calls: 0 };
  const slowOkta = await startSlowOkta(slowOktaState);
  const { server, logEntries } = await freshServer({
    issuer: `http://127.0.0.1:${slowOkta.address().port}`,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, index) => postListTools(server, { Authorization: `Bearer parallel${index}` })),
  );
  const busyResponses = responses.filter((response) => response.status === 503);
  assert.equal(responses.filter((response) => response.status === 401).length, CONCURRENT_INTROSPECTIONS);
  assert.equal(busyResponses.length, 20 - CONCURRENT_INTROSPECTIONS);
  assert.ok(busyResponses.every((response) => response.headers.get("retry-after") === "1"));
  assert.ok(busyResponses.every((response) => response.headers.get("www-authenticate") === null));
  assert.ok(slowOktaState.maxInFlight <= CONCURRENT_INTROSPECTIONS, `max in flight ${slowOktaState.maxInFlight}`);
  assert.equal(slowOktaState.calls, CONCURRENT_INTROSPECTIONS);
  assert.equal(
    rejectionMessages(logEntries).filter((message) => message.endsWith("introspection_busy")).length,
    20 - CONCURRENT_INTROSPECTIONS,
  );
  server.close();
  slowOkta.close();
});

test("shares one introspection between parallel requests with the same fresh token", async () => {
  const { server } = await freshServer();
  introspectionRequests.length = 0;
  const responses = await Promise.all(
    Array.from({ length: 35 }, () => postListTools(server, { Authorization: `Bearer ${ACTIVE_TOKEN}` })),
  );
  assert.deepEqual(
    responses.map((response) => response.status),
    Array(35).fill(200),
  );
  assert.equal(introspectionRequests.length, 1);
  server.close();
});

test("forgets a shared introspection once it fails, so the next request asks Okta again", async () => {
  const failingOktaState = { inFlight: 0, maxInFlight: 0, calls: 0 };
  const failingOkta = await startSlowOkta(failingOktaState, 500);
  const { server } = await freshServer(slowOktaConfig(failingOkta));
  const parallel = await Promise.all(
    Array.from({ length: 10 }, () => postListTools(server, { Authorization: "Bearer shared-failing" })),
  );
  assert.deepEqual(
    parallel.map((response) => response.status),
    Array(10).fill(503),
  );
  assert.equal(failingOktaState.calls, 1);
  const retry = await postListTools(server, { Authorization: "Bearer shared-failing" });
  assert.equal(retry.status, 503);
  assert.equal(failingOktaState.calls, 2);
  server.close();
  failingOkta.close();
});
