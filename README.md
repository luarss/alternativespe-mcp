# alternativespe-mcp

[![npm](https://img.shields.io/npm/v/alternativespe-mcp)](https://www.npmjs.com/package/alternativespe-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.luarss%2Falternativespe--mcp-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=alternativespe)
[![License: WTFPL](https://img.shields.io/badge/license-WTFPL-brightgreen)](LICENSE)
[![alternativespe-mcp MCP server](https://glama.ai/mcp/servers/luarss/alternativespe-mcp/badges/score.svg)](https://glama.ai/mcp/servers/luarss/alternativespe-mcp)

An [MCP](https://modelcontextprotocol.io) server for the **Alternatives Partner API v3** ([altdmp.io](https://docs.altdmp.io/)) — read-only programmatic access to private-market data across Southeast Asia (funded companies, investors, funds, people, service providers, deals, financials, cap tables).

> Community project, not affiliated with or endorsed by Alternatives.pe. You need your own Partner API subscription and key; data access follows your plan (Allocate / Atlas).

## Set up

Paste this into your AI agent (Claude Code, Cursor, VS Code, Claude Desktop, ...):

```text
Set up the alternativespe MCP server for me by following https://raw.githubusercontent.com/luarss/alternativespe-mcp/main/llms-install.md
```

It installs nothing globally: the server runs through `npx`. You'll need an Alternatives.pe Partner API key; the agent will ask you to enter it yourself rather than paste it into the chat.

Prefer to do it by hand? In Claude Code:

```bash
claude mcp add alternativespe --scope user -e ALTDMP_API_KEY=your_api_key_here -- npx -y alternativespe-mcp
```

Other clients: see [llms-install.md](llms-install.md). You can also try the tools online on the [Glama listing](https://glama.ai/mcp/servers/luarss/alternativespe-mcp).

## Example prompts

- "Find Singapore fintech companies that raised over US$50M and list their latest rounds."
- "Which deals were announced in Southeast Asia since 1 November? Group them by deal type."
- "Show Sequoia Capital's portfolio investments and the funds it manages."
- "Who are the directors of <company>, and what other roles do they hold?"

## What it covers

Search and detail tools for companies, investors, funds, people and service providers; related data per record (deals, financials, cap tables, investments, AUM, roles, news) via `get_entity_related`; up to 1000 records per call via `batch_related`; and `get_reference_data` for valid filter values. List tools accept the API's full filter tree (`all` / `any` / `not` with `eq`, `in`, `gt(e)`, `lt(e)`, `range`, `contains`, `isnull`).

Access follows your plan: endpoints outside it (e.g. funds, Atlas-only) return `403`. Token exchange, refresh and `429` retries are handled for you.

## Run over HTTP

The server uses stdio by default. Set `MCP_TRANSPORT=http` to serve [streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http) for server-side clients:

```bash
MCP_TRANSPORT=http PORT=8080 ALTDMP_API_KEY=your_api_key_here npx -y alternativespe-mcp
curl -s localhost:8080/health
```

The MCP endpoint is `POST /mcp`. It is stateless: the server issues no `Mcp-Session-Id` and answers each request with JSON.

| Variable | Default | Meaning |
|----------|---------|---------|
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http` |
| `HOST` | `127.0.0.1` | Interface to bind. Set `0.0.0.0` in a container. |
| `PORT` | `8080` | Port to bind |
| `ALTDMP_MAX_ROWS` | not set | Largest `limit` sent to the API in one call. A larger `limit` is lowered to it, and a call without `limit` gets the API default of 20 or this value, whichever is smaller. |
| `ALTDMP_MAX_REQUESTS_PER_MINUTE` | not set | Largest number of API requests per rolling minute for the whole process. Calls above it fail with a retry time. |

The two limits also apply on stdio. Use them when several callers share one API key: the API allows 320 requests per minute for each key.

**The HTTP server does not authenticate callers.** Anyone who can reach it can spend your API quota. Keep it on the loopback interface, or put it behind a layer that authenticates each request, such as Cloud Run with `--no-allow-unauthenticated`. On the loopback interface the server rejects requests whose `Host` header is not local.

Each tool call writes one JSON line to stderr: the tool name, the result, the duration, `sub` (the `email` claim of the bearer token, or its `sub` claim if it has no `email`) and `obo` (the `X-On-Behalf-Of` header). The line never contains the tool arguments or the returned data. The server does not verify the token, so `sub` is correct only when the layer in front has verified it. `obo` is supplied by the caller and gives no access.

## Feedback

Agents can report problems with the tools through `submit_feedback`. If the [GitHub CLI](https://cli.github.com/) is installed and logged in, it files a **public** issue on this repo under your `gh` login; otherwise it returns a pre-filled issue link for you to open. Set `ALTDMP_FEEDBACK_GH=0` to always get the link instead.

## Development

```bash
npm install
npm run build
```

Inside this repo, `.mcp.json` runs the local build and loads `ALTDMP_API_KEY` from a gitignored `.env`. To check the tools against the live API's OpenAPI schema:

```bash
npm run openapi:fetch
npm run openapi:check
```

`openapi:fetch` needs an API key and saves the schema to the gitignored `openapi/`. The schema is only available to API subscribers, so don't commit it. `openapi:check` calls every tool against a local stub and fails if a request uses a path, method or query parameter the schema doesn't define, or if a schema endpoint has no tool. The `API contract` workflow runs it daily, on pushes to `main` and on pull requests, when the `ALTDMP_API_KEY` repository secret is available.

Outside pull requests, the same workflow compares the live schema with the per-endpoint hashes in `openapi-snapshot/` and opens an issue when they differ. If the schema can't be downloaded, it compares the public docs with `docs-snapshot/` instead. After reviewing a change, refresh both and commit them:

```bash
npm run openapi:fetch
npm run openapi:snapshot
npm run docs:snapshot
```

Releases: see [RELEASING.md](RELEASING.md).

## License

[WTFPL](LICENSE)
