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
