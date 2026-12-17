import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SCHEMA_PATH = process.argv[2] ?? "openapi/alternatives-partner-api.json";
const SERVER_PATH = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const SAMPLE_UUID = "00000000-0000-4000-8000-000000000000";
const TOKEN_PATH = "/v3/token/issue/";
const LOCAL_TOOLS = new Set(["submit_feedback"]);

function startStubApi(requests) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    requests.push({
      method: request.method.toLowerCase(),
      path: url.pathname,
      queryNames: [...url.searchParams.keys()],
      hasBody: Number(request.headers["content-length"] ?? 0) > 0,
    });
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        url.pathname === TOKEN_PATH
          ? { access_token: "stub", token_duration: 1440, expires_at: "2999-01-01T00:00:00Z" }
          : { count: 0, results: [] },
      ),
    );
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function connectToMcpServer(port) {
  const client = new Client({ name: "openapi-contract-check", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: { ALTDMP_API_KEY: "stub", ALTDMP_BASE_URL: `http://127.0.0.1:${port}/v3` },
    }),
  );
  return client;
}

function sampleValue(name, property) {
  if (property.type === "integer" || property.type === "number") {
    return 1;
  }
  if (property.type === "array") {
    return property.items?.type === "string"
      ? [SAMPLE_UUID]
      : [{ op: "eq", field: "uuid", value: SAMPLE_UUID }];
  }
  if (property.type === "object") {
    return { all: [{ op: "eq", field: "uuid", value: SAMPLE_UUID }] };
  }
  if (property.type === "string") {
    return name === "uuid" ? SAMPLE_UUID : "sample";
  }
  throw new Error(`No sample value for argument "${name}" of type ${property.type}`);
}

function requiredArgumentSets(inputSchema) {
  let argumentSets = [{}];
  for (const name of inputSchema.required ?? []) {
    const property = inputSchema.properties[name];
    const values = property.enum ?? [sampleValue(name, property)];
    argumentSets = argumentSets.flatMap((args) => values.map((value) => ({ ...args, [name]: value })));
  }
  return argumentSets;
}

function argumentSetsFor(inputSchema) {
  const properties = inputSchema.properties ?? {};
  const required = new Set(inputSchema.required ?? []);
  const optionalNames = Object.keys(properties).filter((name) => !required.has(name));
  const baseSets = requiredArgumentSets(inputSchema).map((args) =>
    properties.uuids ? { ...args, uuids: [SAMPLE_UUID] } : args,
  );
  return baseSets.flatMap((args) => [
    args,
    ...optionalNames.map((name) => ({ ...args, [name]: sampleValue(name, properties[name]) })),
  ]);
}

function compilePaths(schema) {
  return Object.entries(schema.paths)
    .map(([template, pathItem]) => ({
      template,
      pathItem,
      pattern: new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`),
    }))
    .sort((left, right) => left.template.split("{").length - right.template.split("{").length);
}

function resolveReference(schema, value) {
  if (!value?.$ref) {
    return value;
  }
  return value.$ref
    .slice(2)
    .split("/")
    .reduce((node, key) => node[key], schema);
}

function queryParameterNames(schema, pathItem, operation) {
  return new Set(
    [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])]
      .map((parameter) => resolveReference(schema, parameter))
      .filter((parameter) => parameter.in === "query")
      .map((parameter) => parameter.name),
  );
}

function findRequestProblems(schema, request, matchedPath) {
  if (!matchedPath) {
    return [`${request.method.toUpperCase()} ${request.path} is not in the schema`];
  }
  const label = `${request.method.toUpperCase()} ${matchedPath.template}`;
  const operation = matchedPath.pathItem[request.method];
  if (!operation) {
    return [`${label}: method is not in the schema`];
  }
  const allowedNames = queryParameterNames(schema, matchedPath.pathItem, operation);
  const problems = request.queryNames
    .filter((name) => !allowedNames.has(name))
    .map((name) => `${label}: query parameter "${name}" is not in the schema`);
  if (request.hasBody && !operation.requestBody) {
    problems.push(`${label}: request body is not in the schema`);
  }
  return problems;
}

async function recordToolRequests() {
  const requests = [];
  const stubApi = await startStubApi(requests);
  const client = await connectToMcpServer(stubApi.address().port);
  try {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      if (LOCAL_TOOLS.has(tool.name)) {
        continue;
      }
      const requestCountBefore = requests.length;
      for (const args of argumentSetsFor(tool.inputSchema)) {
        await client.callTool({ name: tool.name, arguments: args });
      }
      if (requests.length === requestCountBefore) {
        throw new Error(`Tool ${tool.name} sent no requests`);
      }
    }
    return { requests, toolCount: tools.length };
  } finally {
    await client.close();
    stubApi.closeAllConnections();
    stubApi.close();
  }
}

const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
const compiledPaths = compilePaths(schema);
const { requests, toolCount } = await recordToolRequests();

const problems = new Set();
const coveredTemplates = new Set();
for (const request of requests) {
  const matchedPath = compiledPaths.find(({ pattern }) => pattern.test(request.path));
  if (matchedPath) {
    coveredTemplates.add(matchedPath.template);
  }
  findRequestProblems(schema, request, matchedPath).forEach((problem) => problems.add(problem));
}
for (const { template } of compiledPaths) {
  if (!coveredTemplates.has(template)) {
    problems.add(`${template}: no tool calls this endpoint`);
  }
}

if (problems.size > 0) {
  console.error(`The MCP tools do not match the OpenAPI schema:\n- ${[...problems].join("\n- ")}`);
  process.exitCode = 1;
} else {
  console.log(`${toolCount} tools match the schema (${coveredTemplates.size} endpoints, ${requests.length} requests).`);
}
