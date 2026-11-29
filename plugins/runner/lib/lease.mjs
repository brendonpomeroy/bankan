// Keeps a ticket's claim alive for the length of a run, and ends the run when the claim is really gone.
import { categoryOf } from './schedule.mjs';

/**
 * Heartbeats `ticketId` every `intervalMs`. A failure that says nothing about the claim (BanKan restarting,
 * a timeout) is retried every `retryMs` rather than after a full interval, so a short outage can't let the
 * lease run out and send the ticket back to Todo under a run that is still working.
 *
 * A 409 or 404 means the claim is gone. If the ticket has left the started statuses (moved back, canceled or
 * deleted) the run is over and `onLost(reason)` is called once. If it is still in a started status, a person moved it on
 * (for example to review) and the run carries on. If BanKan can't say where the ticket is, that is retried too.
 * Returns `{ stop, failures }`; `failures` counts consecutive heartbeats that failed to reach BanKan.
 */
export function keepLease({ api, ticketId, project, leaseSeconds, onLost, log = () => {}, intervalMs = Math.max(10, leaseSeconds / 3) * 1000, retryMs = 10_000 }) {
  let timer = null, stopped = false, busy = false;
  const state = { failures: 0 };
  const next = ms => { if (!stopped) timer = setTimeout(beat, ms); };
  async function beat() {
    if (stopped || busy) return;
    busy = true;
    let delay = intervalMs;
    try {
      try { await api.heartbeat(ticketId, leaseSeconds); state.failures = 0; }
      catch (e) {
        if (e.status !== 409 && e.status !== 404) { state.failures++; delay = retryMs; log(`heartbeat for ${ticketId} failed (${state.failures} in a row): ${e.message}`); return; }
        let now;
        try { now = await api.ticket(ticketId); }
        catch (err) {
          if (err.status !== 404) { state.failures++; delay = retryMs; log(`couldn't check ${ticketId} after a lost claim: ${err.message}`); return; }
          now = null;
        }
        const cat = now ? categoryOf(project, now.status) : 'canceled';
        if (cat !== 'started' && cat !== 'completed') { stopped = true; onLost(`ticket moved to ${now?.status ?? 'deleted'}`); }
      }
    } finally { busy = false; if (!stopped) next(delay); }
  }
  next(intervalMs);
  return { state, stop() { stopped = true; clearTimeout(timer); } };
}
