# BanKan Retro

Collects agent retrospectives on finished tickets: what made the work harder than it needed to be, what helped, and what to change. Each retro carries the Claude Code usage of the session that wrote it, so an agent's own account can be checked against what the work actually used. The **Retros** tab adds it all up.

Retro only collects and shows. It never changes tickets, and a missing retro never blocks anything.

## Install

```bash
mkdir -p ~/.bankan/installed/retro
cp -R plugins/retro/. ~/.bankan/installed/retro/         # run from the bankan repo; repeat to update
ln -s ~/.bankan/installed/retro ~/.bankan/plugins/retro
launchctl kickstart -k gui/$(id -u)/dev.bankan.daemon    # restart BanKan to load it
```

Install a copy rather than linking to a checkout under `~/Documents`, `~/Desktop` or `~/Downloads`: macOS doesn't let a background service read those folders, and BanKan hangs at startup waiting for permission.

It needs Node 22 or later and a BanKan build with plugin MCP tools (`mcp = true` in a manifest). If `node` isn't on the daemon's `PATH` (see [docs/PLUGINS.md](../../docs/PLUGINS.md)), put an absolute path in `plugin.toml`. Start a new Claude Code session afterwards: tools are listed when a session starts.

## Asking agents for retros

Agents hand in a retro with the `submit_retro` tool, which this plugin adds to `bankan mcp` (`mcp__bankan__submit_retro` in Claude Code). Whether and when they do is up to each project. The plugin ships a skill that tells agents to submit one whenever they finish a ticket; add it to a repo with:

```bash
node ~/.bankan/plugins/retro/retro.mjs install-skill ~/code/my-repo
```

That writes `.claude/skills/bankan-retro/SKILL.md`. Edit it to fit the project (there is a **Project notes** section at the end for that) and commit it. An existing copy is left alone unless you pass `--force`.

Runner agents work in the same repos, so they pick the skill up too.

## What a retro holds

| Field | Meaning |
|---|---|
| `ticket` | The ticket key. Its title, type, status, complexity and component are copied in when the retro is stored. |
| `avoidable_effort` | `none`, `low`, `medium` or `high`: the agent's estimate of how much effort a better ticket, docs or tooling would have saved. |
| `friction` | A list of `{category, note}`: one entry per cause of unnecessary work. |
| `went_well` | What helped and is worth repeating. |
| `suggestions` | Concrete changes that would have removed the friction. |
| `summary`, `model` | Optional. |
| `usage` | Added by the plugin, never by the agent: see below. |

The friction categories are the same for every project so results can be compared: discovery, context, scope, documentation, architecture, dependencies, tooling, rework, verification and design. They are defined in `lib/taxonomy.mjs`. Renaming a key orphans the retros already recorded under it.

## Claude Code usage

`bankan mcp` passes the id of the Claude Code session it was started by, and the plugin reads that session's transcript under `~/.claude/projects/` when the retro arrives. It stores totals only, nothing from the conversation:

| Stored | Meaning |
|---|---|
| `input`, `cache_write`, `cache_read`, `output` | Tokens, added up over every model response, subagents included |
| `responses`, `tool_calls` | Model responses and tool calls |
| `repeated_reads` | Reads of a file the session had already read |
| `compactions` | Times the context filled up and was summarised |
| `prompts` | Messages a person typed |
| `subagents`, `models` | Subagents used, and models by output tokens |
| `since`, `until`, `seconds` | The period covered |

The period runs from the start of the session to the retro. When one session finishes several tickets, each retro covers the time since the one before it, so work on a ticket spread over several sessions is only counted from the session that submits the retro.

A retro without a Claude Code session, or whose transcript isn't on this machine, is stored without `usage`. Set `CLAUDE_CONFIG_DIR` for the daemon if Claude Code keeps its files somewhere other than `~/.claude`.

Treat the numbers as a way to compare similar tickets, not as a score: an agent that spends more to get it right is doing its job.

## The page

- **Friction by category:** share of all friction points; select a category to read the latest notes.
- **Avoidable effort** and **retros per week**.
- **Claude Code usage:** median usage per retro for each level of avoidable effort.
- **Suggestions**, **what went well**, and every recent retro in full.

Filter by project and period at the top.

## Data and API

Retros are stored one JSON line each in `data/plugins/retro/retros/<PROJECT>.jsonl`, inside BanKan's git-backed data folder.

| Endpoint (under `/plugins/retro/`) | |
|---|---|
| `GET api/summary?project=RES&days=30` | Everything the page shows |
| `POST api/retros` | Submit without MCP: the same fields as `submit_retro`, plus optional `agent` and `session` (a Claude Code session id) |
| `GET mcp/tools`, `POST mcp/call` | Used by `bankan mcp` |

## Tests

```bash
node --test plugins/retro/test/*.test.mjs
```
