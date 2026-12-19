// Boots the real server and checks every endpoint the demo depends on
// (no AI calls: nothing here needs a key).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 4890 + (process.pid % 97); // own port per run, so parallel runs never share a server
const base = `http://localhost:${PORT}`;
let child;

const get = async (p) => { const res = await fetch(base + p); return { status: res.status, body: await res.json() }; };
const post = async (p, body) => { const res = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }); return { status: res.status, body: await res.json() }; };

before(async () => {
  child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), ANTHROPIC_API_KEY: "", ELEVENLABS_API_KEY: "", STT_PROXY_URL: "" }, stdio: "ignore" });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + "/health")).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not start");
});
after(() => child?.kill());

test("every module loads", async () => {
  const { body } = await get("/health");
  for (const [name, ok] of Object.entries(body.modules)) assert.equal(ok, true, `module ${name}`);
});

test("job list holds the demo jobs, job page gives a note example", async () => {
  const { body } = await get("/api/jobs");
  const ids = new Set(body.jobs.map((j) => j.id));
  for (const id of ["PLAN-2026-0073", "PLAN-2026-0166", "PLAN-2026-0185", "PLAN-2026-0189"]) assert.ok(ids.has(id), id);
  const job = await get("/api/jobs/PLAN-2026-0073");
  assert.equal(job.body.context.coverage.active, false);
  assert.match(job.body.context.noteExample, /Pompe remplacée/);
});

test("the four recorded voice notes are offered", async () => {
  const { status, body } = await get("/api/demo-notes");
  assert.equal(status, 200);
  assert.equal(body.notes.length, 4);
  assert.equal(body.notes[0].jobId, "PLAN-2026-0073");
});

test("replay LY26-5271 blocks the 86 euro over-billing and shows the customer's email", async () => {
  const { status, body } = await post("/api/replay/LY26-5271");
  assert.equal(status, 200);
  const audit = body.submission.draft.audit;
  assert.equal(audit.invoicedHt, 86);
  assert.equal(audit.dueHt, 0);
  assert.equal(audit.overBilledHt, 86);
  assert.ok(audit.complaints.some((m) => m.id === "M033427"));
  const queue = await get("/api/queue");
  assert.equal(queue.body.counter.recoveredHt, 0, "a replay never adds to the counter");
});

test("catalogue search, export, renewals, quotes, payments, outbox, translation memory answer", async () => {
  assert.ok((await get(`/api/catalogue?q=pompe&marque=${encodeURIComponent("Glacéo")}`)).body.parts.some((p) => p.ref === "POMPE-GLA-107"));
  assert.equal((await fetch(base + "/api/export.csv")).status, 200);
  assert.ok((await get("/api/renewals")).body.contracts.length > 0);
  assert.ok((await get("/api/quotes")).body.unsent.count > 0);
  assert.ok((await get("/api/payments?limit=1")).body.totalUnpaidHt > 0);
  assert.ok(Array.isArray((await get("/api/outbox")).body.entries));
  assert.ok(Object.keys((await get("/api/i18n-memory")).body).length > 1000);
  for (const page of ["/", "/tech.html", "/office.html", "/js/i18n.js"]) assert.equal((await fetch(base + page)).status, 200, page);
});

test("without a key, analysis fails cleanly instead of crashing", async () => {
  const { status, body } = await post("/api/jobs/PLAN-2026-0073/preview", { text: "Pompe remplacée, une heure dix" });
  assert.equal(status, 503);
  assert.ok(body.error);
});
