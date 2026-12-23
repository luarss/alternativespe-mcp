import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { AltDmpClient, partnersPath } from "../dist/client.js";
import { connect, listen, startMcpWithClient } from "./helpers.mjs";

const TOKEN_PATH = "/v3/token/issue/";
const UNSAFE_SEGMENT_MESSAGE = "Refused a request path segment that is not a plain identifier.";
const VALID_UUID = "c16a0ffd-4dbb-4f7b-a9ca-a3a47f93be67";
const INJECTED_IDS = [
  "?limit=100000#",
  "../../../x",
  "../../token/issue/#",
  "a/b",
  "a\\b",
  "%2e%2e",
  "a b",
  "..",
];
const upstreamPaths = [];
let stubApi;
let altDmpClient;
let mcpServer;

function startRecordingApi() {
  return listen(
    createServer((request, response) => {
      if (!request.url.startsWith(TOKEN_PATH)) upstreamPaths.push(request.url);
      request.resume();
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          request.url.startsWith(TOKEN_PATH)
            ? { access_token: "stub", token_duration: 1440, expires_at: "2999-01-01T00:00:00Z" }
            : { count: 0, results: [] },
        ),
      );
    }),
  );
}

async function callRefused(client, name, args) {
  try {
    const result = await client.callTool({ name, arguments: args });
    return result.isError === true;
  } catch {
    return true;
  }
}

before(async () => {
  stubApi = await startRecordingApi();
  altDmpClient = new AltDmpClient({ apiKey: "stub", baseUrl: `http://127.0.0.1:${stubApi.address().port}/v3` });
  mcpServer = await startMcpWithClient(altDmpClient, []);
});

beforeEach(() => {
  upstreamPaths.length = 0;
});

after(() => {
  mcpServer.close();
  stubApi.close();
});

for (const injected of INJECTED_IDS) {
  test(`refuses the uuid ${JSON.stringify(injected)} in detail, related and batch tools without an API call`, async () => {
    const client = await connect(mcpServer, {});
    assert.equal(await callRefused(client, "get_capital_receiver", { uuid: injected }), true);
    assert.equal(
      await callRefused(client, "get_entity_related", {
        entity: "person",
        uuid: injected,
        resource: "news",
        limit: 5,
      }),
      true,
    );
    assert.equal(
      await callRefused(client, "batch_related", { endpoint: "people_roles", uuids: [VALID_UUID, injected] }),
      true,
    );
    assert.deepEqual(upstreamPaths, []);
    await client.close();
  });

  test(`the client refuses the path segment ${JSON.stringify(injected)} before any request`, async () => {
    assert.throws(() => partnersPath("capital-receivers", injected), { message: UNSAFE_SEGMENT_MESSAGE });
    if (!injected.includes("/")) {
      await assert.rejects(altDmpClient.get(`capital-receivers/${injected}/`), { message: UNSAFE_SEGMENT_MESSAGE });
    }
    assert.deepEqual(upstreamPaths, []);
  });
}

test("accepts a UUID and sends it as one path segment", async () => {
  const client = await connect(mcpServer, {});
  const result = await client.callTool({ name: "get_capital_receiver", arguments: { uuid: VALID_UUID } });
  assert.equal(result.isError, undefined);
  await client.callTool({
    name: "get_entity_related",
    arguments: { entity: "capital_receiver", uuid: VALID_UUID, resource: "deals" },
  });
  assert.deepEqual(upstreamPaths, [
    `/v3/partners/capital-receivers/${VALID_UUID}/`,
    `/v3/partners/capital-receivers/${VALID_UUID}/deals/`,
  ]);
  await client.close();
});

test("keeps ordering and search inside their query values", async () => {
  const client = await connect(mcpServer, {});
  await client.callTool({
    name: "search_people",
    arguments: { ordering: "name&limit=100000", search: "x#y?limit=5", limit: 3 },
  });
  const sent = new URL(upstreamPaths[0], "http://localhost");
  assert.equal(sent.pathname, "/v3/partners/people/");
  assert.deepEqual(sent.searchParams.getAll("limit"), ["3"]);
  assert.equal(sent.searchParams.get("ordering"), "name&limit=100000");
  assert.equal(sent.searchParams.get("search"), "x#y?limit=5");
  await client.close();
});

const ENDPOINTS_THAT_NEED_UUIDS = [
  "capital_receiver_financials",
  "capital_receiver_news",
  "capital_receiver_deal_share_types",
  "capital_allocator_aum",
  "fund_performance",
  "people_roles",
];
const MARKET_WIDE_CONDITIONS = [{ op: "gte", field: "date", value: "2025-01-01" }];

for (const endpoint of ENDPOINTS_THAT_NEED_UUIDS) {
  test(`refuses batch_related ${endpoint} without uuids and makes no API call`, async () => {
    const client = await connect(mcpServer, {});
    for (const uuids of [undefined, []]) {
      const result = await client.callTool({
        name: "batch_related",
        arguments: { endpoint, uuids, conditions: MARKET_WIDE_CONDITIONS },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /uuids/);
    }
    assert.deepEqual(upstreamPaths, []);
    await client.close();
  });
}

test("allows a market-wide batch_related capital_receiver_deals query and says so in the schema", async () => {
  const client = await connect(mcpServer, {});
  const result = await client.callTool({
    name: "batch_related",
    arguments: { endpoint: "capital_receiver_deals", conditions: MARKET_WIDE_CONDITIONS },
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(upstreamPaths, ["/v3/partners/capital-receivers/deals/"]);
  const { tools } = await client.listTools();
  const batchTool = tools.find((tool) => tool.name === "batch_related");
  assert.match(batchTool.inputSchema.properties.uuids.description, /Required.*except capital_receiver_deals/);
  await client.close();
});
