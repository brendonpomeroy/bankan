#!/usr/bin/env node
// bankan-runner: turns a BanKan board into an agent work queue.
//
//   runner.mjs serve            run as a BanKan plugin (the daemon starts this)
//   runner.mjs plan [KEY...]    lint the backlog and print the waves it would run
//   runner.mjs play KEY | stop KEY   start or stop taking Todo tickets in a project
//   runner.mjs pause | resume   stop or restart starting new runs everywhere
//   runner.mjs status           what's running and queued

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, delimiter } from "node:path";
import { client } from "./lib/bankan.mjs";
import { baseUrl, dataDir, loadConfig } from "./lib/config.mjs";
import { lint, waves, complexityOf, touchesOf } from "./lib/schedule.mjs";

// The plugin's Node binary has a stable absolute path, while launchd's PATH lacks fnm.
// Make the matching node/npm installation available to setup, validation and workers.
process.env.PATH = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);

const [cmd = "help", ...args] = process.argv.slice(2);
const tty = process.stdout.isTTY;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const [dim, bold, red, yellow, green, cyan] = [c(2), c(1), c(31), c(33), c(32), c(36)];

function linkedProject() {
  let dir = process.cwd();
  for (;;) {
    const f = join(dir, ".bankan");
    if (existsSync(f)) return /^\s*project\s*=\s*"([^"]+)"/m.exec(readFileSync(f, "utf8"))?.[1]?.toUpperCase() ?? null;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

async function serve() {
  const { Runner } = await import("./lib/service.mjs");
  const { serveWeb } = await import("./lib/web.mjs");
  const api = client(baseUrl(), process.env.BANKAN_PLUGIN_TOKEN);
  const runner = new Runner({ api, dataDir: dataDir(), onUpdateReady: () => { server.close(); process.exit(0); } });
  const port = Number(process.env.BANKAN_PLUGIN_PORT || 7788);
  const server = serveWeb(runner, port);
  console.log(`runner page on http://127.0.0.1:${port}, data in ${dataDir()}`);
  const projects = Object.keys(loadConfig().projects);
  console.log(projects.length ? `watching ${projects.join(", ")}` : "no projects in config.json yet: nothing will run");
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log("stopping");
    await runner.stop();
    server.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await runner.start();
}

async function plan() {
  const cfg = loadConfig();
  const keys = args.length ? args.map((a) => a.toUpperCase()) : [linkedProject() ?? Object.keys(cfg.projects)].flat().filter(Boolean);
  if (!keys.length) throw new Error("which project? Pass a key (bankan-runner plan RES) or run it inside a linked repo.");
  const api = client(baseUrl());
  const projects = {};
  const tickets = [];
  for (const k of keys) {
    projects[k] = await api.project(k);
    tickets.push(...(await api.tickets(k)));
  }
  for (const k of keys) if (!cfg.projects[k]) console.log(yellow(`! ${k} isn't in the runner's config.json, so the Runner won't run it.\n`));

  const problems = lint(projects, tickets, cfg);
  if (problems.length) {
    console.log(bold(`Problems (${problems.filter((p) => p.level === "error").length} errors, ${problems.filter((p) => p.level === "warn").length} warnings)`));
    for (const p of problems) console.log(`  ${p.level === "error" ? red("✗") : yellow("!")} ${cyan(p.id.padEnd(8))} ${p.message}`);
    console.log();
  } else console.log(green("✓ No problems found.\n"));

  const { waves: ws } = waves(projects, tickets);
  if (!ws.length) console.log(dim("Nothing in Backlog or Todo."));
  ws.forEach((wave, i) => {
    console.log(bold(`Wave ${i + 1}`) + dim(i === 0 ? "  (blockers done or in flight)" : `  (after wave ${i})`));
    for (const t of wave) {
      const key = t.id.slice(0, t.id.lastIndexOf("-"));
      const todo = projects[key].statuses.find((s) => s.name === t.status)?.category === "unstarted";
      const blockers = tickets.filter((x) => (x.blocks ?? []).includes(t.id)).map((x) => x.id);
      const size = complexityOf(t, cfg) ?? dim(cfg.default_complexity + "?");
      const touches = touchesOf(t, cfg);
      console.log(
        `  ${cyan(t.id.padEnd(8))} ${String(size).padEnd(3)} ${todo ? green("Todo   ") : dim("Backlog")} ${t.title}` +
          (blockers.length ? dim(`  ← ${blockers.join(", ")}`) : "") +
          (touches.length ? dim(`  [${touches.join(", ")}]`) : ""),
      );
    }
  });
  console.log(dim("\nOnly Todo tickets run. Move a wave to Todo to approve it."));
  if (problems.some((p) => p.level === "error")) process.exitCode = 1;
}

