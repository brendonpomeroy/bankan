#!/usr/bin/env node
// BanKan Retro: collects agent retrospectives on finished tickets.
//
//   retro.mjs serve                          run as a BanKan plugin (started by the daemon)
//   retro.mjs install-skill [repo] [--force] add the retro skill to a repo (default: current folder)

import { client } from "./lib/bankan.mjs";
import { serve } from "./lib/web.mjs";
import { installSkill } from "./lib/skill.mjs";

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "serve") {
  const { BANKAN_URL, BANKAN_PLUGIN_TOKEN, BANKAN_PLUGIN_PORT, BANKAN_PLUGIN_DATA } = process.env;
  if (!BANKAN_URL || !BANKAN_PLUGIN_PORT || !BANKAN_PLUGIN_DATA) {
    console.error("retro: BANKAN_URL, BANKAN_PLUGIN_PORT and BANKAN_PLUGIN_DATA must be set (BanKan sets them when it starts the plugin)");
    process.exit(2);
  }
  const server = serve({ api: client(BANKAN_URL, BANKAN_PLUGIN_TOKEN), dataDir: BANKAN_PLUGIN_DATA, port: Number(BANKAN_PLUGIN_PORT), claudeDir: process.env.CLAUDE_CONFIG_DIR || undefined });
  console.log(`retro: listening on ${BANKAN_PLUGIN_PORT}`);
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => process.exit(0)));
} else if (cmd === "install-skill") {
  try {
    const target = installSkill(rest.find((a) => !a.startsWith("--")) ?? ".", { force: rest.includes("--force") });
    console.log(`Added ${target}\nEdit it to fit the project, then commit it.`);
  } catch (e) {
    console.error(`retro: ${e.message}`);
    process.exit(1);
  }
} else {
  console.error("usage: retro.mjs serve | install-skill [repo] [--force]");
  process.exit(2);
}
