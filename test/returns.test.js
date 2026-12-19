import test from "node:test";
import assert from "node:assert/strict";

const { db, getJob, listPlannedJobs, listOpenPlannedJobs } = await import("../src/data.js");

test("return visits already done in the history are left out of the open schedule", () => {
  const open = new Set(listOpenPlannedJobs().map((j) => j.id));

  // Compressor COMP-KAL-114 was fitted on 26/11 (INT-IDF-2026-18135); the 01/12 return is a wasted trip.
  const done = getJob("PLAN-2026-0008");
  assert.equal(done.alreadyDoneBy, "INT-IDF-2026-18135");
  assert.equal(done.alreadyDoneOn, "2026-11-26");
  assert.equal(open.has("PLAN-2026-0008"), false);

  // Demo job: the Glacéo pump is still awaited, so the return stays on the schedule.
  assert.equal(getJob("PLAN-2026-0073").alreadyDoneBy, undefined);
  assert.equal(open.has("PLAN-2026-0073"), true);

  // Nothing is deleted: the full list and lookups by id still see every planned job.
  assert.equal(listPlannedJobs().length, 190);
  assert.equal(open.size, 190 - db.stats.returnsAlreadyDone);
  assert.ok(db.stats.returnsAlreadyDone > 0);
});
