import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startHttpServer } from "../dist/http.js";
import { sendRawRequestLine, startMcp } from "./helpers.mjs";

const UNPARSABLE_TARGETS = ["//[", "//a:99999/", "//@/", "//a%/", "http://a:99999/mcp", "//1.2.3.256/mcp"];
const logEntries = [];
let mcpServer;

before(async () => {
  mcpServer = await startMcp({ logEntries });
});

after(() => {
  mcpServer.closeAllConnections();
  mcpServer.close();
});

for (const target of UNPARSABLE_TARGETS) {
  test(`answers 400 to the request target ${target} and keeps serving`, async () => {
    const statusLine = await sendRawRequestLine(mcpServer.address().port, target);
    assert.equal(statusLine, "HTTP/1.1 400 Bad Request");
    const health = await fetch(`http://127.0.0.1:${mcpServer.address().port}/health`);
    assert.equal(health.status, 200);
  });
}

test("answers 500 and logs when building the MCP server throws", async () => {
  const failureLog = [];
  const failingServer = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    buildServer: () => {
      throw new Error("build failed");
    },
    log: (entry) => failureLog.push(entry),
  });
  const response = await fetch(`http://127.0.0.1:${failingServer.address().port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(
    failureLog.map((entry) => [entry.severity, entry.message]),
    [["ERROR", "request failed"]],
  );
  const health = await fetch(`http://127.0.0.1:${failingServer.address().port}/health`);
  assert.equal(health.status, 200);
  failingServer.close();
});
