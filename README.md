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

The `uuid` and `uuids` arguments accept only UUIDs, such as `c16a0ffd-4dbb-4f7b-a9ca-a3a47f93be67`; any other value is refused before a request is sent. `batch_related` needs at least one UUID in `uuids` for every endpoint except `capital_receiver_deals`, which can omit `uuids` for a market-wide query.

When an API call fails, the tool returns only `The data API request failed with HTTP <status>.` The method, the path (UUID segments shown as `:uuid`, no query string), the status and the first 1000 characters of the response body go to stderr, with the API key and the API bearer token replaced by `[redacted]`.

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
| `HOST` | `127.0.0.1` | Interface to bind. Set `0.0.0.0` in a container; a non-loopback `HOST` needs the `ALTDMP_OIDC_*` variables. |
| `PORT` | `8080` | Port to bind |
| `ALTDMP_MAX_ROWS` | not set | Largest `limit` sent to the API in one call. A larger `limit` is lowered to it, and a call without `limit` gets the API default of 20 or this value, whichever is smaller. |
| `ALTDMP_MAX_REQUESTS_PER_MINUTE` | not set | Largest number of API requests per rolling minute for the whole process. Calls above it fail with a retry time. |
| `ALTDMP_MAX_REQUESTS_PER_MINUTE_PER_USER` | `30` | HTTP only. Largest number of API requests per rolling minute for each Okta user, so one user cannot spend the shared budget. Calls above it fail with a message that names the wait in seconds. Service callers use only `ALTDMP_MAX_REQUESTS_PER_MINUTE`. |

`ALTDMP_MAX_ROWS` and `ALTDMP_MAX_REQUESTS_PER_MINUTE` also apply on stdio. Use them when several callers share one API key: the API allows 320 requests per minute for each key.

`POST /mcp` takes one JSON-RPC message per request. A JSON-RPC batch (a JSON array) is refused with `400` and the JSON-RPC error code `-32600`, so one HTTP request cannot fan out into many tool calls. A request body above 64 KiB is refused with `400`; a `batch_related` call with 1000 UUIDs is about 39 KB.

**Without the `ALTDMP_OIDC_*` variables, the HTTP server does not authenticate callers, so it starts only on a loopback `HOST`** (`127.0.0.1`, `localhost` or `::1`), for local development, and prints a warning line. On any other `HOST`, such as `0.0.0.0`, it exits at start-up with `Refusing to serve HTTP on <host> without ALTDMP_OIDC_*`. There is no setting to turn this off. On the loopback interface the server rejects requests whose `Host` header is not local.

