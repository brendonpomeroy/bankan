#!/usr/bin/env bash
# Avoid multiplying Turbo's package concurrency by Vitest's per-package worker pool.
# Each turbo run holds one shared heavy slot (see heavy.sh) so many agents can validate at once
# without running more than HEAVY_SLOTS memory-hungry jobs together.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
bash "$here/heavy.sh" bash "$here/pnpm-worktree.sh" run pnpm turbo run lint --affected --concurrency=1
bash "$here/heavy.sh" bash "$here/pnpm-worktree.sh" run pnpm turbo run test --affected --concurrency=1 -- --maxWorkers=2 --testTimeout=15000 --hookTimeout=30000
