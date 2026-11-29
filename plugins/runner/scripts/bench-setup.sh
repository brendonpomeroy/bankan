#!/usr/bin/env bash
# Times two ways of giving a fresh Runner worktree its dependencies, on the repo you point it at:
#
#   install   pnpm install --frozen-lockfile --prefer-offline   (what pnpm-worktree.sh setup does today)
#   clone     APFS-clone every node_modules directory from the main checkout (cp -cR), then check the links
#
#   bench-setup.sh <repo> [install|clone|both]     (default: both)
#
# It makes a throwaway detached worktree per method under $TMPDIR and removes it afterwards. Run it on a
# quiet machine: concurrent installs are the very contention this is meant to avoid measuring.
set -euo pipefail
repo="$(cd "${1:?usage: bench-setup.sh <repo> [install|clone|both]}" && pwd)"
which_="${2:-both}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1

in_node() {
  if test -f .nvmrc && command -v fnm >/dev/null; then fnm exec --using="$(tr -d '[:space:]' < .nvmrc)" -- "$@"; else "$@"; fi
}
now() { perl -MTime::HiRes=time -e 'printf "%.1f\n", time'; }

work="$(mktemp -d "${TMPDIR:-/tmp}/bankan-bench.XXXXXX")"
cleanup() {
  for d in "$work"/*/; do git -C "$repo" worktree remove --force "$d" 2>/dev/null || true; done
  git -C "$repo" worktree prune
  rm -rf -- "$work"
}
trap cleanup EXIT

fresh() { git -C "$repo" worktree add --detach "$work/$1" HEAD >/dev/null 2>&1; }

# Fails if a cloned dependency tree has dangling links or cannot run the repo's own tooling.
verify() {
  local broken
  broken="$(find node_modules -maxdepth 2 -type l ! -exec test -e {} \; -print 2>/dev/null | head -3)"
  if test -n "$broken"; then echo "broken links: $broken" >&2; return 1; fi
  in_node pnpm exec tsc --version >/dev/null
}

run_install() {
  fresh install; cd "$work/install"
  local t0 t1; t0="$(now)"
  in_node pnpm install --frozen-lockfile --prefer-offline --child-concurrency=2 --network-concurrency=8 >"$work/install.log" 2>&1
  t1="$(now)"; verify
  printf 'install  %6.1fs\n' "$(echo "$t1 - $t0" | bc)"
}

run_clone() {
  fresh clone; cd "$work/clone"
  test -d "$repo/node_modules" || { echo "main checkout has no node_modules to clone" >&2; return 1; }
  local t0 t1 n=0; t0="$(now)"
  # Every workspace project's node_modules, but not the ones nested inside another node_modules.
  while IFS= read -r d; do
    mkdir -p "$(dirname "$d")"; cp -cR "$repo/$d" "$d"; n=$((n + 1))
  done < <(cd "$repo" && find . -name node_modules -type d -prune -not -path '*/node_modules/*' -not -path './.sst/*' | sed 's|^\./||')
  t1="$(now)"; verify
  printf 'clone    %6.1fs  (%d node_modules directories)\n' "$(echo "$t1 - $t0" | bc)" "$n"
}

case "$which_" in
  install) run_install ;;
  clone) run_clone ;;
  both) run_clone; run_install ;;
  *) echo "unknown method: $which_" >&2; exit 2 ;;
esac