async function control(path) {
  const res = await fetch(`${baseUrl()}/plugins/runner/api/${path}`, { method: path === "state" ? "GET" : "POST" }).catch(() => null);
  if (!res || res.status === 502 || res.status === 404) throw new Error(`the Runner isn't reachable through BanKan at ${baseUrl()}/plugins/runner/. Is it installed and is BanKan running?`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

async function status() {
  const s = await control("state");
  const sch = s.schedule ?? {};
  console.log(bold("Runner") + " " + (s.state.paused ? yellow("paused") : sch.hold ? yellow(`holding: ${sch.hold}`) : green("active")));
  const projects = s.projects ?? [];
  console.log(projects.length ? projects.map((p) => `${p.key} ${p.playing ? green("▶ playing") : dim("■ stopped")}`).join("   ") : dim("no projects configured"));
  console.log(bold(`\nRunning (${s.running.length})`));
  for (const r of s.running) console.log(`  ${cyan(r.id.padEnd(8))} ${r.model.padEnd(7)} ${r.turns} turns  ${r.title}`);
  for (const [label, list] of [["Ready", sch.ready], ["Waiting", sch.waiting], ["Needs you", sch.needs_you]]) {
    console.log(bold(`\n${label} (${list?.length ?? 0})`));
    for (const e of list ?? []) console.log(`  ${cyan(e.id.padEnd(8))} ${e.title}${e.reasons?.length ? dim(`  ${e.reasons.join(" · ")}`) : ""}`);
  }
}

const commands = {
  validate: async () => (await import('./lib/helpers.mjs')).helper('validate', args),
  command: async () => (await import('./lib/helpers.mjs')).helper('command', args),
  search: async () => (await import('./lib/helpers.mjs')).helper('search', args),
  'inspect-symbol': async () => (await import('./lib/helpers.mjs')).helper('inspect-symbol', args),
  serve,
  plan,
  status,
  pause: async () => (await control(`pause${args.length ? `?reason=${encodeURIComponent(args.join(" "))}` : ""}`), console.log("Paused. Running agents finish their current ticket.")),
  resume: async () => (await control("resume"), console.log("Resumed.")),
  play: async () => {
    if (!args[0]) throw new Error("which project? bankan-runner play RES");
    await control(`projects/${args[0].toUpperCase()}/play`);
    console.log(`Playing ${args[0].toUpperCase()}: its Todo tickets will run as they become ready.`);
  },
  stop: async () => {
    if (!args[0]) throw new Error("which project? bankan-runner stop RES");
    await control(`projects/${args[0].toUpperCase()}/stop`);
    console.log(`Stopped ${args[0].toUpperCase()}. Running agents finish their current ticket.`);
  },
  help: async () => console.log(readFileSync(realpathSync(new URL(import.meta.url).pathname), "utf8").split("\n").slice(1, 9).join("\n").replace(/^\/\/ ?/gm, "")),
};

(cmd === 'serve' && !process.env.BANKAN_RUNNER_RELEASE
  ? import('./lib/releases.mjs').then(m => m.launchCurrent(serve))
  : (commands[cmd] ?? commands.help)()).catch((e) => {
  console.error(red("✗ ") + e.message);
  process.exit(1);
});
