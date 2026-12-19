import test from "node:test";
import assert from "node:assert/strict";

const { db, getJob, jobContext, listPlannedJobs, listOpenPlannedJobs } = await import("../src/data.js");
const { computeDraft, PREVENTIVE_VISITS_PER_YEAR } = await import("../src/billing.js");

const lookups = { catalogue: db.catalogue };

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


test("a preventive visit beyond the contract's yearly allowance is billed at the grid", () => {
  // Le Petit Le Terminus Sud 91: Essentiel (1 visit a year), contract year from 01/06/2026,
  // preventive already done on 14/09/2026 (LY26-4549). The 01/12/2026 visit is a second one.
  const ctx = jobContext("PLAN-2026-0104");
  assert.equal(ctx.coverage.formule, "Essentiel");
  assert.equal(ctx.preventive.yearStart, "2026-06-01");
  assert.equal(ctx.preventive.yearEnd, "2027-05-31");
  assert.deepEqual(ctx.preventive.done, [{ id: "LY26-4549", date: "2026-09-14" }]);

  const draft = computeDraft(ctx, { durationMin: 60, parts: [], resultat: "resolu" }, lookups);
  const travel = draft.lines.find((l) => l.kind === "travel");
  const labour = draft.lines.find((l) => l.kind === "labour");
  assert.equal(travel.totalHt, 69);
  assert.equal(labour.totalHt, 86);
  assert.equal(draft.totalHt, 155);
  assert.match(travel.rule, /LY26-4549/);
  const flag = draft.flags.find((f) => f.code === "extra_preventive");
  assert.ok(flag, "extra preventive flag");
  assert.equal(flag.amountHt, 155);
});

test("a client absent on an extra preventive visit pays nothing", () => {
  const draft = computeDraft(jobContext("PLAN-2026-0104"), { durationMin: 0, parts: [], resultat: "client_absent" }, lookups);
  assert.equal(draft.totalHt, 0);
  assert.equal(draft.flags.some((f) => f.code === "extra_preventive"), false);
});

test("a preventive visit within the allowance stays included", () => {
  const job = listPlannedJobs().find((j) => {
    if (j.type !== "preventive") return false;
    const ctx = jobContext(j.id);
    return ctx.coverage.active && ctx.preventive && ctx.preventive.done.length < PREVENTIVE_VISITS_PER_YEAR[ctx.coverage.formule];
  });
  assert.ok(job, "an included planned preventive exists");
  const draft = computeDraft(jobContext(job.id), { durationMin: 60, parts: [], resultat: "resolu" }, lookups);
  assert.equal(draft.totalHt, 0);
  assert.equal(draft.flags.some((f) => f.code === "extra_preventive"), false);
});

test("history: extra preventive visits that were given away for free are found", () => {
  let extra = 0;
  let uninvoiced = 0;
  for (const h of db.history.values()) {
    if (h.type !== "preventive") continue;
    const ctx = jobContext(h.id);
    const draft = computeDraft(ctx, { durationMin: h.recorded?.durationMin, parts: [], resultat: h.recorded?.resultat }, lookups);
    if (!draft.flags.some((f) => f.code === "extra_preventive")) continue;
    extra++;
    if (!(ctx.invoices || []).length) uninvoiced++;
  }
  console.log(`    extra preventive visits in history: ${extra}, never invoiced: ${uninvoiced}`);
  assert.ok(extra > 0);
});

test("score: extra preventive visits given for free are listed", async () => {
  const { getScore } = await import("../src/score.js");
  const started = Date.now();
  const score = await getScore("2026-12-19");
  console.log(`    getScore took ${Date.now() - started} ms`);
  const x = score.extraPreventive;
  assert.equal(x.count, 86);
  assert.equal(x.clients, 86);
  assert.equal(x.invoicedCount, 0);
  assert.equal(x.rows.length, x.count);
  const sum = x.rows.reduce((s, r) => s + r.amountHt, 0);
  assert.ok(Math.abs(x.totalHt - sum) < 1);
  assert.ok(x.totalHt > 29000);
  for (let k = 1; k < x.rows.length; k++) assert.ok(x.rows[k - 1].date >= x.rows[k].date, "rows sorted by date descending");
  for (const r of x.rows) assert.ok(r.visitNumber > r.allowed, `${r.jobId} visit ${r.visitNumber} > ${r.allowed}`);
  assert.ok(x.planned.count > 0);
});
