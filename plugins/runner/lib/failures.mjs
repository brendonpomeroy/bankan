// Stable failure categories, shared by new runs and evidence-based historical reconciliation.
export const CAUSE_LABELS = ['worktree', 'setup', 'validation', 'agent', 'infrastructure'].map(p => `runner:${p}-failed`);
export function commandFailure(report, seconds) {
  const name = report.name ?? 'command';
  if (report.timed_out) return `${name} timed out after ${seconds ?? report.timeout_seconds ?? Math.round(report.duration_ms / 1000)}s`;
  if (report.aborted) return `${name} canceled`;
  return `${name} failed: ${report.error ?? report.signal ?? `exit ${report.exit_code}`}${report.diagnostics?.failures?.length ? '; ' + report.diagnostics.failures.slice(0, 3).join('; ') : ''}`;
}
export function failureInfo(r) {
  let phase = null, kind = null;
  const last = r.phases?.at(-1)?.phase;
  if (r.outcome === 'worktree_failed' || (r.outcome === 'error' && last === 'worktree')) phase = 'worktree';
  else if (r.outcome === 'setup_failed') phase = 'setup';
  else if (r.outcome === 'validation_failed') phase = 'validation';
  else if (r.outcome === 'failed') phase = 'agent';
  else if (r.outcome === 'error') phase = 'infrastructure';
  if (phase === 'setup' && r.setup?.timed_out) kind = 'timeout';
  else if (phase === 'validation' && r.validation?.checks?.some(c => c.timed_out)) kind = 'timeout';
  else if (phase && /error_max_turns|turn limit/i.test(r.reason ?? '')) kind = 'turn_limit';
  else if (phase && /timed out|timeout/i.test(r.reason ?? '')) kind = 'timeout';
  else if (phase) kind = 'failure';
  return { failure_phase: phase, failure_kind: kind, failure_label: phase ? `runner:${phase}-failed` : null };
}
// Preparation fails before a model can attempt the ticket. Recognize legacy
// checkout errors as well as classified records when computing historical stats.
export const PREPARATION_FAILURE_LABELS = ['runner:setup-failed', 'runner:worktree-failed'];
export function isPreparationFailure(r) {
  return ['setup', 'worktree'].includes(failureInfo(r).failure_phase ?? r.failure_phase);
}
export function outcomeLabels(labels, r) {
  const info = failureInfo(r);
  if (info.failure_label) return [...new Set([...labels.filter(l => !CAUSE_LABELS.includes(l) && l !== 'runner:needs-you'), 'runner:failed', info.failure_label])];
  if (['success', 'no_changes', 'blocked', 'returned'].includes(r.outcome)) {
    const next = labels.filter(l => !CAUSE_LABELS.includes(l) && l !== 'runner:failed' && l !== 'runner:needs-you');
    return r.outcome === 'returned' ? [...next, 'runner:needs-you'] : next;
  }
  return labels;
}
export function correctedRun(r) {
  const result = { ...r, ...failureInfo(r) };
  if (result.failure_phase === 'worktree' && r.outcome === 'error') {
    result.original_outcome ??= r.outcome;
    result.outcome = 'worktree_failed';
  }
  if (r.setup?.timed_out && r.outcome === 'setup_failed') {
    result.original_reason ??= r.reason;
    result.reason = commandFailure(r.setup, r.setup.timeout_seconds ?? 900);
  }
  return result;
}
