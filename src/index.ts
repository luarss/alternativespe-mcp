#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBearerAuthenticator } from "./auth.js";
import {
  authModeLine,
  type HttpAuthConfig,
  httpAuthConfigFromEnv,
  refuseUnauthenticatedPublicHost,
} from "./auth-config.js";
import { AltDmpClient } from "./client.js";
import { startHttpServer } from "./http.js";
import { PrincipalBudgets } from "./rate-budget.js";
import { buildServer, type ToolCallEvent } from "./server.js";

const DEFAULT_HTTP_PORT = 8080;
const DEFAULT_HTTP_HOST = "127.0.0.1";
const DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_USER = 30;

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

function logVendorFailure(event: ToolCallEvent): void {
  if (!event.vendorFailure) return;
  console.error(
    JSON.stringify({ severity: "WARNING", message: "vendor_error", tool: event.tool, vendor_error: event.vendorFailure }),
  );
}

function reportAuthConfig(config: HttpAuthConfig | undefined): void {
  if (!config) {
    console.error(
      "Warning: ALTDMP_OIDC_* is not set. Callers are not authenticated; " +
        "this is only allowed on a loopback HOST for local development.",
    );
  }
  console.error(authModeLine(config));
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
    await buildServer(client, { onToolCall: logVendorFailure }).connect(new StdioServerTransport());
    console.error("alternativespe-mcp server running on stdio");
    return;
  }

  const authConfig = httpAuthConfigFromEnv(process.env);
  const host = process.env.HOST ?? DEFAULT_HTTP_HOST;
  refuseUnauthenticatedPublicHost(host, authConfig);
  reportAuthConfig(authConfig);
  const port = positiveIntegerFromEnv("PORT") ?? DEFAULT_HTTP_PORT;
  await startHttpServer({
    host,
    port,
    buildServer: (serverOptions) => buildServer(client, serverOptions),
    userBudgets: new PrincipalBudgets(
      positiveIntegerFromEnv("ALTDMP_MAX_REQUESTS_PER_MINUTE_PER_USER") ??
        DEFAULT_MAX_REQUESTS_PER_MINUTE_PER_USER,
    ),
    authenticate: authConfig ? createBearerAuthenticator(authConfig) : undefined,
    protectedResource: authConfig?.protectedResource,
    connectorKey: authConfig?.connectorKey,
  });
  console.error(`alternativespe-mcp server running on http://${host}:${port}/mcp`);
}

main().catch((err) => {
  console.error("Fatal error starting server:", err);
  process.exit(1);
});
