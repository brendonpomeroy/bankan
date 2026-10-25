#!/usr/bin/env bash
# Prepares and runs commands in a pnpm repo's Runner worktree.
#
#   pnpm-worktree.sh setup             install deps from the shared pnpm store, copy generated files
#   pnpm-worktree.sh run <cmd...>      run a command (validation) under the repo's Node version
#
# The daemon starts the Runner with a bare PATH and its own Node, so both modes pick the
# version from .nvmrc through fnm when it's installed, and run pnpm through corepack, which
# honours package.json's packageManager pin.
set -euo pipefail
mode="${1:?usage: pnpm-worktree.sh setup | run <cmd...>}"
shift

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export CI=1
# One turbo cache per repo, shared by every worktree, so validation reuses earlier builds.
main="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"
export TURBO_CACHE_DIR="${TURBO_CACHE_DIR:-$HOME/.bankan/cache/turbo/$(basename "$main")}"
mkdir -p "$TURBO_CACHE_DIR"

in_node() {
  if test -f .nvmrc && command -v fnm >/dev/null; then
    fnm exec --using="$(tr -d '[:space:]' < .nvmrc)" -- "$@"
  else
    "$@"
  fi
}

case "$mode" in
  setup)
    test -f pnpm-lock.yaml || { echo 'pnpm-lock.yaml is required' >&2; exit 1; }
    if test -f .nvmrc && command -v fnm >/dev/null; then
      fnm install "$(tr -d '[:space:]' < .nvmrc)" >/dev/null
    fi
    in_node node --version
    # Hard links from the shared store: fast, and no network unless the lockfile gained a package.
    # At most two installs at once across all agents (they are short, so the queue is too).
    HEAVY_NAME=install HEAVY_SLOTS=2 in_node bash "$(dirname "$0")/heavy.sh" pnpm install --frozen-lockfile --prefer-offline --child-concurrency=2 --network-concurrency=8
    # Gitignored files that type checking needs and only a deploy tool generates. Copy them from
    # the main checkout rather than regenerating them (that needs cloud credentials).
    copy_stage=''
    trap 'if test -n "$copy_stage"; then rm -rf -- "$copy_stage"; fi' EXIT
    for f in .sst/platform sst-env.d.ts; do
      test -e "$main/$f" || continue
      if test -d "$main/$f"; then
        # Existence alone is insufficient: a killed cp leaves a partial directory.
        if test -f "$f/.bankan-copy-complete"; then continue; fi
        mkdir -p "$(dirname "$f")"
        copy_stage="$(mktemp -d "$(dirname "$f")/.bankan-copy.XXXXXX")"
        echo "Preparing $f from $main (isolated filesystem copy)"
        # APFS clones share disk blocks until changed; never share writable files via hard links.
        if test "$(uname -s)" = Darwin && cp -cR "$main/$f" "$copy_stage/content"; then
          echo "Cloned $f"
        else
          rm -rf -- "$copy_stage/content"
          cp -R "$main/$f" "$copy_stage/content"
        fi
        touch "$copy_stage/content/.bankan-copy-complete"
        # Keep the previous directory until the complete replacement is ready.
        if test -e "$f"; then mv "$f" "$copy_stage/previous"; fi
        if ! mv "$copy_stage/content" "$f"; then
          if test -e "$copy_stage/previous"; then mv "$copy_stage/previous" "$f"; fi
          exit 1
        fi
        rm -rf -- "$copy_stage"
        copy_stage=''
      elif ! test -e "$f"; then
        mkdir -p "$(dirname "$f")"
        cp "$main/$f" "$f"
      fi
      echo "Prepared $f from $main"
    done
    echo "Ready: dependencies installed with $(in_node pnpm --version | tail -1) on Node $(in_node node --version | tail -1)."
    ;;
  run)
    test $# -gt 0 || { echo 'run needs a command' >&2; exit 2; }
    in_node "$@"
    ;;
  *)
    echo "unknown mode: $mode" >&2
    exit 2
    ;;
esac
