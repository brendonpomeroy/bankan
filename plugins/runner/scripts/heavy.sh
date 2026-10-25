#!/usr/bin/env bash
# Runs a command while holding one of N shared "heavy job" slots, so many agents can stay running
# while only a few memory-hungry jobs (tsc, vitest, installs) run at the same moment.
#
#   heavy.sh <command...>                     one of HEAVY_SLOTS slots (default 2)
#   HEAVY_NAME=install HEAVY_SLOTS=1 heavy.sh pnpm install
#
# Slots are flock files, so the OS releases one the moment its holder exits or is killed: there
# is no stale-lock timeout to tune. Take a slot only around the innermost heavy command, never
# around something that itself calls heavy.sh (a holder waiting on a slot it blocks deadlocks).
set -euo pipefail
test $# -gt 0 || { echo 'usage: heavy.sh <command...>' >&2; exit 2; }
command -v flock >/dev/null || { echo 'heavy.sh: flock not found (brew install flock); running unlocked' >&2; exec "$@"; }
# Already inside a slot (a wrapped script called from a wrapped script): run directly, or a
# holder would wait on a second slot while blocking the others.
if [ -n "${HEAVY_HELD:-}" ]; then exec "$@"; fi
export HEAVY_HELD=1
name="${HEAVY_NAME:-heavy}"
slots="${HEAVY_SLOTS:-2}"
dir="${HEAVY_LOCK_DIR:-$HOME/.bankan/locks}"
mkdir -p "$dir"
start=$SECONDS
while :; do
  for ((i = 0; i < slots; i++)); do
    # -E 99 tells "slot busy" apart from the command's own exit status.
    set +e
    flock -n -E 99 "$dir/$name.$i" "$@"
    rc=$?
    set -e
    if [ "$rc" -ne 99 ]; then exit "$rc"; fi
  done
  waited=$((SECONDS - start))
  if [ $((waited % 30)) -lt 2 ] && [ "$waited" -ge 30 ]; then echo "heavy.sh: waiting for a free $name slot (${waited}s)" >&2; fi
  sleep 1
done
