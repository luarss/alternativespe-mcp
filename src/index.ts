#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOktaAuthenticator, oidcConfigFromEnv } from "./auth.js";
import { AltDmpClient } from "./client.js";
import { startHttpServer } from "./http.js";
import { buildServer } from "./server.js";

const DEFAULT_HTTP_PORT = 8080;
const DEFAULT_HTTP_HOST = "127.0.0.1";

function positiveIntegerFromEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}".`);
  }
  return value;
}

function transportFromEnv(): "stdio" | "http" {
  const transport = process.env.MCP_TRANSPORT ?? "stdio";
  if (transport !== "stdio" && transport !== "http") {
    throw new Error(`MCP_TRANSPORT must be "stdio" or "http", got "${transport}".`);
  }
  return transport;
}

async function main() {
  const transport = transportFromEnv();
  const apiKey = process.env.ALTDMP_API_KEY;
  if (!apiKey) {
    console.error(
      "Warning: ALTDMP_API_KEY is not set; tool calls will fail until it is provided.",
    );
  }
  const client = new AltDmpClient({
    apiKey,
    baseUrl: process.env.ALTDMP_BASE_URL,
    maxRowsPerCall: positiveIntegerFromEnv("ALTDMP_MAX_ROWS"),
    maxRequestsPerMinute: positiveIntegerFromEnv("ALTDMP_MAX_REQUESTS_PER_MINUTE"),
  });

  if (transport === "stdio") {
    await buildServer(client).connect(new StdioServerTransport());
    console.error("alternativespe-mcp server running on stdio");
    return;
  }

  const oidcConfig = oidcConfigFromEnv(process.env);
  const host = process.env.HOST ?? DEFAULT_HTTP_HOST;
  const port = positiveIntegerFromEnv("PORT") ?? DEFAULT_HTTP_PORT;
  await startHttpServer({
    host,
    port,
    buildServer: (onToolCall) => buildServer(client, { onToolCall }),
    authenticate: oidcConfig ? createOktaAuthenticator(oidcConfig) : undefined,
  });
  console.error(`alternativespe-mcp server running on http://${host}:${port}/mcp`);
  if (oidcConfig) console.error(`Checking non-Google bearer tokens with ${oidcConfig.issuer}`);
}

main().catch((err) => {
  console.error("Fatal error starting server:", err);
  process.exit(1);
});
