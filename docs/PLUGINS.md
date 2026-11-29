# Plugins

A plugin is a separate program that BanKan starts alongside the daemon. It talks to the daemon over the same REST API as the web UI and `bankan mcp`, so it can be written in any language, and a plugin that crashes can't take your data down with it.

## Installing one

A plugin is a folder with a `plugin.toml`, placed (or symlinked) in `~/.bankan/plugins/`:

```bash
ln -s ~/code/my-plugin ~/.bankan/plugins/my-plugin
launchctl kickstart -k gui/$(id -u)/dev.bankan.daemon    # restart BanKan to load it
```

**Settings → Plugins** lists what's installed, whether each plugin is running, and its last error, and has a button to restart a plugin. A plugin's output goes to the daemon's log (`~/.bankan/bankan.log` when BanKan runs as a service), one `[name] …` line at a time.

Plugins run as you, with your files and credentials. Only install ones you trust.

## The manifest

```toml
name = "runner"                       # lowercase letters, digits, '-' and '_'
version = "0.1.0"
description = "Runs Todo tickets with Claude Code."
command = ["node", "runner.mjs", "serve"]   # run from the plugin's folder
events = ["ticket"]                   # SSE kinds it wants (informational, passed as BANKAN_EVENTS)
ui = { tab = "Runner", path = "/" }   # optional: adds a sidebar tab showing the plugin's page
fields = ["Complexity", "Touches"]    # custom fields it may add to projects (shown in Settings)
mcp = false                           # true: the plugin adds tools to `bankan mcp` (see MCP tools)
disabled = false                      # true keeps it installed without starting it
```

A service starts with a bare `PATH`. BanKan adds `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. If your interpreter lives somewhere else (for example a Node version manager), give `command` an absolute path.

## What the daemon provides

A plugin is started with these environment variables:

| Variable | Meaning |
|---|---|
| `BANKAN_URL` | The daemon, e.g. `http://127.0.0.1:7777` |
| `BANKAN_PLUGIN_TOKEN` | Send as `Authorization: Bearer <token>` so writes are attributed to the plugin. A new token is issued every time the daemon starts. |
| `BANKAN_PLUGIN_PORT` | A free localhost port for the plugin's web server, if it has a page |
| `BANKAN_PLUGIN_DATA` | `data/plugins/<name>/`: the plugin's own folder inside the git-backed data folder |
| `BANKAN_PLUGIN_DIR` | The plugin's folder |
| `BANKAN_PLUGIN_NAME`, `BANKAN_EVENTS` | From the manifest |

**Supervision.** If a plugin exits, the daemon starts it again, waiting 1 s, then 2 s, 4 s and so on up to a minute while it keeps crashing. On shutdown or restart the plugin gets `SIGTERM`, then `SIGKILL` 8 seconds later, so it has time to stop its own child processes.

**Attribution.** Writes made with the token carry the plugin's name as `actor` in change events, and its comments are always signed with its name. A request with an unknown token gets a 401.

**Page.** With `ui` set, the daemon proxies `/plugins/<name>/…` to `http://127.0.0.1:$BANKAN_PLUGIN_PORT/…` and shows that page in an iframe under the tab. The page is on the same origin as BanKan, so it can call `/api/…` directly and read the app's `data-theme`. Use relative URLs (`api/state`, not `/api/state`) for the plugin's own endpoints. The proxy sends HTTP/1.0 requests, so the plugin should answer with a plain body rather than `Transfer-Encoding: chunked`. Node's `http` module and most servers do this on their own.

## API for plugins

Everything in the REST API is available. These parts exist mainly for plugins.

### Change events

`GET /api/events?kinds=ticket,doc&project=RES` is a server-sent event stream; both filters are optional. Ticket events carry what changed:

```json
{"kind":"ticket","action":"moved","project":"RES","id":"RES-12","actor":"runner",
 "changes":{"status":{"from":"Todo","to":"In Progress"}}}
```

`actions` for tickets are `created`, `updated`, `moved`, `deleted`, `claimed` and `released`. The description and comments are flagged (`{"changed": true}`, `{"added": 1}`), not copied. A client that falls behind receives `{"kind":"resync"}` and should refetch.

### Claims

A claim is how a worker takes a ticket without racing another worker. The check and the change happen under the store's lock.

| Endpoint | Body | Effect |
|---|---|---|
| `POST /api/tickets/{id}/claim` | `{lease_seconds?, status?, holder?}` | If the ticket is in an unstarted status and nobody holds a live lease, moves it to `status` (default: the first started status), assigns it to the holder and sets a lease. Otherwise 409. |
| `POST /api/tickets/{id}/heartbeat` | `{lease_seconds?}` | Extends the holder's lease. 409 if they no longer hold it. |
| `POST /api/tickets/{id}/release` | `{status?}` | Ends the lease, optionally moving the ticket in the same write. |

The holder is the plugin's name when it calls with its token, otherwise `holder`. Leases default to 600 seconds and can be 10 seconds to 24 hours.

A lease ends early when anyone moves the ticket out of the started statuses: dragging it back to Todo takes it away from the worker, whose next heartbeat then fails. Every 15 seconds the daemon checks for leases that ran out without a heartbeat. A ticket still in the status its claim moved it to goes back to Todo, with a comment. The lease is stored on the ticket (see [DATA-FORMAT.md](DATA-FORMAT.md)), so it survives a daemon restart.

### MCP tools

A plugin with `mcp = true` in its manifest adds its own tools to `bankan mcp`, so agents call them like the built-in ones (`mcp__bankan__<tool>` in Claude Code). The plugin serves two endpoints on its port:

| Endpoint | Returns |
|---|---|
| `GET /mcp/tools` | `{"tools": [{name, description, inputSchema, title?, annotations?}]}` |
| `POST /mcp/call` | `{"text": "…"}`: what the agent sees. Any other status is an error, shown to the agent with the response's `error`. |

`bankan mcp` asks each running plugin for its tools whenever a client lists tools, and forwards a call with who is calling and from where:

```json
{"name": "submit_retro", "arguments": {"ticket": "RES-12"}, "agent": "claude",
 "project": "RES", "component": "api",
 "session": {"claude_code": "0b08795d-8098-41c9-a0ef-7d216ee740ff"}}
```

`project` and `component` come from the repo's `.bankan` file and `session.claude_code` is the Claude Code session that started the server; each is null when unknown. A tool is skipped (with a line in the client's MCP log) if its name clashes with a built-in or another plugin's tool, isn't 1–64 letters, digits, `_` or `-`, has no description, or its `inputSchema` isn't an object schema. Tools are listed when a session starts, so restart the session after installing a plugin. A call has 60 seconds to answer.

### Plugin management

`GET /api/plugins` lists plugins and their state. `POST /api/plugins/{name}/restart` restarts one.
