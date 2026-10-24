# BanKan Runner

Turns a BanKan board into an agent work queue. Each project is **stopped** until you press **Play** on it in the Runner tab. While a project plays, a ticket runs only when it is in **Todo** and every ticket blocking it is **Done**. Each one gets a fresh `claude -p` session in its own git worktree and branch, and stops at **In Review** for you, unless the project is set to merge or open a pull request (see [Merging](#merging)). Design: `docs/ideas/BanKan Runner plugin system and agent dev loop.md`.

Plain Node (22 or later), with no dependencies.

## Setup

1. **Install the plugin** by symlinking this folder into BanKan's plugins folder:

   ```bash
   ln -s "$PWD" ~/.bankan/plugins/runner
   ```

   `plugin.toml` runs Node from an absolute path, because the BanKan service starts with a bare `PATH`. Update the path if you switch Node versions (`realpath "$(which node)"`).

2. **Restart BanKan** (`launchctl kickstart -k gui/$(id -u)/dev.bankan.daemon`). A **Runner** tab appears in the sidebar.

3. **Add projects** in the Runner tab: **+ Add project**, pick the BanKan project and give the repo folder its tickets run in (and its main branch). For a project spread over several repos, list its components instead, one `name = folder` per line; a ticket's `component` picks the folder. The Runner checks the folder is a git repo with that branch, then adds four custom fields to the project: **Complexity**, **Touches**, **Agent runs** and **Agent tokens**. Everything under **Settings** on that page (workers, models per size, limits) is editable there too. It's all saved to `config.json` in this folder, which you can also edit by hand (see `config.example.json`); changes apply within 30 seconds.

## Using it

1. Plan in Claude Code: `/bankan:plan RES-P3` writes tickets with acceptance criteria, a test command, `blocks`, Complexity and Touches, all in Backlog.
2. Check the plan: `./runner.mjs plan RES` lints the backlog and prints the waves it would run.
3. Approve: move the first wave to **Todo**, then press **▶ Play** on the project in the Runner tab (or `./runner.mjs play RES`). Nothing runs in a stopped project, whatever is in Todo.
4. Review: finished tickets land in **In Review** on branch `res-12-<slug>`, with a handoff comment from the agent and a summary comment from the Runner. Merge the branch, then move the ticket to Done. That unblocks the next wave. Or let the Runner do it: see [Merging](#merging).

**■ Stop** (or `./runner.mjs stop RES`) stops a project from starting new runs; an agent already running finishes its current ticket. Which projects are playing is saved in `state.json`, so it survives restarts.

Other commands: `./runner.mjs status`, and `./runner.mjs pause [reason]` / `resume` to stop or restart every project at once.

## Rules it follows

- **Ready** means: Todo; every blocker Done (In Review doesn't count, because that code isn't on main); no sub-tickets; not labelled `no-agent`; Complexity isn't XL; a repo folder is configured; no running ticket shares a Touches area (`api` overlaps `api/auth`); and there's room under `workers`, the project's `workers` and `per_component`.
- **Order:** priority, then how many open tickets it unblocks, then board order.
- **Model** comes from Complexity: S → Haiku (20 turns), M → Sonnet (60), L → Opus (100). A ticket without one runs as `default_complexity` (M). Change the mapping in `config.json`.
- **Failure** (no move to In Review, no commits, an error, or max turns): the ticket goes back to Todo labelled `runner:failed`, with a comment that includes the agent's last message. It retries once on the next size up (S → M, M → L). A second failure, or any failure on L, waits for you: fix the ticket, then remove the label.
- **Blocked:** if the agent files a bug that blocks its own ticket and moves it back to Todo, the Runner waits for the bug.
- **Handed back:** if the agent moves its ticket back to Todo with nothing open blocking it (a question only you can answer, a ticket that's really admin work), the run is `returned`, not failed. The ticket is labelled `runner:needs-you` and isn't retried on a bigger model; read the agent's comment, then remove the label to run it again. To make the Runner wait on another ticket's unmerged work instead, the agent adds itself to that ticket's `blocks`.
- **Already done:** if the agent makes no commits, leaves a clean tree and validation passes, the run is `no_changes`: the ticket goes to In Review with the agent's evidence so you can confirm and close it.
- **Taken away:** if you move a running ticket out of In Progress or In Review, the next heartbeat notices and stops the agent.
- **Restarts:** tickets the Runner held when it stopped go back to Todo when it starts again. The branch and worktree are kept.
- **Limits:** a hard usage limit pauses the queue until it resets. By default, so does reaching 99% of any usage window (`pause_above_utilization`; set it to `null` to only stop at hard limits). `daily_token_cap` caps tokens per day, cache reads excluded. Resume clears a limit pause early.
- Worktrees live in `~/.bankan/worktrees/<branch>` (or beside the repo, see Token efficiency). A finished run's worktree is removed; failed and stopped runs keep theirs for inspection, with any leftover changes committed to the branch. See Worktrees and branches.

## Merging

By default every run stops at In Review and you merge. A project's optional `merge` setting (**When a run passes** on its Runner form) changes that:

```json
"BAN": { "repo": "~/code/bankan", "main": "main", "merge": { "mode": "merge", "target": "main" } }
"VIN": { "repo": "~/code/vincla", "main": "main", "merge": { "mode": "pr", "target": "develop", "remote": "origin" } }
```

- `target` is where work lands, and where new branches start. It defaults to `main`.
- **`"mode": "merge"`**: once validation passes, the Runner merges the branch into `target` with one merge commit per ticket and moves the ticket to Done, so dependent tickets start right away from the merged code. Merges into a target run one at a time.
  - If `target` moved during the run, the Runner first merges it into the branch. On conflicts, a fresh agent session (same model) resolves them and commits. Set `"resolve_conflicts": false` to stop at review instead. A merge that changed anything is validated again, and it only lands if the checks pass.
  - `target` only ever fast-forwards. If it's checked out (say, in your own repo folder), the Runner moves it there with `git merge --ff-only`, so it never overwrites your local changes. If that fails, or the conflicts or checks don't pass, the ticket stays in In Review with a comment, and the branch and `target` are left as they were.
- **`"mode": "pr"`**: new branches start from `<remote>/<target>`, fetched just before the run. Once validation passes, the Runner pushes the branch, opens a pull request with `gh pr create --base <target>` (add `"draft": true` for a draft), and adds the link to the ticket. The ticket stays in In Review: merge the PR, then move the ticket to Done. `gh` must be installed and logged in. Set `"gh"` in `config.json` to its absolute path, because the BanKan service starts with a bare `PATH`.
- Agents themselves never push or merge. The Runner does it after the checks pass.

The result is in the run record's `delivery` field and in the Runner's comment on the ticket.

## Worktrees and branches

Work never lives only in a worktree:

- **When a run ends** without finishing cleanly (failed, stopped, out of time, rate-limited), anything it left uncommitted is committed to its branch as `<KEY>: work in progress, saved by the Runner (run <outcome>)`, skipping commit hooks so a failing lint hook can't block the save. The ticket comment says so.
- **On startup**, the Runner does the same for every worktree a crash or restart left with uncommitted changes.
- **A finished run** (success, or nothing to change) removes its worktree. Its branch is deleted too once the target branch has it: after a merge, or when it has no commits of its own. A branch waiting for review or a pull request stays.

The **Worktrees** panel on the Runner page lists the Runner's worktrees, only those in its own folders (`~/.bankan/worktrees` and `.worktrees` beside each repo), never your checkout or other tools' worktrees, with their ticket, size and state:

| State | Meaning | Cleanup |
| --- | --- | --- |
| can go | Clean; its commits are on main or its ticket is closed | Removed by **Clean up** |
| folder gone | Git still lists it but the folder was deleted | Pruned by **Clean up** |
| unmerged | Clean, commits not on main, ticket still open | **Remove** per row |
| uncommitted | Has changes not yet saved | **Save to branch and remove** per row |
| in use | A run is working in it | Never touched |

Two rules keep that safe:

- **Files merely missing from disk are never saved as deletions.** A git command killed midway (a `worktree add` or `reset --hard` over a big repo on a busy machine) leaves tracked files missing, and committing that would later delete them from main. Edits, new files and deletions an agent staged (`git rm`) are saved; the panel shows missing files separately. Git commands that write a working tree get 15 minutes, so this shouldn't happen any more; before, they were stopped after 30 seconds.
- **A worktree the Runner merged** (its HEAD is the Runner's `Merge <branch>:` commit, which main has) can go even with changes in it: they're leftovers from after the merge, not work.

**Clean up** also deletes the Runner's own branches (`<key>-<n>-…`) that main already contains and no worktree uses. Removing a worktree first stops processes still running in it (a stray `tsc` or `vitest`), commits any leftover changes to its branch, then deletes the folder; the branch is kept unless main has it. Branches are deleted only after checking main contains them, so no commit is ever lost.

## Records

Every run appends one line to `~/.bankan/data/plugins/runner/runs/<PROJECT>.jsonl`, which is backed up with the rest of your BanKan data. Each line holds the ticket, complexity, model, attempt, timings, turns, input, output, cache-write and cache-read tokens, the estimated cost, per-model usage, session id, branch, commit count, outcome and reason. On a subscription, the cost is an API-equivalent estimate, not a bill. **Agent tokens** on the ticket counts input, output and cache writes, not cache reads.

## Not built yet

- Running agents inside a dev container. They run directly on your Mac with `--permission-mode auto` and no permission prompts, in their own worktree.

## Development

```bash
node --test test/*.test.mjs
RUNNER_CONFIG=/path/to/test-config.json BANKAN_URL=http://127.0.0.1:7799 ./runner.mjs plan TST
```

## Prepared worktrees and independent validation

A project can configure `workflow`; `component_workflows` overrides selected keys for a component. Configure these in the project editor's JSON fields or in `config.json`. Existing projects remain valid with no setup or validation configured. Changes affect new runs only.

```json
{
  "workflow": {
    "setup": {
      "argv": ["bash", "scripts/agent-setup.sh"],
      "cwd": ".",
      "timeout_seconds": 1200,
      "env": { "CI": "1" }
    },
    "validation": [
      { "name": "Rust", "argv": ["cargo", "test", "--locked"], "timeout_seconds": 900 },
      { "name": "TypeScript", "argv": ["npm", "--prefix", "web", "run", "typecheck"], "timeout_seconds": 300 },
      { "name": "Runner", "argv": ["node", "--test"], "cwd": "plugins/runner", "timeout_seconds": 120 }
    ],
    "max_repairs": 1,
    "resource": "bankan-validation",
    "agent_profile": { "extra_args": [] }
  },
  "component_workflows": {
    "docs": { "setup": null, "validation": [], "max_repairs": 0 }
  }
}
```

Commands run with argument arrays, never implicit shell interpretation. For pipelines use a checked-in script. `cwd` must be relative to the worktree. `timeout_seconds` defaults to 900. `env` contains literal values, not shell expansions; keep credentials in the inherited environment rather than configuration. Plugin credentials are cleared before starting commands or agents.

Lifecycle: worktree → setup → fresh implementation session → validation queue → validation → at most `max_repairs` fresh repair sessions → review. Checks sharing a resource are serialized within the Runner process; the default resource is the source repository path. Different repositories may validate concurrently. A failed setup never launches Claude. Setup failures, exhausted validation and infrastructure errors require intervention and do not escalate to a larger model. Fix the cause and remove `runner:failed` to retry. Stop and run deadlines terminate command process groups, including their children. Setup/validation are bounded by both their command timeout and the entire run's time limit.

The worker leaves its ticket In Progress. Runner moves it to review only after successful agent exit, commits, a clean worktree and configured validation passing. A project with no validation is marked `unconfigured`, never `passed`. Additional ticket-specific checks still belong to the worker. Setup is not validation.

Bankan's `scripts/agent-setup.sh` verifies tools, installs web dependencies with `npm ci`, fetches locked Rust dependencies, and builds real web assets before Rust embeds them. It verifies an existing installation using a fingerprint of the package manifest, lockfile and Node version plus `npm ls`. Package download caches are reused normally; each worktree owns `node_modules`. It does not install the Bankan binary, change services or copy environment files. The script must exist on the project's configured base branch before enabling it.

For pnpm repos, `scripts/pnpm-worktree.sh` (in this plugin) does the same job without living in the repo: `setup` runs `pnpm install --frozen-lockfile --prefer-offline` under the Node version in `.nvmrc` (through fnm, since the service's `PATH` has neither fnm's Node nor pnpm), and copies gitignored generated files that type checking needs (`.sst/platform`) from the main checkout; `run <cmd…>` runs a validation command under the same Node, with one turbo cache per repo shared by every worktree (`~/.bankan/cache/turbo/<repo>`). The HH components use it, validating apps with `pnpm turbo run typecheck lint test --affected`, which checks only the packages the branch changed and their dependents.

## Bounded worker helpers

Runner injects an absolute helper command into the worker prompt and sets `BANKAN_RUN_PACKET` to a run-specific packet outside the worktree:

- `runner.mjs validate`: run the configured validation and return bounded reports.
- `runner.mjs command <executable> [args...]`: wrap tests, builds, typechecks, installs or screenshot harnesses. Full combined output stays in a `.log`; the agent receives exit status, duration, timeout/signal information, grouped diagnostics from a bounded tail, test counts when recognizable, excerpts, truncation status and paths. Unknown formats retain a generic tail. The helper preserves a nonzero exit.
- `runner.mjs search <literal>`: bounded literal repository matches.
- `runner.mjs inspect-symbol <literal>`: definition-like lines, callers and test matches. This is an explicitly approximate textual fallback using `rg`, not a language server. Full search output remains on disk, and the response states when sampling/truncation occurred.

Helpers reduce context only when workers use them. Runner does not claim that clipping its own stdout reader changes Claude's tool history. It does not intercept arbitrary native Bash calls. The helper's `validate` command runs immediately inside the worker; the independent post-session validation queue controls Runner's own checks.

## Usage and activity artifacts

New run records use schema version 2. They retain all token categories, observed assistant-message counts, phase timestamps, setup and validation reports, repair sessions and usage. `api_requests` is null: message counts and Claude's `num_turns` are not authoritative request counts. First context means the first observed assistant response's input plus cache reads/writes, not a direct measurement of an untouched startup prompt.

`telemetry.jsonl` is an append-only event stream. `assistant_usage` events are upserts keyed by `(session_id, message_id)`; duplicate/partial messages merge usage fields and tool IDs. Do not sum every line. Final session totals take precedence when present, with a reconciliation delta against observed messages. Interrupted sessions use the deduplicated observed totals. Repair sessions are fresh and their usage is added, not substituted. Initialization events record discovered tools, MCP servers, skills/plugins and version when the installed CLI emits them; absent fields remain unknown.

`nonCached()` is a neutral legacy metric (input + output + cache writes), used by existing `Agent tokens` fields and `daily_token_cap` to preserve their semantics. It makes no claim about subscription limits. Dashboard and ticket totals include cache reads and all attempts. Model/complexity comparisons include model failures and repairs, but exclude setup and worktree failures (including classified historical checkout errors). Those preparation failures remain visible in history and do not consume a model retry. Cost is the CLI's API-equivalent estimate; it is unknown if any session lacks a cost. Existing run histories remain readable.

Click **View agent** on an active worker or **Activity** on a recent run to see readable prompts, assistant text and tool activity, raw stream JSON, setup/validation logs and tracked-file diffs. Active transcripts refresh without model calls. Artifact pages are bounded to 64 KB; use Load more for long files. The readable view uses message cards with paragraphs, headings, lists and inline identifiers. Fenced and indented code blocks show a language/line-count summary and start collapsed. Tool calls and results also start collapsed. Expanding details is preserved when additional transcript pages arrive. All transcript text is escaped before the renderer adds its own formatting; agent-authored HTML is never interpreted. Raw view remains available. Historical runs retain their final diff after worktree cleanup; status logs list untracked files. Transcript capture starts with this version; older histories have no retroactive transcripts.

Artifacts live in `artifacts/<run-id>/` beside the run history and survive worktree cleanup. They include task prompts and full tool output, so they have the same sensitivity as the source workspace and may be included in your data backup. There is no automatic retention deletion in this update. Artifact APIs only read files within the selected run directory and reject path traversal and escaping symlinks. Live diff requests run read-only Git commands and write their output into that run's artifacts.

## Token efficiency

Every turn re-reads the whole conversation from cache, so a run's cache reads are roughly its context size times its turns. In the first HH runs they were 95% of all tokens. Three things keep context small:

- **Project-only sessions** (`session.project_only`, on by default; the **Worker sessions** checkbox in Settings). Workers load BanKan as their only MCP server (four of its tools: `get_ticket`, `update_ticket`, `add_comment`, `create_ticket`), the repo's own settings, skills, agents and hooks, and the tools in `session.tools`. Your personal connectors, skills, plugins and hooks stay out, except hooks matched by `session.keep_user_hooks` (RTK's output condenser by default). Measured on a one-turn HH session: 48k tokens of context with everything loaded, 25k project-only. Each run writes the MCP config it used to its artifacts as `worker-mcp.json`.
- **Bash output limit** (`session.bash_max_output`, 10,000 characters by default; also in Settings). Longer command output is saved to a file and the agent sees a short preview with the path, so it reads only what it needs instead of keeping a 20 KB `cat` in every later turn. `null` uses Claude Code's default.
- **Prompt rules.** Workers find before they read (`grep -n`, then a line range), batch lookups, and run only the checks for packages they touched, in the foreground; the Runner validates dependents afterwards.

A project or component can override any `session` key in its workflow, e.g. `"agent_profile": { "session": { "project_only": false } }` to give its workers your full setup, or `{ "tools": [...] }` for a different tool list.

**Worktrees beside the repo.** By default worktrees go in `~/.bankan/worktrees`. Set a project's **Worktrees** to *Beside the repo* (`"worktrees": "beside"` in `config.json`) to put them in a `.worktrees` folder next to the repo instead. They then sit at the repo's own depth, so paths its docs give relative to it, such as `../../housemate-finder/docs`, still resolve and agents don't spend turns hunting for them. HH uses this.

**Project side.** What a repo's own instructions tell agents to read and run matters as much. Point skills at sections, not whole docs (`grep -n '^#'` for headings), and let checks in Runner runs cover only the touched packages; a run can tell it's under the Runner because `BANKAN_RUN_PACKET` is set.

## Startup tuning and compaction experiments

Fresh sessions remain the default, including repairs; only the focused failure report, changed-file summary and final implementation handoff are passed to repair. Project-only sessions (above) are the default profile; use `agent_profile.extra_args` for anything further, e.g. a tested explicit MCP configuration. Essential repository instructions remain available. Resume/continue/fork/session-id and bare mode are rejected because they can inherit history or discard required project configuration/authentication. Audit the recorded initialization and first-response context before changing profiles.

Automatic compaction interventions and selective tool-result clearing are not enabled. Compaction events are recorded when emitted. Compare comparable tickets by model and complexity, counting every attempt, failure and repair; the dashboard exposes total tokens per success and average initial context/growth. Validate changes on a fixture or pilot project before applying a different profile broadly. No model workers are created for polling, status relays, dependency waiting or validation queues.

## Preparation and failure reporting

Checkouts and setup use a single preparation queue across projects. Preparation also shares the repository's validation resource, so installing dependencies and copying generated files do not compete with its independent checks. Queued jobs retain their lease and can be cancelled. Their run deadline includes queue time; setup timeouts start only when the command starts.

`runner:failed` remains the retry gate. A separate `runner:worktree-failed`, `runner:setup-failed`, `runner:validation-failed`, `runner:agent-failed` or `runner:infrastructure-failed` label explains the cause. Infrastructure, setup, checkout and validation failures never escalate models. Removing `runner:failed` permits a fresh attempt; the next outcome replaces stale cause labels. Successful and no-change outcomes clear failure labels. The run record stores `failure_phase`, `failure_kind` and `failure_label`; timeouts name their configured duration.

The pnpm setup script copies generated SST files to a temporary directory using isolated copy-on-write clones on macOS, with a portable copy fallback. It publishes the directory only after a complete copy and records a completion marker. An interrupted directory without that marker is replaced on the next setup. Installs limit child and network concurrency. `check-affected.sh` runs affected lint and tests one package at a time, with at most two Vitest workers and explicit 15-second test / 30-second hook timeouts. Assertions remain enforced.

## Safe Runner updates

Use `node scripts/update-runner.mjs --source /path/to/new/plugins/runner` for routine updates. It snapshots the candidate code, runs its regression tests, verifies file hashes and requests a drain through `/api/update`. New starts pause; existing workers finish with the code and helper scripts in their current release. When the last worker finishes, the Runner atomically selects the new release and exits. Bankan's existing supervisor starts it again. The new process verifies the snapshot, completes startup while paused, then restores the prior pause state. No second scheduler runs concurrently.

Snapshots live under `.releases/`; personal config and run data remain outside them. The previous verified release stays available. A candidate that fails before completing startup automatically rolls back on the supervisor's next attempt. Runtime release, update phase and process ID are available in the Runner state API. Code snapshots must not be edited in place; stage another release instead. A direct Bankan plugin restart or OS shutdown remains a forceful operation and may stop agents; routine updates should use the guarded command.


### Agent activity and ticket pane

Opening an agent shows that run's elapsed time, turns/messages, token breakdown, estimated cost, validation, repairs, context and commits above the transcript. Active statistics refresh every three seconds; missing legacy statistics display as unknown. Ticket links and the agent's Open ticket action open the full Bankan ticket editor over the Runner, including edits, comments and related tickets, without navigating away.

The ticket pane reuses `web/src/components/TicketPanel.tsx`. Build it with `npm --prefix web run build:runner-ticket`; the source-checkout updater also builds it before staging. The generated `plugins/runner/ticket-ui` assets travel inside the verified Runner release, so the daemon binary need not be replaced for plugin UI updates.
