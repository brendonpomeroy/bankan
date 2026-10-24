import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureInfo, outcomeLabels, correctedRun, commandFailure } from '../lib/failures.mjs';
import { timeoutFor } from '../lib/git.mjs';

test('checkout writes have a long timeout and read-only queries are bounded', () => {
  for (const args of [['worktree','add'], ['reset','--hard'], ['-c','gc.auto=0','checkout','main']]) assert.equal(timeoutFor(args), 900000);
  assert.equal(timeoutFor(['status','--porcelain']), 60000);
});
test('historical setup timeouts and checkout errors are classified without erasing evidence', () => {
  const r = correctedRun({ outcome: 'setup_failed', reason: 'setup failed: SIGTERM', setup: { name:'setup', timed_out:true, timeout_seconds:900 } });
  assert.equal(r.reason, 'setup timed out after 900s'); assert.equal(r.original_reason, 'setup failed: SIGTERM');
  assert.equal(r.failure_kind, 'timeout');
  const g = correctedRun({ outcome:'error', reason:'git failed', phases:[{phase:'worktree'}] });
  assert.equal(g.outcome,'worktree_failed'); assert.equal(g.original_outcome,'error');
  assert.deepEqual(correctedRun(g),g);
  assert.equal(failureInfo({ outcome:'aborted', phases:[{phase:'worktree'}] }).failure_phase,null);
});
test('cause labels are replaced, and success removes obsolete failure gates', () => {
  const old = ['custom','runner:failed','runner:agent-failed'];
  assert.deepEqual(outcomeLabels(old,{outcome:'setup_failed'}),['custom','runner:failed','runner:setup-failed']);
  assert.deepEqual(outcomeLabels(old,{outcome:'success'}),['custom']);
  assert.deepEqual(outcomeLabels(old,{outcome:'returned'}),['custom','runner:needs-you']);
  assert.deepEqual(outcomeLabels(old,{outcome:'aborted'}),old);
  assert.equal(commandFailure({name:'tests',exit_code:1}),'tests failed: exit 1');
});
