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

The `uuid` and `uuids` arguments accept only UUIDs, such as `c16a0ffd-4dbb-4f7b-a9ca-a3a47f93be67`; any other value is refused before a request is sent.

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

The two limits also apply on stdio. Use them when several callers share one API key: the API allows 320 requests per minute for each key.

**Without the `ALTDMP_OIDC_*` variables, the HTTP server does not authenticate callers, so it starts only on a loopback `HOST`** (`127.0.0.1`, `localhost` or `::1`), for local development, and prints a warning line. On any other `HOST`, such as `0.0.0.0`, it exits at start-up with `Refusing to serve HTTP on <host> without ALTDMP_OIDC_*`. There is no setting to turn this off. On the loopback interface the server rejects requests whose `Host` header is not local.

Each tool call writes one JSON line to stderr: the tool name, the result, the duration, `sub` and `obo`. The line never contains the tool arguments or the returned data. Without the `ALTDMP_OIDC_*` variables, `sub` is the `email` claim of the bearer token (or its `sub` claim if it has no `email`) and `obo` is the `X-On-Behalf-Of` header. In that mode the server does not verify the token, so `sub` is correct only when the layer in front has verified it. `obo` is supplied by the caller and gives no access.

### Check tokens

Set the three `ALTDMP_OIDC_*` variables to make the server check every bearer token itself. The other variables in this table need them: if one is set without them, the server exits at start-up.

| Variable | Meaning |
|----------|---------|
| `ALTDMP_OIDC_ISSUER` | Okta org URL, such as `https://example.okta.com`. Must be `https` (`http` only for a loopback host). |
| `ALTDMP_OIDC_CLIENT_ID` | Client ID of the Okta app that issues user tokens. Tokens issued to another client are refused. |
| `ALTDMP_OIDC_CLIENT_SECRET` | Client secret of that app, used to call introspection. |
| `ALTDMP_SERVICE_AUDIENCE` | Exact `aud` that Google ID tokens of service callers must carry, such as `https://alternatives-mcp-example-as.a.run.app`. |
| `ALTDMP_SERVICE_CALLERS` | Comma-separated service account emails allowed to call as a service, such as `caller@example.iam.gserviceaccount.com`. Compared without regard to case. |
| `ALTDMP_PUBLIC_URL` | The MCP endpoint URL as users enter it in Claude, such as `https://alternatives-mcp-example-as.a.run.app/mcp`. Must be `https` (`http` only for a loopback host). Turns on OAuth discovery, see below. |

Set all three `ALTDMP_OIDC_*` or none, and both `ALTDMP_SERVICE_*` or neither. If only part of a group is set, the server exits at start-up and names the missing variables. With no `ALTDMP_OIDC_*` set, the server starts only on a loopback `HOST`, as described above.

With `ALTDMP_OIDC_*` set, the server sorts each `POST /mcp` request by its `Authorization: Bearer` token:

- **Service caller**: the token is a JWT whose `iss` claim is `https://accounts.google.com` or `accounts.google.com`. The server verifies it itself and never sends it to Okta. The header must have `alg` `RS256` and a `kid` from Google's keys at `https://www.googleapis.com/oauth2/v3/certs`, and the signature must match that key. `exp` must be in the future and `iat` and `nbf` not in the future, each with 60 seconds of clock skew. `aud` must equal `ALTDMP_SERVICE_AUDIENCE`, `email_verified` must be `true`, and `email` must be in `ALTDMP_SERVICE_CALLERS`. The `X-Serverless-Authorization` header does not change this. The audit line has `sub` set to the verified `email` and `obo` set to the `X-On-Behalf-Of` header. Without the `ALTDMP_SERVICE_*` pair, every Google token is refused.
- **User**: any other token. The server checks it with Okta token introspection (`POST <issuer>/oauth2/v1/introspect`, HTTP Basic with the client ID and secret, 5 s timeout). An active token issued to `ALTDMP_OIDC_CLIENT_ID` is accepted. The audit line has `sub` set to the Okta `username` (or the token's `sub` if `username` is empty) and `obo` set to `-`: `X-On-Behalf-Of` is ignored. The result is kept in memory for at most 60 seconds and never past the token's `exp`, so repeated calls with the same token do not call Okta each time.

The server keeps Google's keys in memory for the `max-age` of their `Cache-Control` header (1 hour if there is none). For an unknown `kid` it fetches the keys again, but at most once a minute. Each fetch has a 5 s timeout and does not follow redirects.

| Case | Status |
|------|--------|
| No bearer token | `401` |
| Token inactive, Google token not verified, or Okta or Google's keys unreachable, slow or failing | `401` |
| Okta token active but issued to another client | `403` |

Each `401` has a `WWW-Authenticate` header. Without `ALTDMP_PUBLIC_URL` it is `Bearer error="invalid_token"`. With it, see [Add to Claude](#add-to-claude).

Each refusal writes a `WARNING` line `bearer token rejected: <reason>`. The reason is one of:

- `missing_token`
- Okta: `inactive`, `wrong_client`, `introspection_unreachable`, `introspection_error`
- Google: `google_not_configured` (no `ALTDMP_SERVICE_*` pair), `google_malformed`, `google_algorithm` (not `RS256`), `google_unknown_key`, `google_keys_unreachable`, `google_signature`, `google_issuer`, `google_expired`, `google_not_yet_valid`, `google_audience`, `google_email_unverified`, `google_caller` (email not in `ALTDMP_SERVICE_CALLERS`)

The token itself is never logged. `GET /health` needs no token.

### Add to Claude

Staff can add the server as a custom connector in claude.ai or Claude Desktop. Claude signs the user in with Okta and sends the user's Okta access token, which the server checks as a **User** token above.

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

Each `401` from `/mcp` then has `WWW-Authenticate: Bearer resource_metadata="<origin of ALTDMP_PUBLIC_URL>/.well-known/oauth-protected-resource"`. If the request had a token, the header also has `error="invalid_token"`. Claude reads the metadata to find Okta and the scopes to request.

Claude's requests come from Anthropic's cloud, not from the user's computer, so the endpoint must be reachable from the internet. On Cloud Run that means the invoker IAM check is off, and this server's checks are the only gate. Set all of the variables above, including the `ALTDMP_SERVICE_*` pair for service callers, before you turn the invoker check off.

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
