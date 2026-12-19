// Fills the translation memory (src/i18n-memory.json) ahead of time so the
// English view is instant. Collects the French texts of the screens and of
// the rule engine, then asks the running local server to translate them.
// Usage: start the server with I18N_MEMORY_WRITE=1, then
//   node scripts/build-i18n-memory.mjs http://localhost:3000
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, jobContext, listPlannedJobs } from "../src/data.js";
import { computeDraft, auditInvoice } from "../src/billing.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = process.argv[2] || "http://localhost:3000";

// Same normalisation as public/js/i18n.js.
const NUMBER = /\d+(?:[.,   ]\d+)*/g;
const HAS_WORD = /[A-Za-zÀ-ÖØ-öø-ÿ]{2}/;
const CODE_ONLY = /^[A-Z0-9ÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ][A-Z0-9ÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ .,'&·:_\/-]*$/;
const wanted = (core) => core.length > 1 && core.length <= 1400 && HAS_WORD.test(core) && !CODE_ONLY.test(core);
const templates = new Set();
function add(text) {
  if (text === null || text === undefined) return;
  const core = String(text).trim();
  if (!wanted(core)) return;
  let n = 0;
  templates.add(core.replace(NUMBER, () => `{{${n++}}}`));
}

// 1. Texts written in the screens: string literals and HTML text.
const looksFrenchUi = (s) => /[À-ÖØ-öø-ÿ’']/.test(s) || /^[A-ZÀ-Ö][a-zà-ÿ]/.test(s) || /\s[a-zà-ÿ]{2,}\s/.test(s);
const cssLike = (s) => /^[a-z0-9 _\-.:#\[\]="()>,*%\/]+$/.test(s) && !/[à-ÿ]/.test(s);
const unescape = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\n/g, "\n").replace(/\\(['"`\\])/g, "$1");
function fromJs(file) {
  const src = fs.readFileSync(file, "utf8");
  const re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let s = m[1] ?? m[2] ?? m[3];
    if (!s || s.length > 600) continue;
    s = unescape(s).replace(/\$\{[^}]*\}/g, "0"); // an inserted value is treated as a number
    if (cssLike(s) || !looksFrenchUi(s)) continue;
    for (const part of s.split("\n")) add(part);
  }
}
function fromHtml(file) {
  const src = fs.readFileSync(file, "utf8").replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "");
  for (const m of src.matchAll(/>([^<>]+)</g)) add(m[1].replace(/&amp;/g, "&").replace(/\s+/g, " "));
  for (const m of src.matchAll(/(?:placeholder|title|aria-label)="([^"]+)"/g)) add(m[1]);
  const title = src.match(/<title>([^<]+)<\/title>/); if (title) add(title[1].replace(/&amp;/g, "&"));
}
for (const f of fs.readdirSync(path.join(ROOT, "public/js"))) if (f.endsWith(".js") && f !== "i18n.js") fromJs(path.join(ROOT, "public/js", f));
for (const f of fs.readdirSync(path.join(ROOT, "public"))) if (f.endsWith(".html")) fromHtml(path.join(ROOT, "public", f));
for (const f of ["server.js", "src/extras.js", "src/billing.js", "src/data.js"]) fromJs(path.join(ROOT, f));
const uiCount = templates.size;

// 2. Texts produced by the data and the rule engine, on real jobs.
const lookups = { catalogue: db.catalogue, warrantyMonths: db.warrantyMonths, warrantyExcludedFamilies: db.warrantyExcludedFamilies || [], today: new Date().toISOString().slice(0, 10) };
function collectDraft(draft) {
  for (const l of draft.lines) { add(l.label); add(l.rule); }
  for (const f of draft.flags) { add(f.label); add(f.detail); }
  for (const w of draft.warranty) { add(w.text); add(w.libelle); }
  for (const u of draft.unresolvedParts || []) add(u.reason);
}
function collectCtx(ctx) {
  add(ctx.coverage.reason); add(ctx.job.notes); add(ctx.job.clientNom); add(ctx.client?.nom); add(ctx.client?.segment); add(ctx.client?.ville);
  if (ctx.machine) { add(ctx.machine.type); add(ctx.machine.localisation); add([ctx.machine.type, ctx.machine.marque, ctx.machine.modele].filter(Boolean).join(" ")); add([ctx.machine.marque, ctx.machine.modele].filter(Boolean).join(" ")); }
}
const partsByBrand = new Map();
for (const p of db.catalogue.values()) { add(p.libelle); if (!partsByBrand.has(p.marque)) partsByBrand.set(p.marque, []); partsByBrand.get(p.marque).push(p); }
for (const job of listPlannedJobs()) {
  const ctx = jobContext(job.id);
  if (!ctx) continue;
  collectCtx(ctx);
  const brandParts = (ctx.machine && partsByBrand.get(ctx.machine.marque)) || [];
  const parts = [job.pieceAttendue, brandParts[0]?.ref, brandParts[brandParts.length - 1]?.ref].filter((r) => r && db.catalogue.has(r)).map((ref) => ({ ref, qty: 1 }));
  for (const input of [
    { parts: [], durationMin: 60, leakCheck: false, resultat: "resolu", quoteNeeded: false },
    { parts, durationMin: 70, leakCheck: false, resultat: "resolu", quoteNeeded: true },
    { parts: parts.slice(0, 1), durationMin: null, leakCheck: true, resultat: "piece_a_commander", quoteNeeded: false },
    { parts: [{ ref: "INCONNU-000", qty: 1 }], durationMin: 30, leakCheck: false, resultat: "devis_a_faire", quoteNeeded: false },
  ]) collectDraft(computeDraft(ctx, input, lookups));
}
let replayed = 0;
for (const [jobId, invoices] of db.invoicesByJob) {
  if (++replayed % 12 !== 0) continue; // a wide sample of the history
  const ctx = jobContext(jobId);
  if (!ctx || ctx.job.source !== "history") continue;
  const rec = ctx.job.recorded || {};
  add(ctx.coverage.reason); if (ctx.machine) add(ctx.machine.type);
  const draft = computeDraft(ctx, { parts: (rec.parts || []).filter((p) => db.catalogue.has(p.ref)), durationMin: rec.durationMin ?? null, leakCheck: ctx.job.type === "controle_fluide", resultat: rec.resultat ?? null, quoteNeeded: false }, lookups);
  collectDraft(draft);
}
// Note examples shown in the technician's text box, one per planned job.
for (const job of listPlannedJobs()) {
  const res = await fetch(`${base}/api/jobs/${job.id}`);
  if (res.ok) add((await res.json()).context.noteExample);
}
console.log(`${uiCount} texts from the screens, ${templates.size - uiCount} from data and rules`);

// 3. Translate what the server does not know yet (it writes the memory file).
const all = [...templates];
let done = 0;
async function worker() {
  while (all.length) {
    const batch = all.splice(0, 50);
    const res = await fetch(`${base}/api/translate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ texts: batch }) });
    if (!res.ok) console.log("batch failed", res.status);
    done += batch.length;
    if (done % 500 < 50) console.log(`${done} sent`);
  }
}
await Promise.all([worker(), worker(), worker()]);
const memory = JSON.parse(fs.readFileSync(path.join(ROOT, "src/i18n-memory.json"), "utf8"));
console.log(`memory: ${Object.keys(memory).length} entries`);
