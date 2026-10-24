import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, parseWorktrees, roots, repos } from "../lib/worktrees.mjs";

test("a worktree is only safe when removing it loses nothing", () => {
  const base = { running: false, exists: true, dirty: 0, unmerged: 0, ticketCategory: "unstarted" };
  assert.equal(classify(base), "safe");
  assert.equal(classify({ ...base, running: true, dirty: 3 }), "running");
  assert.equal(classify({ ...base, exists: false }), "missing");
  assert.equal(classify({ ...base, dirty: 2 }), "dirty");
  assert.equal(classify({ ...base, dirty: 2, ticketCategory: "completed" }), "dirty");
  assert.equal(classify({ ...base, unmerged: 1, ticketCategory: "started" }), "unmerged");
  assert.equal(classify({ ...base, unmerged: 1, ticketCategory: null }), "unmerged");
  assert.equal(classify({ ...base, unmerged: 1, ticketCategory: "completed" }), "safe");
  assert.equal(classify({ ...base, unmerged: 1, ticketCategory: "canceled" }), "safe");
});

test("git worktree list --porcelain is parsed", () => {
  const text = "worktree /code/app\nHEAD aaa\nbranch refs/heads/main\n\nworktree /w/hh-1-x\nHEAD bbb\nbranch refs/heads/hh-1-x\nprunable gitdir file points to non-existent location\n\nworktree /w/detached\nHEAD ccc\ndetached\n";
  assert.deepEqual(parseWorktrees(text), [
    { path: "/code/app", head: "aaa", branch: "main" },
    { path: "/w/hh-1-x", head: "bbb", branch: "hh-1-x", prunable: true },
    { path: "/w/detached", head: "ccc", detached: true },
  ]);
});

test("only the Runner's folders are searched: its own and .worktrees beside each repo", () => {
  const cfg = { worktrees: "/runner/wt", projects: { HH: { main: "main", components: { a: "/code/hh/apps", b: "/code/hh/cloud" } }, BAN: { repo: "/code/bankan" } } };
  assert.deepEqual(repos(cfg).map((r) => r.repo), ["/code/hh/apps", "/code/hh/cloud", "/code/bankan"]);
  assert.deepEqual(roots(cfg), ["/runner/wt", "/code/hh/.worktrees", "/code/.worktrees"]);
});

// --- against a real repository -------------------------------------------------
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveWork, deleteMergedBranch, mergedBranches, removeWorktree, listWorktrees } from "../lib/worktrees.mjs";

const sh = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runner-wt-")));
  const repo = join(root, "app");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  sh(repo, "config", "user.email", "t@t"); sh(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-qm", "init");
  const cfg = { worktrees: join(root, "runner"), projects: { RES: { repo, main: "main" } } };
  const add = (branch) => { const wt = join(root, ".worktrees", branch); sh(repo, "worktree", "add", "-q", "-b", branch, wt, "main"); return wt; };
  return { root, repo, cfg, add };
}
const api = { project: async () => ({ statuses: [{ name: "Todo", category: "unstarted" }, { name: "Done", category: "completed" }] }), ticket: async (id) => ({ id, status: "Todo" }) };

test("leftover changes are committed to the run's branch, without the Runner's .bankan copy", async () => {
  const { add } = fixture();
  const wt = add("res-1-x");
  writeFileSync(join(wt, "a.txt"), "changed\n");
  writeFileSync(join(wt, "new.txt"), "new\n");
  writeFileSync(join(wt, ".bankan"), "project = RES\n");
  assert.equal(await saveWork(wt, "RES-1", "run aborted"), 2);
  assert.match(sh(wt, "log", "-1", "--format=%s"), /^RES-1: work in progress, saved by the Runner \(run aborted\)$/);
  assert.equal(sh(wt, "status", "--porcelain"), "?? .bankan");
  assert.equal(await saveWork(wt, "RES-1", "again"), 0);
});

test("a branch is deleted only once main has it", async () => {
  const { repo, add } = fixture();
  const wt = add("res-2-x");
  writeFileSync(join(wt, "b.txt"), "b\n"); sh(wt, "add", "-A"); sh(wt, "commit", "-qm", "RES-2: b");
  sh(repo, "worktree", "remove", wt);
  assert.equal(await deleteMergedBranch(repo, "res-2-x", "main"), false);
  sh(repo, "merge", "-q", "--no-ff", "-m", "merge", "res-2-x");
  assert.equal(await deleteMergedBranch(repo, "res-2-x", "main"), true);
  assert.equal(sh(repo, "branch", "--list", "res-2-x"), "");
  assert.equal(await deleteMergedBranch(repo, "main", "main"), false);
});

test("cleanup lists merged Runner branches, but not ones in use or someone else's", async () => {
  const { repo, cfg, add } = fixture();
  sh(repo, "branch", "res-3-merged"); sh(repo, "branch", "feature-x");
  add("res-4-in-use");
  sh(repo, "checkout", "-q", "-b", "res-5-unmerged"); writeFileSync(join(repo, "c.txt"), "c\n"); sh(repo, "add", "-A"); sh(repo, "commit", "-qm", "c"); sh(repo, "checkout", "-q", "main");
  assert.deepEqual((await mergedBranches(cfg)).map((b) => b.branch), ["res-3-merged"]);
});

