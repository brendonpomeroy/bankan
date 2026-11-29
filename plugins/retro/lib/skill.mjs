// Copies the boilerplate skill into a repo, where Claude Code picks it up.

import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url));

export function installSkill(repo, { force = false } = {}) {
  const root = resolve(repo);
  if (!existsSync(root)) throw new Error(`${root} doesn't exist`);
  const target = join(root, ".claude", "skills", "bankan-retro", "SKILL.md");
  if (existsSync(target) && !force) throw new Error(`${target} already exists (it may have project edits). Pass --force to replace it.`);
  mkdirSync(dirname(target), { recursive: true });
  cpSync(SOURCE, target);
  return target;
}