Each tool call over HTTP writes one JSON line `tool_call` to stderr with these fields: `tool`, `sub`, `obo`, `client` (how the caller was authenticated: `okta`, `google` or `none`), `ok`, `rows` (the number of rows returned, or `-` when the result is not a list or the call failed) and `duration_ms`. When an API call failed, the line also has `vendor_error` with `method`, `path`, `status` and `body`, as described in [What it covers](#what-it-covers). On stdio only that detail is written, as a `vendor_error` line. The line never contains the tool arguments, the returned data, tokens or the connector key. Without the `ALTDMP_OIDC_*` variables (loopback only), `client` is `none`, `sub` is the `email` claim of the bearer token (or its `sub` claim if it has no `email`) and `obo` is the `X-On-Behalf-Of` header. In that mode the server does not verify the token, so `sub` is not trustworthy. `obo` is supplied by the caller and gives no access.

### Check tokens

Set the three `ALTDMP_OIDC_*` variables to make the server check every bearer token itself. The other variables in this table need them: if one is set without them, the server exits at start-up.

| Variable | Meaning |
|----------|---------|
| `ALTDMP_OIDC_ISSUER` | Okta org URL, such as `https://example.okta.com`. Must be `https` (`http` only for a loopback host). |
| `ALTDMP_OIDC_CLIENT_ID` | Client ID of the Okta app that issues user tokens. Tokens issued to another client are refused. |
| `ALTDMP_OIDC_CLIENT_SECRET` | Client secret of that app, used to call introspection. |
| `ALTDMP_TRUST_CLOUD_RUN_IAM` | `1` only on a service behind the Cloud Run invoker IAM check. Accepts Google-issued tokens as service callers without checking their signature, because Cloud Run has already checked them. Unset (or `0`) refuses every Google-issued token. |
| `ALTDMP_PUBLIC_URL` | The MCP endpoint URL as users enter it in Claude, such as `https://alternatives-mcp-claude-example-as.a.run.app/mcp`. Must be `https` (`http` only for a loopback host). Turns on OAuth discovery, see below. |
| `ALTDMP_CONNECTOR_KEY` | Optional shared key for the public service. Each `POST /mcp` must then send it in the `X-Connector-Key` header. The server compares it in constant time, before it reads the bearer token, and never logs it. |

Set all three `ALTDMP_OIDC_*` or none. If only some are set, the server exits at start-up and names the missing ones. The server also exits at start-up if:

- `ALTDMP_TRUST_CLOUD_RUN_IAM` is set together with `ALTDMP_PUBLIC_URL` or `ALTDMP_CONNECTOR_KEY`. A public service must never trust unverified Google tokens.
- `ALTDMP_TRUST_CLOUD_RUN_IAM`, `ALTDMP_PUBLIC_URL` or `ALTDMP_CONNECTOR_KEY` is set without `ALTDMP_OIDC_*`.

At start-up the server writes one line that states its mode, such as `Auth mode: okta_check=https://example.okta.com trust_cloud_run_iam=no connector_key=yes public_url=https://alternatives-mcp-claude-example-as.a.run.app/mcp`. It says only whether a connector key is set, never the key.

With `ALTDMP_OIDC_*` set, the server handles each `POST /mcp` request in this order:

1. **Connector key**: if `ALTDMP_CONNECTOR_KEY` is set and the `X-Connector-Key` header is missing or different, the request is refused before the token is read.
2. **Token shape**: a bearer token longer than 4096 characters, or with a character other than `A-Z`, `a-z`, `0-9`, `-`, `_` and `.`, is refused without any outbound call.
3. **Service caller**: the bearer token is a JWT whose `iss` claim is `https://accounts.google.com` or `accounts.google.com`. With `ALTDMP_TRUST_CLOUD_RUN_IAM=1` and no `X-Serverless-Authorization` header, the caller is accepted: Cloud Run has checked the token and removed its signature, so the server cannot check it again. The audit line has `sub` set to the token's `email` claim and `obo` set to the `X-On-Behalf-Of` header. In every other case the token is refused and never sent to Okta.
4. **User**: any other token. The server checks it with Okta token introspection (`POST <issuer>/oauth2/v1/introspect`, HTTP Basic with the client ID and secret, 5 s timeout). An active token with `token_type` `Bearer`, a non-empty `uid` (Okta returns `uid` only for an access token whose subject is a user) and `client_id` equal to `ALTDMP_OIDC_CLIENT_ID` is accepted. ID tokens, refresh tokens, device secrets and tokens of service apps are refused. The audit line has `sub` set to the Okta `username` (or the token's `sub` if `username` is empty) and `obo` set to `-`: `X-On-Behalf-Of` is ignored. The result is kept in memory for at most 60 seconds and never past the token's `exp`, so repeated calls with the same token do not call Okta each time. Parallel requests with the same token that is not yet known share one introspection call. A token that Okta calls inactive, not a user's access token, or issued to another client is remembered for 60 seconds and refused again without a call. The server makes at most 60 introspection calls per rolling minute and at most 8 at the same time; a token that needs a call above either limit gets `503` with `introspection_busy` and no call is made.

| Case | Status |
|------|--------|
| No bearer token, or connector key missing or wrong | `401` |
| Token malformed, Okta token inactive or not a user's access token, or Google token not trusted | `401` |
| Okta token active but issued to another client | `403` |
| Introspection limit reached, or Okta unreachable, slow or failing | `503` |

A `503` says nothing about the token: it has a `Retry-After` header in seconds and no `WWW-Authenticate` header, so the client keeps the token and retries. For `introspection_busy`, `Retry-After` is the time until the rolling minute frees a call, or `1` when only the limit of 8 at once is full. For `introspection_unreachable` and `introspection_error` it is `5`.

Each `401` has a `WWW-Authenticate` header. Without `ALTDMP_PUBLIC_URL` it is `Bearer error="invalid_token"`. With it, see [Add to Claude](#add-to-claude).

Each refusal writes a `WARNING` line `bearer token rejected: <reason>`. The reason is one of:

- `missing_token`
- Connector key: `missing_connector_key`, `wrong_connector_key`
- `malformed_token` (too long, or a character outside the set above)
- Okta: `inactive`, `not_user_access_token` (not a user's access token), `wrong_client`, `introspection_busy` (over 60 calls a minute or 8 at once), `introspection_unreachable`, `introspection_error`
- Google: `google_not_trusted` (`ALTDMP_TRUST_CLOUD_RUN_IAM` unset, or the request has `X-Serverless-Authorization`)

Neither the token nor the connector key is ever logged. `GET /health` and the resource metadata need no token and no connector key.

### Two services from one image

Run the same image as two Cloud Run services:

| | Service A: internal callers | Service B: Claude |
|-|-|-|
| Callers | Service accounts (with Google ID tokens) and Okta users | Okta users through the Claude connector |
| Cloud Run invoker IAM check | On | Off: the server's checks are the only gate |
| `ALTDMP_OIDC_*` | Set | Set |
| `ALTDMP_TRUST_CLOUD_RUN_IAM` | `1` | Not set |
| `ALTDMP_PUBLIC_URL` | Not set | Set |
| `ALTDMP_CONNECTOR_KEY` | Not set | Optional |

### Add to Claude

Staff can add service B as a custom connector in claude.ai or Claude Desktop. Claude signs the user in with Okta and sends the user's Okta access token, which the server checks as a **User** token above.

1. In the Okta app of `ALTDMP_OIDC_CLIENT_ID`, add the sign-in redirect URI `https://claude.ai/api/mcp/auth_callback`.
2. Set `ALTDMP_PUBLIC_URL` to the MCP endpoint URL, including `/mcp`.
3. In Claude, add a custom connector with that URL. Under the advanced settings, choose OAuth with your own OAuth client, and enter the client ID and secret of that Okta app.

With `ALTDMP_PUBLIC_URL` set, the server publishes [OAuth protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728) without authentication at `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp`:

```json
{
  "resource": "<ALTDMP_PUBLIC_URL>",
  "authorization_servers": ["<ALTDMP_OIDC_ISSUER>"],
  "scopes_supported": ["openid", "profile", "email"],
  "bearer_methods_supported": ["header"]
}
```

Each `401` from `/mcp` then has `WWW-Authenticate: Bearer resource_metadata="<origin of ALTDMP_PUBLIC_URL>/.well-known/oauth-protected-resource"`. If the request had a token that was checked and refused, the header also has `error="invalid_token"`. Claude reads the metadata to find Okta and the scopes to request.

Claude's requests come from Anthropic's cloud, not from the user's computer, so service B must be reachable from the internet with the Cloud Run invoker IAM check off. Never set `ALTDMP_TRUST_CLOUD_RUN_IAM` on it: the server refuses to start if you do together with `ALTDMP_PUBLIC_URL` or `ALTDMP_CONNECTOR_KEY`.

## Feedback

On stdio, agents can report problems with the tools through `submit_feedback`. Over HTTP the server does not offer this tool, so a hosted server never drafts public issues from model-written text. If the [GitHub CLI](https://cli.github.com/) is installed and logged in, it files a **public** issue on this repo under your `gh` login; otherwise it returns a pre-filled issue link for you to open. Set `ALTDMP_FEEDBACK_GH=0` to always get the link instead.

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
