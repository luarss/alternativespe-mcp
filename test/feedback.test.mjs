import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AltDmpClient } from "../dist/client.js";
import { buildServer } from "../dist/server.js";
import { connect, startMcp } from "./helpers.mjs";

test("does not offer submit_feedback over HTTP", async () => {
  const mcpServer = await startMcp({ logEntries: [] });
  const client = await connect(mcpServer, {});
  const { tools } = await client.listTools();
  assert.ok(tools.length > 0);
  assert.ok(!tools.some((tool) => tool.name === "submit_feedback"));
  assert.doesNotMatch(client.getInstructions() ?? "", /submit_feedback/);
  const call = await client
    .callTool({ name: "submit_feedback", arguments: { category: "bug", summary: "s", details: "d" } })
    .then((result) => result.isError === true, () => true);
  assert.equal(call, true);
  await client.close();
  mcpServer.close();
});

test("still offers submit_feedback on stdio", async () => {
  const server = buildServer(new AltDmpClient({ apiKey: "stub" }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "submit_feedback"));
  assert.match(client.getInstructions(), /submit_feedback/);
  await client.close();
});
