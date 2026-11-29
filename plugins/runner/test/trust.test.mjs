import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trust, untrusted, claudeConfigPath } from "../lib/trust.mjs";

const setup = config => {
  const d = mkdtempSync(join(tmpdir(), "runner-trust-"));
  const repo = join(d, "repo"); mkdirSync(repo);
  const file = join(d, ".claude.json");
  if (config) writeFileSync(file, JSON.stringify(config), { mode: 0o640 });
  return { d, repo, file, real: p => readFileSync(p, "utf8") };
};

test("trusts a folder and leaves every other setting alone", () => {
  const { repo, file } = setup({ theme: "dark", projects: { "/other": { hasTrustDialogAccepted: false, allowedTools: ["x"] } } });
  assert.equal(untrusted([repo], file).length, 1);
  assert.equal(trust([repo], file).length, 1);
  const out = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(out.theme, "dark");
  assert.deepEqual(out.projects["/other"], { hasTrustDialogAccepted: false, allowedTools: ["x"] });
  assert.equal(Object.values(out.projects).filter(p => p.hasTrustDialogAccepted).length, 1);
  assert.equal(untrusted([repo], file).length, 0);
  assert.equal(statSync(file).mode & 0o777, 0o640);
});

test("keeps what Claude already stored for an entry, and does nothing for a trusted or missing folder", () => {
  const { d, repo, file } = setup({});
  trust([repo], file);
  const key = Object.keys(JSON.parse(readFileSync(file, "utf8")).projects)[0];
  writeFileSync(file, JSON.stringify({ projects: { [key]: { hasTrustDialogAccepted: false, lastCost: 3 } } }));
  trust([repo], file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).projects[key], { hasTrustDialogAccepted: true, lastCost: 3 });
  assert.deepEqual(trust([repo], file), []);
  assert.deepEqual(trust([join(d, "gone")], file), []);
});

test("creates the file when Claude hasn't written one yet", () => {
  const { repo, file } = setup(null);
  assert.equal(trust([repo], file).length, 1);
  assert.equal(untrusted([repo], file).length, 0);
});

test("CLAUDE_CONFIG_DIR moves the config file", () => {
  assert.equal(claudeConfigPath({ CLAUDE_CONFIG_DIR: "/x" }), "/x/.claude.json");
});
