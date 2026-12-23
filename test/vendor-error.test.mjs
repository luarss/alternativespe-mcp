import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AltDmpClient } from "../dist/client.js";
import { connect, listen, startMcpWithClient } from "./helpers.mjs";

const TOKEN_PATH = "/v3/token/issue/";
const VENDOR_KEY = "vendor-key-0123456789";
const VENDOR_BEARER = "vendor-bearer-9876543210";
const SAMPLE_UUID = "c16a0ffd-4dbb-4f7b-a9ca-a3a47f93be67";
const MAX_LOGGED_BODY_LENGTH = 1_000;
const ENTRY_POINT = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const vendorState = { tokenStatus: 200, dataStatus: 500, dataBody: "" };
const logEntries = [];
let vendor;
let mcpServer;

function startFailingVendor() {
  return listen(
    createServer((request, response) => {
      request.resume();
      if (request.url.startsWith(TOKEN_PATH)) {
        response.statusCode = vendorState.tokenStatus;
        response.end(
          vendorState.tokenStatus === 200
            ? JSON.stringify({ access_token: VENDOR_BEARER, expires_at: "2999-01-01T00:00:00Z" })
            : JSON.stringify({ detail: `api_key ${VENDOR_KEY} is not valid` }),
        );
        return;
      }
      response.statusCode = vendorState.dataStatus;
      response.end(vendorState.dataBody);
    }),
  );
}

async function startServer() {
  const altDmpClient = new AltDmpClient({
    apiKey: VENDOR_KEY,
    baseUrl: `http://127.0.0.1:${vendor.address().port}/v3`,
  });
  return startMcpWithClient(altDmpClient, logEntries);
}

async function callTool(server, name, args) {
  const client = await connect(server, {});
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  return result;
}

function vendorErrorLog() {
  return logEntries.find((entry) => entry.message === "tool_call").vendor_error;
}

before(async () => {
  vendor = await startFailingVendor();
  mcpServer = await startServer();
});

beforeEach(() => {
  logEntries.length = 0;
  vendorState.tokenStatus = 200;
  vendorState.dataStatus = 500;
});

after(() => {
  mcpServer.close();
  vendor.close();
});

test("returns only the status and a fixed message when a vendor call fails, and logs the detail", async () => {
  vendorState.dataBody = JSON.stringify({ debug: "trace at /srv/app.py", echoed: `Bearer ${VENDOR_BEARER}` });
  const result = await callTool(mcpServer, "search_people", { search: "secret search" });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "The data API request failed with HTTP 500.");
  const detail = vendorErrorLog();
  assert.equal(detail.method, "POST");
  assert.equal(detail.path, "/v3/partners/people/");
  assert.equal(detail.status, 500);
  assert.match(detail.body, /trace at \/srv\/app\.py/);
  const logged = JSON.stringify(logEntries);
  for (const secret of [VENDOR_BEARER, VENDOR_KEY, "secret search"]) assert.ok(!logged.includes(secret), secret);
});

test("hides UUIDs in the logged path and truncates a long vendor body", async () => {
  vendorState.dataStatus = 404;
  vendorState.dataBody = "x".repeat(20_000);
  const result = await callTool(mcpServer, "get_person", { uuid: SAMPLE_UUID });
  assert.equal(result.content[0].text, "The data API request failed with HTTP 404.");
  const detail = vendorErrorLog();
  assert.equal(detail.path, "/v3/partners/people/:uuid/");
  assert.ok(detail.body.length <= MAX_LOGGED_BODY_LENGTH + 20, `body length ${detail.body.length}`);
  assert.ok(!JSON.stringify(logEntries).includes(SAMPLE_UUID));
});

test("does not return or log the vendor key when the token exchange fails", async () => {
  vendorState.tokenStatus = 401;
  const freshServer = await startServer();
  const result = await callTool(freshServer, "search_people", {});
  freshServer.close();
  assert.equal(result.content[0].text, "The data API request failed with HTTP 401.");
  const detail = vendorErrorLog();
  assert.equal(detail.path, "/v3/token/issue/");
  assert.match(detail.body, /is not valid/);
  assert.ok(!JSON.stringify(logEntries).includes(VENDOR_KEY));
  assert.ok(!JSON.stringify(result).includes(VENDOR_KEY));
});

test("on stdio, returns the fixed message and writes the vendor detail to stderr", async () => {
  vendorState.dataBody = JSON.stringify({ debug: "trace at /srv/app.py" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY_POINT],
    env: {
      PATH: process.env.PATH,
      ALTDMP_API_KEY: VENDOR_KEY,
      ALTDMP_BASE_URL: `http://127.0.0.1:${vendor.address().port}/v3`,
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const client = new Client({ name: "stdio-vendor-test", version: "1.0.0" });
  await client.connect(transport);
  const result = await client.callTool({ name: "search_people", arguments: {} });
  await client.close();
  assert.equal(result.content[0].text, "The data API request failed with HTTP 500.");
  const logLine = JSON.parse(stderr.split("\n").find((line) => line.includes("vendor_error")));
  assert.equal(logLine.vendor_error.path, "/v3/partners/people/");
  assert.match(logLine.vendor_error.body, /trace at/);
  assert.ok(!stderr.includes(VENDOR_KEY));
  assert.ok(!stderr.includes(VENDOR_BEARER));
});