test("removing a worktree saves its work, keeps an unmerged branch, and leaves a prefix-named sibling's processes alone", async () => {
  const { repo, cfg, add } = fixture();
  const wt = add("res-6-x"), sibling = add("res-6-x-2");
  writeFileSync(join(wt, "work.txt"), "keep me\n");
  const other = spawn("perl", ["-e", "sleep 30", join(sibling, "marker")], { cwd: sibling, stdio: "ignore" });
  const [w] = (await listWorktrees(cfg, api, new Set(), { sizes: false })).filter((x) => x.path === wt);
  assert.equal(w.kind, "dirty");
  const r = await removeWorktree(w, "main");
  assert.equal(r.saved_files, 1);
  assert.equal(r.branch_deleted, false);
  assert.ok(!existsSync(wt));
  assert.equal(sh(repo, "show", "res-6-x:work.txt"), "keep me");
  assert.equal(other.exitCode, null, "the sibling's process must still be running");
  other.kill();
  await assert.rejects(removeWorktree({ ...w, kind: "running" }, "main"), /in use/);
});

test("leftovers in a worktree the Runner merged aren't saved as work; an abandoned attempt's changes are", () => {
  const base = { running: false, exists: true, dirty: 25, unmerged: 0, ticketCategory: "completed" };
  assert.equal(classify({ ...base, delivered: true }), "safe");
  // Same ticket finished on another branch: this attempt's uncommitted edits are still work.
  assert.equal(classify({ ...base, delivered: false }), "dirty");
  assert.equal(classify({ ...base, delivered: true, unmerged: 2 }), "dirty");
});

test("git commands that write a working tree get a long time limit", async () => {
  const { timeoutFor } = await import("../lib/git.mjs");
  assert.ok(timeoutFor(["worktree", "add", "-b", "x", "/w", "main"]) >= 600_000);
  assert.ok(timeoutFor(["reset", "--hard", "abc"]) >= 600_000);
  assert.ok(timeoutFor(["-c", "user.name=Runner", "commit", "-m", "x"]) >= 600_000);
  assert.ok(timeoutFor(["rev-parse", "HEAD"]) <= 60_000);
});

test("files merely missing from disk aren't work; staged deletions and edits are", async () => {
  const { workIn, missingIn } = await import("../lib/worktrees.mjs");
  const status = [" D infra/api.ts", " D turbo.json", "D  old.ts", " M a.ts", "?? new.ts", "?? .bankan"].join("\n");
  assert.deepEqual(workIn(status), ["D  old.ts", " M a.ts", "?? new.ts"]);
  assert.equal(missingIn(status).length, 2);
});

test("saving work leaves out files a cut-short checkout left missing", async () => {
  const { add } = fixture();
  const wt = add("res-7-x");
  writeFileSync(join(wt, "b.txt"), "b\n"); sh(wt, "add", "-A"); sh(wt, "commit", "-qm", "b");
  execFileSync("rm", [join(wt, "a.txt")]);
  assert.equal(await saveWork(wt, "RES-7", "test"), 0);
  writeFileSync(join(wt, "c.txt"), "c\n");
  assert.equal(await saveWork(wt, "RES-7", "test"), 1);
  assert.equal(sh(wt, "show", "--name-status", "--format=", "HEAD"), "A\tc.txt");
  assert.equal(sh(wt, "ls-tree", "--name-only", "HEAD", "a.txt"), "a.txt");
});


test("neighboring developer worktrees are excluded from Runner recovery and cleanup", async () => {
  const f=fixture();f.add('res-1-runner');const other=f.add('codex-review');
  writeFileSync(join(other,'a.txt'),'developer change\n');
  const items=await listWorktrees(f.cfg,api,new Set(),{sizes:false});
  assert.deepEqual(items.map(w=>w.ticket),['RES-1']);
  assert.equal(sh(other,'status','--porcelain'),'M a.txt');
});

test("automatic saving refuses an unfinished merge and preserves its index", async () => {
  const f=fixture(),wt=f.add('res-1-runner');
  writeFileSync(join(wt,'a.txt'),'branch\n');sh(wt,'add','.');sh(wt,'commit','-qm','branch work');
  writeFileSync(join(f.repo,'a.txt'),'main\n');sh(f.repo,'add','.');sh(f.repo,'commit','-qm','main work');
  assert.throws(()=>sh(wt,'merge','main'));
  const before=sh(wt,'rev-parse','HEAD'), index=sh(wt,'ls-files','--unmerged');
  await assert.rejects(saveWork(wt,'RES-1','restart'),/automatic saving refused/);
  assert.equal(sh(wt,'rev-parse','HEAD'),before);assert.equal(sh(wt,'ls-files','--unmerged'),index);
});
