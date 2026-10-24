#!/usr/bin/env bash
# Deterministic preparation for Bankan worktrees; does not install or restart Bankan.
set -euo pipefail
cd "${1:-$(dirname "$0")/..}"
for tool in node npm cargo rustc git; do
  command -v "$tool" >/dev/null || { echo "Required tool missing: $tool" >&2; exit 1; }
done
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) { console.error("Node.js 22+ required for Runner"); process.exit(1); }'
test -f web/package-lock.json || { echo 'web/package-lock.json is required' >&2; exit 1; }
# Each worktree owns node_modules; npm's download cache is shared normally.
fingerprint="$(node -e 'const fs=require("node:fs"),c=require("node:crypto"); console.log(c.createHash("sha256").update(fs.readFileSync("web/package-lock.json")).update(fs.readFileSync("web/package.json")).update(process.version).digest("hex"))')"
stamp=web/node_modules/.bankan-agent-deps
if test -f "$stamp" && test "$(cat "$stamp")" = "$fingerprint" && npm --prefix web ls --depth=0 >/dev/null 2>&1; then
  echo 'Web dependency state verified; reusing this worktree installation.'
else
  npm --prefix web ci --no-audit --no-fund
  printf '%s\n' "$fingerprint" > "$stamp"
fi
cargo fetch --locked
# Build real assets before rust-embed compiles; avoid shipping build.rs's placeholder.
npm --prefix web run build
echo 'Ready: web dependencies verified, locked Rust dependencies fetched, web assets built.'
echo 'Validation: cargo test --locked; npm --prefix web run typecheck; node --test plugins/runner/test/*.test.mjs'
