# Installing alternativespe-mcp (instructions for AI agents)

You are setting up the `alternativespe-mcp` MCP server for the user. It gives MCP clients read-only access to the Alternatives.pe Partner API v3 (private-market data across Southeast Asia). It is published on npm as `alternativespe-mcp` and runs locally over stdio via `npx`. No clone or build is needed.

## 1. Check prerequisites

- Node.js 18 or newer: run `node --version`. If it is missing or older, stop and ask the user to install Node.js LTS from https://nodejs.org.
- An Alternatives.pe Partner API key. The user creates it in their Alternatives.pe account; if they cannot, they should contact support@alternatives.pe. The account needs a seat with API access.

## 2. Handle the API key safely

- Do not ask the user to paste the key into the chat, and never print, log or echo it.
- Never write the key into a file that is committed to git. Project-level config files (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`) are often committed, so reference an environment variable or a client secret prompt there instead of the literal key.
- Prefer, in order: the client's secret prompt (VS Code `inputs`), an environment variable the user sets themselves, or a user-level config file outside any repository.

## 3. Identify the MCP client

Work out which client the user wants to use (you may be running inside it). If unclear, ask. Then apply the matching configuration below. The server name is `alternativespe`; the key goes in the `ALTDMP_API_KEY` environment variable.

### Claude Code

Ask the user to run this themselves, so the key never passes through the conversation (inside Claude Code they can prefix it with `!`):

```bash
claude mcp add alternativespe --scope user -e ALTDMP_API_KEY=<their key> -- npx -y alternativespe-mcp
```

Alternatively, if `ALTDMP_API_KEY` is already exported in the user's shell profile, a project `.mcp.json` can reference it without containing the key:

```json
{
  "mcpServers": {
    "alternativespe": {
      "command": "npx",
      "args": ["-y", "alternativespe-mcp"],
      "env": { "ALTDMP_API_KEY": "${ALTDMP_API_KEY}" }
    }
  }
}
```

### Claude Desktop

Edit (create if missing) the config file, merging into any existing `mcpServers` object rather than replacing the file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "alternativespe": {
      "command": "npx",
      "args": ["-y", "alternativespe-mcp"],
      "env": { "ALTDMP_API_KEY": "<their key>" }
    }
  }
}
```

Write the entry with a placeholder value and tell the user to replace `<their key>` themselves. This file is user-level, not in a repository. Claude Desktop must be fully restarted afterwards. On Windows, if the server fails to start, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "alternativespe-mcp"]`.

### Cursor

User-level `~/.cursor/mcp.json` (or project `.cursor/mcp.json`, in which case use `${env:ALTDMP_API_KEY}` instead of the literal key):

```json
{
  "mcpServers": {
    "alternativespe": {
      "command": "npx",
      "args": ["-y", "alternativespe-mcp"],
      "env": { "ALTDMP_API_KEY": "<their key>" }
    }
  }
}
```

### VS Code (GitHub Copilot agent mode)

`.vscode/mcp.json` in the workspace. VS Code prompts for the key and stores it securely, so nothing secret is written to the file:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "altdmp-api-key",
      "description": "Alternatives.pe Partner API key",
      "password": true
    }
  ],
  "servers": {
    "alternativespe": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "alternativespe-mcp"],
      "env": { "ALTDMP_API_KEY": "${input:altdmp-api-key}" }
    }
  }
}
```

### Windsurf, Cline and other clients

Use the client's MCP settings file (Windsurf: `~/.codeium/windsurf/mcp_config.json`; Cline: its MCP settings from the MCP Servers panel) with the same `mcpServers` entry as Claude Desktop.

## 4. Verify

After the client reloads its MCP servers, call the `get_reference_data` tool with `{"type": "enums"}`, then `search_capital_receivers` with `{"limit": 1}`. Both should return JSON.

| Symptom | Meaning | Fix |
|---|---|---|
| Server exits: `ALTDMP_API_KEY environment variable is not set` | Key not passed to the server | Check the `env` block / variable name, restart the client |
| `Token issue failed (401)` / `Invalid or expired API key` | Key rejected | Regenerate the key in the Alternatives.pe account; confirm the seat has API access |
| `403` / `You do not have permission` | Endpoint not in the user's plan | Expected for plan-specific data (e.g. funds are Atlas-only); other tools still work |
| `429` that persists | Rate limit (320 requests / 60s) exceeded | The server already retries; slow down or batch with `batch_related` |
| `npx` not found / server fails to start | Node.js missing or not on the client's PATH | Install Node.js LTS; on Windows see the `cmd /c` note above |

## 5. Tell the user

Confirm which client was configured and where, that the key was not stored in any committed file, and suggest a first query, for example: "Which deals were announced in Southeast Asia this month? Group them by deal type."

Optional: `ALTDMP_BASE_URL` overrides the API base URL (default `https://api.altdmp.io/v3`). It is not needed for normal use.

Feedback: on stdio, the server has a `submit_feedback` tool (over HTTP it does not). If `gh` is installed and logged in, it files a public GitHub issue on `luarss/alternativespe-mcp` under the user's GitHub account. Tell the user this during setup, and if they do not want it, add `ALTDMP_FEEDBACK_GH=0` to the server's environment (alongside `ALTDMP_API_KEY`); the tool then only returns a pre-filled issue link.
