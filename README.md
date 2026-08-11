# KEEPitALIVE MCP server

Lets an AI agent read and manage your monitoring through the
[Model Context Protocol](https://modelcontextprotocol.io) — "is anything down?",
"why did the nightly backup fail?", "pause the staging monitors while I deploy".

It is a thin adapter over the public v1 API. Everything it can do, your API key
could already do; nothing here bypasses a scope.

## Install

Add this to your MCP client's config (Claude Desktop:
`claude_desktop_config.json`; Claude Code: `.mcp.json`):

```json
{
  "mcpServers": {
    "keepitalive": {
      "command": "npx",
      "args": ["-y", "@keepitalive/mcp"],
      "env": {
        "KEEPITALIVE_API_KEY": "kia_live_..."
      }
    }
  }
}
```

Create the key under **Settings → API access**. Grant it the narrowest set of
scopes the work needs — see below.

## What it exposes

One tool per v1 endpoint: monitors, checks, incidents, comments, triggers and
their delivery logs, groups, status pages, notification settings, and the
account activity feed.

Two endpoints are deliberately absent. `/events` is an open-ended SSE stream,
which does not fit a request/response tool — poll `get_status` or
`list_open_incidents` instead. Channel *setup* is app-only, so the notification
tools here read channels and set per-monitor routing but cannot add a
destination.

### Rate limits

The API allows 60 requests/minute per key. A `429` is absorbed here rather than
shown to the model: the server sends `Retry-After`, so the client waits that long
and retries once. Only a repeated `429` surfaces, and its message says plainly
that this is a client-side throttle rather than a problem with the monitored
services — an agent that reads "rate limited" as an outage will report one.

A wait longer than 20 seconds is reported instead of slept through, so a tool
call never looks like a hang.

An agent auditing a large fleet can still hit the limit: prefer `get_summary`
and `get_status`, which answer fleet-wide questions in one request, over
`get_monitor` per monitor.

### Retries and idempotency

Every POST goes out with an `Idempotency-Key`. A key generated per request only
covers a retry within that one call — if the model re-invokes a tool after a
timeout, that is a new call with a new key, and the server has nothing to match
it against. Pass `idempotency_key` explicitly and reuse the same value across
the retry to get real replay: the server returns the first response instead of
creating a second monitor or incident. Reusing a key with a changed payload is
rejected rather than silently replayed.

Which of those actually appear is decided by four layers, each able only to
remove:

1. **Your key's scopes.** The server reads them from `/api/v1/me` at startup and
   registers only tools the key can use. A read-only key gets a read-only
   server, whatever else is configured.

   It gates on `effective_scopes` — the granted scopes plus everything they
   imply — so a `triggers:write` key also gets the trigger read tools, matching
   what the API will actually authorize. Against an older self-hosted backend
   that does not report the field, it falls back to the stored scopes and
   registers slightly fewer tools rather than tools that would 403.
2. **Mode** (`KEEPITALIVE_MCP_MODE`) — `read`, `write` (default), or `full`.
3. **Allowlist** (`KEEPITALIVE_MCP_TOOLS`) — when set, only these tool names.
4. **Denylist** (`KEEPITALIVE_MCP_EXCLUDE_TOOLS`) — removed last.

The effective surface can never exceed what the key already grants, so
narrowing here is extra safety rather than the only safety.

### Why `full` is separate from `write`

`write` covers everything reversible: creating and editing monitors, pausing and
resuming, opening and closing incidents, toggling triggers. The `delete_*` tools
are withheld until you set `mode=full`.

A key wide enough to delete is not by itself a decision to let an agent delete —
those tools remove data with no undo, and an agent reaching for one after
misreading a situation is the failure worth designing against. Deleting a
monitor also takes its history with it; pausing (`set_monitor_active`) is almost
always what was actually meant.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `KEEPITALIVE_API_KEY` | — | **Required.** Your `kia_live_…` key. |
| `KEEPITALIVE_BASE_URL` | `https://keepitalive.dev/api/v1` | Self-hosted instance. A bare origin works — `/api/v1` is appended if missing. |
| `KEEPITALIVE_MCP_MODE` | `write` | `read`, `write`, or `full`. |
| `KEEPITALIVE_MCP_TOOLS` | — | Comma-separated allowlist of tool names. |
| `KEEPITALIVE_MCP_EXCLUDE_TOOLS` | — | Comma-separated denylist. |
| `KEEPITALIVE_MCP_INSECURE_TLS` | `false` | Accept self-signed certificates. For a LAN deployment only. |

Read-only example:

```json
{
  "env": {
    "KEEPITALIVE_API_KEY": "kia_live_...",
    "KEEPITALIVE_MCP_MODE": "read"
  }
}
```

On startup the server writes its resolved plan, scopes, mode, and every withheld
tool with the reason to stderr — your MCP client's log shows exactly what the
agent can and cannot do.

## Troubleshooting

**`could not reach …/me`** — the server checks the key before serving anything,
so this is a bad key, a wrong `KEEPITALIVE_BASE_URL`, or an unreachable host. It
fails at startup deliberately: a key problem discovered on the first tool call
gets reported by the model as a monitoring outage.

**A tool you expected is missing** — read the stderr banner. It names the reason,
usually a scope the key was not granted.

**Self-signed certificate errors** — set `KEEPITALIVE_MCP_INSECURE_TLS=true`.
This is scoped to this server's own requests, not the whole Node process.

## Development

```sh
npm install
npm test        # unit + stdio integration tests against a stub API
npm run build
```

The tests spawn the real server over stdio and talk to it with the MCP client,
against a local stub of the API — no KEEPitALIVE instance required.

### The contract

`contract/openapi.json` is a copy of the API's published OpenAPI document. The
tool schemas are checked against it, which is what stops this server offering a
field the API would reject — the bugs that check has caught were all of that
shape: a field that looked plausible and was accepted by nothing.

It is committed rather than fetched during tests so the suite stays hermetic.
Refresh it when the API changes:

```sh
npm run contract:update                                      # keepitalive.dev
npm run contract:update -- https://status.example.com --insecure   # self-hosted
```

Read the diff. Pointing it at an instance older than the backend you are
targeting walks the contract backwards and drops fields the tools legitimately
send; `npm test` fails when the two disagree, in either direction.
