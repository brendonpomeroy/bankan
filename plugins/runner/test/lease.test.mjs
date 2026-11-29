import { test } from "node:test";
import assert from "node:assert/strict";
import { keepLease } from "../lib/lease.mjs";

const project = { statuses: [{ name: "Todo", category: "unstarted" }, { name: "In Progress", category: "started" }, { name: "Done", category: "completed" }] };
const err = (status, message = "boom") => Object.assign(new Error(message), { status });
const wait = ms => new Promise(r => setTimeout(r, ms));
const make = (api, opts = {}) => {
  const lost = [];
  const lease = keepLease({ api, ticketId: "AB-1", project, leaseSeconds: 60, onLost: w => lost.push(w), intervalMs: 20, retryMs: 5, ...opts });
  return { lease, lost };
};

test("a failed heartbeat is retried quickly instead of waiting a full interval", async () => {
  let calls = 0;
  const { lease, lost } = make({ heartbeat: async () => { if (++calls < 4) throw err(0, "unreachable"); }, ticket: async () => assert.fail("not asked") }, { intervalMs: 500 });
  await wait(600);
  lease.stop();
  assert.ok(calls >= 4, `only ${calls} calls`);
  assert.equal(lease.state.failures, 0);
  assert.deepEqual(lost, []);
});

test("a lost claim on a ticket that went back to Todo ends the run once", async () => {
  const { lease, lost } = make({ heartbeat: async () => { throw err(409); }, ticket: async () => ({ status: "Todo" }) });
  await wait(100);
  assert.deepEqual(lost, ["ticket moved to Todo"]);
  lease.stop();
});

test("a deleted ticket ends the run", async () => {
  const { lease, lost } = make({ heartbeat: async () => { throw err(404); }, ticket: async () => { throw err(404); } });
  await wait(60);
  assert.deepEqual(lost, ["ticket moved to deleted"]);
  lease.stop();
});

test("a lost claim on a ticket still in a started status lets the run carry on", async () => {
  const { lease, lost } = make({ heartbeat: async () => { throw err(409); }, ticket: async () => ({ status: "In Progress" }) });
  await wait(100);
  assert.deepEqual(lost, []);
  lease.stop();
});

test("not being able to read the ticket after a lost claim is not treated as the ticket being gone", async () => {
  let reads = 0;
  const { lease, lost } = make({ heartbeat: async () => { throw err(409); }, ticket: async () => { if (++reads < 3) throw err(0, "unreachable"); return { status: "In Progress" }; } });
  await wait(150);
  assert.ok(reads >= 3);
  assert.deepEqual(lost, []);
  lease.stop();
});
