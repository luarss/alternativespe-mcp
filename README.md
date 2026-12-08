# alternativespe-mcp

[![npm](https://img.shields.io/npm/v/alternativespe-mcp)](https://www.npmjs.com/package/alternativespe-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.luarss%2Falternativespe--mcp-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=alternativespe)
[![License: WTFPL](https://img.shields.io/badge/license-WTFPL-brightgreen)](LICENSE)
[![alternativespe-mcp MCP server](https://glama.ai/mcp/servers/luarss/alternativespe-mcp/badges/score.svg)](https://glama.ai/mcp/servers/luarss/alternativespe-mcp)

An [MCP](https://modelcontextprotocol.io) server for the **Alternatives Partner API v3** ([altdmp.io](https://docs.altdmp.io/)) — read-only programmatic access to private-market data across Southeast Asia (funded companies, investors, funds, people, service providers, deals).

> Community project, not affiliated with or endorsed by Alternatives.pe. You need your own Partner API subscription and key; data access follows your plan (Allocate / Atlas).

## Quick start

Get an API key from your Alternatives.pe account (or `support@alternatives.pe`), then:

**Claude Code**

```bash
claude mcp add alternativespe -e ALTDMP_API_KEY=your_api_key_here -- npx -y alternativespe-mcp
```

**Claude Desktop / other MCP clients** (`claude_desktop_config.json` or equivalent):

```json
{
  "mcpServers": {
    "alternativespe": {
      "command": "npx",
      "args": ["-y", "alternativespe-mcp"],
      "env": { "ALTDMP_API_KEY": "your_api_key_here" }
    }
  }
}
```

You can also browse the tools, check the quality score and try the server in the [MCP Inspector](https://glama.ai/mcp/inspector) on its [Glama listing](https://glama.ai/mcp/servers/luarss/alternativespe-mcp) before installing.

## Example prompts

- "Find Singapore fintech companies that raised over US$50M and list their latest rounds."
- "Which deals were announced in Southeast Asia since 1 November? Group them by deal type."
- "Show Sequoia Capital's portfolio investments and the funds it manages."
- "Who are the directors of <company>, and what other roles do they hold?"

## Features

- Handles the API-key → bearer-token exchange automatically, with token caching/refresh.
- Exposes each list endpoint with the full POST **filter tree** (`all`/`any`/`not` + operators), plus `search`, `ordering`, `limit`, `offset`.
- Detail-by-UUID tools for every core entity, plus sub-resources (deals, financials, cap tables, news, AUM, roles, ...) and batch endpoints for up to 1000 records per call.
- Retries rate-limited (`429`) requests with backoff.

## Tools

| Tool | Endpoint | Description |
|------|----------|-------------|
| `search_capital_receivers` | `POST /capital-receivers/` | Funded companies / startups |
| `get_capital_receiver` | `GET /capital-receivers/{uuid}/` | Company profile |
| `search_capital_allocators` | `POST /capital-allocators/` | Investors (VC/PE, corporates, family offices) |
| `get_capital_allocator` | `GET /capital-allocators/{uuid}/` | Investor profile |
| `search_funds` | `POST /funds/` | Funds (Atlas tier) |
| `get_fund` | `GET /funds/{uuid}/` | Fund profile (Atlas tier) |
| `search_people` | `POST /people/` | Founders, directors, executives |
| `get_person` | `GET /people/{uuid}/` | Person profile |
| `search_service_providers` | `POST /service-providers/` | Auditors, legal & professional services |
| `get_service_provider` | `GET /service-providers/{uuid}/` | Service provider profile |
| `search_investors` | `POST /investors/` | Cross-entity investor discovery |
| `get_reference_data` | `GET /reference-data/` | Enums, countries, cities, industries, SIC codes; optional `type` / `enum_categories` |
| `get_entity_related` | `GET /{entity}/{uuid}/{resource}/` | Sub-resources of one record (see below) |
| `batch_related` | `POST /{entity}/{resource}/` | The same data for up to 1000 records per call |

`get_entity_related` resources:

| Entity | Resources |
|---|---|
| `capital_receiver` | `financials`, `captable`, `investors` (managed cap tables only), `deals` (supports `filters`), `news` |
| `capital_allocator` | `investments`, `aum`, `commitments` (Atlas tier), `financials`, `captable`, `funds`, `news` |
| `fund` (Atlas tier) | `performance`, `aum`, `commitments`, `investments`, `news` |
| `person` | `roles`, `investments`, `news` |

`batch_related` endpoints: `capital_receiver_financials`, `capital_receiver_deals`, `capital_receiver_news`, `capital_receiver_deal_share_types`, `capital_allocator_aum`, `fund_performance` (Atlas tier), `people_roles`. `capital_receiver_deals` can run market-wide without `uuids` when `conditions` include a date lower bound such as `{"op": "gte", "field": "date", "value": "2025-01-01"}`.

## Development

```bash
npm install
npm run build
```

Run from source by pointing your MCP client at `node /absolute/path/to/alternativespe-mcp/dist/index.js` (or `npx tsx src/index.ts`) with `ALTDMP_API_KEY` set. Inside this repo, `.mcp.json` loads the key from a gitignored `.env`.

## Filtering

`filters` is forwarded verbatim as the API's `filters` body. Combine logical groups with conditions:

```json
{
  "filters": {
    "all": [
      { "op": "eq", "field": "domicile_country_iso_alpha3", "value": "SGP" },
      { "op": "gte", "field": "latest_valuation_usd", "value": 50000000 },
      { "any": [
        { "op": "eq", "field": "is_raising_now", "value": true },
        { "op": "in", "field": "themes_keys", "value": ["themes_payments"] }
      ]}
    ]
  },
  "limit": 50,
  "ordering": "-latest_valuation_usd"
}
```

**Operators:** `eq`, `in` (array), `gt`, `gte`, `lt`, `lte`, `range` (2-element array), `contains`, `isnull`.
**Logical groups:** `all` (AND), `any` (OR), `not` (negate).

Use `get_reference_data` to discover valid field enum values.

## Notes

- Rate limit: 320 requests / rolling 60-second window (enforced by the API). On `429` the server retries up to 3 times, honouring `Retry-After` or backing off 1s, 2s, 4s.
- Subscription tiers: **Atlas** (all endpoints) and **Allocate** (excludes funds and allocator commitments).
- Tokens are valid for 24 hours; this server refreshes them automatically.

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `ALTDMP_API_KEY` | yes | — | Your Alternatives Partner API key |
| `ALTDMP_BASE_URL` | no | `https://api.altdmp.io/v3` | API base URL override |

## Publishing

Both npm and the MCP Registry publish via **OIDC — no long-lived tokens are stored in this repo.**

### npm (Trusted Publishing / OIDC)

Automated publishing uses [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/): GitHub Actions authenticates to npm over short-lived OIDC and provenance is generated automatically — no `NPM_TOKEN`.

One-time setup on npmjs.com (after the first version exists — see bootstrapping below): package **Settings → Trusted Publisher → GitHub Actions**, set:

| Field | Value |
|-------|-------|
| Organization / user | `luarss` |
| Repository | `alternativespe-mcp` |
| Workflow filename | `publish-mcp-registry.yml` |
| Environment | `release` |

**Bootstrapping:** a trusted publisher can only be configured once the package already exists, so the very first version must be published manually — `npm publish --access public` locally — then configure the trusted publisher for all subsequent releases.

### MCP Registry

`server.json` is published to the [official MCP Registry](https://registry.modelcontextprotocol.io) via the [`mcp-publisher`](https://github.com/modelcontextprotocol/registry) CLI using GitHub OIDC (`mcp-publisher login github-oidc`) — also tokenless.

### Automated release

Pushing a `v*` tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) triggers [`.github/workflows/publish-mcp-registry.yml`](.github/workflows/publish-mcp-registry.yml). The job runs in the protected **`release`** GitHub environment (required reviewer + `v*`-tags-only), so a publish waits for manual approval, then publishes to npm (OIDC) and syncs `server.json`'s version to the tag before publishing it to the registry (OIDC).

## License

[WTFPL](LICENSE)
