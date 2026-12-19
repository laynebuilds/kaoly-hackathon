// "Parle, c'est facturé" : one small server.
// Voice or text note -> extraction (AI) -> billing rules (plain code) -> office approval.
import express from "express";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { store } from "./src/store.js";
import { euro, frDate, round2 } from "./src/csv.js";
import { assignPartIds, billingParts, mergePatchedParts } from "./src/parts.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const startedAt = new Date().toISOString();

// Feature modules load independently so one broken module never takes the site down.
const mods = {};
const modErrors = {};
for (const name of ["data", "billing", "ai", "extras", "score", "translate", "disputes"]) {
  try {
    mods[name] = await import(`./src/${name}.js`);
  } catch (err) {
    mods[name] = null;
    modErrors[name] = String(err?.message || err);
    console.error(`[boot] module ${name} unavailable: ${modErrors[name]}`);
  }
}

const today = () => new Date().toISOString().slice(0, 10);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function need(name) {
  if (!mods[name]) throw new HttpError(503, `Module ${name} indisponible pour le moment.`);
  return mods[name];
}

// Wraps an async handler so every failure becomes a French JSON error.
const h = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    const status = err.status || (/(cl[ée]|key|api)/i.test(String(err.message)) && /manqu|missing/i.test(String(err.message)) ? 503 : 500);
    if (status >= 500) console.error(`[error] ${req.method} ${req.path}: ${err.stack || err}`);
    res.status(status).json({ error: err.message || "Erreur interne." });
  }
};

function lookups() {
  const { db } = need("data");
  return {
    catalogue: db.catalogue,
    warrantyMonths: db.warrantyMonths,
    warrantyExcludedFamilies: db.warrantyExcludedFamilies || [],
    today: today(),
  };
}

function machineLabel(machine) {
  if (!machine) return null;
  return [machine.type, machine.marque, machine.modele].filter(Boolean).join(" ");
}

function billingInput(extraction) {
  return {
    // Every part goes to the rules: one without a catalogue reference is reported, never dropped.
    parts: billingParts(extraction.parts),
    durationMin: extraction.durationMin ?? null,
    leakCheck: Boolean(extraction.leakCheck),
    resultat: extraction.resultat ?? null,
    quoteNeeded: Boolean(extraction.quoteNeeded),
  };
}

function smsPreview(ctx, draft) {
  const who = ctx.client?.nom || ctx.job.clientNom || "votre établissement";
  return `Brévane Froid & Cuisine : intervention terminée chez ${who} le ${frDate(ctx.job.date)}. Montant ${euro(draft.totalTtc)} TTC (${euro(draft.totalHt)} HT). Répondez OK pour confirmer la facture.`;
}

function computeFor(ctx, extraction) {
  const { computeDraft } = need("billing");
  const draft = computeDraft(ctx, billingInput(extraction), lookups());
  draft.audit = null;
  return draft;
}

// Turns the technician's words into structured data, then prices it with the rules.
async function analyse(jobId, text) {
  const { jobContext, db } = need("data");
  const ai = need("ai");
  const ctx = jobContext(jobId);
  if (!ctx) throw new HttpError(404, `Intervention ${jobId} introuvable.`);
  const clean = String(text || "").trim();
  if (!clean) throw new HttpError(400, "La note est vide.");
  const hint = {
    machine: ctx.machine ? { type: ctx.machine.type, marque: ctx.machine.marque, modele: ctx.machine.modele } : null,
    pieceAttendue: ctx.job.pieceAttendue || null,
    jobType: ctx.job.type,
  };
  const raw = await ai.extractNote(clean, hint);
  // Each part gets a stable id (P1, P2...) so an office pick or dismissal names the exact part.
  const parts = assignPartIds(ai.matchParts(raw.parts || [], {
    machine: ctx.machine,
    pieceAttendue: ctx.job.pieceAttendue || null,
    catalogue: db.catalogue,
    noteText: clean, // a reference written in the note wins over the wording
  }));
  const extraction = {
    parts,
    durationMin: raw.durationMin ?? null,
    resultat: raw.resultat ?? null,
    remarks: raw.remarks || "",
    quoteNeeded: Boolean(raw.quoteNeeded),
    leakCheck: Boolean(raw.leakCheck),
    returnNeeded: Boolean(raw.returnNeeded),
    uncertain: raw.uncertain || [],
  };
  const draft = computeFor(ctx, extraction);
  return { ctx, extraction, draft, text: clean };
}

// Speech to text. Without a local speech key, the audio goes to the front door that holds one.
async function transcribeAudio(buffer, mime, language = "fr") {
  const ai = need("ai");
  if (ai.sttProvider && !ai.sttProvider() && process.env.STT_PROXY_URL) {
    const upstream = await fetch(`${process.env.STT_PROXY_URL}?lang=${language}`, { method: "POST", headers: { "content-type": mime }, body: buffer });
    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok || !data.text) throw new HttpError(upstream.status >= 400 ? upstream.status : 502, data.error || "Transcription impossible pour le moment.");
    return data.text;
  }
  return (await ai.transcribe(buffer, mime, language)).text;
}

// Recorded technician voice notes used as demo shortcuts. Each one is tied to a
// real planned job and goes through the same pipeline as a live recording.
const DEMO_NOTES = [
  { id: "note1", jobId: "PLAN-2026-0073", file: "note1_pompe.m4a", title: "Machine à glaçons : pompe remplacée", example: "Pompe remplacée, une heure dix, essais OK" },
  { id: "note2", jobId: "PLAN-2026-0166", file: "note2_compresseur.m4a", title: "Chambre froide négative : compresseur, R404A", example: "Compresseur mort, j'ai posé un compresseur neuf, même marque, deux heures. C'est du R404A, faudra prévoir autre chose." },
  { id: "note3", jobId: "PLAN-2026-0185", file: "note3_four.m4a", title: "Four : carte à commander, devis pour un neuf", example: "Carte électronique HS, pièce à commander, je reviendrai. Four en fin de vie, faudrait un devis pour un neuf." },
  { id: "note4", jobId: "PLAN-2026-0189", file: "note4_kevin.m4a", title: "Frigo de cuisine : note brouillonne", example: "Joint de porte changé, circuit regonflé, une demi-heure." },
];

// A note example written for this very job: its expected part, its machine,
// its kind of visit. Shown greyed in the technician's text box.
function noteExample(ctx) {
  const demo = DEMO_NOTES.find((n) => n.jobId === ctx.job.id);
  if (demo) return `Ex. : ${demo.example}`;
  const machine = (ctx.machine?.type || "machine").toLowerCase();
  const part = ctx.job.pieceAttendue ? mods.data?.db.catalogue.get(ctx.job.pieceAttendue) : null;
  // "Pompe de vidange Glacéo 107" -> "pompe de vidange"
  const lowerFirst = (t) => t.charAt(0).toLowerCase() + t.slice(1);
  const partName = part ? lowerFirst(part.libelle.replace(part.marque, "").replace(/\(.*?\)/g, "").replace(/\d+/g, "").replace(/\s+/g, " ").trim()) : null;
  if (ctx.job.type === "preventive") return `Ex. : Visite préventive ${machine} faite, nettoyage et contrôles, une heure, rien à signaler`;
  if (part?.famille === "FLUID") return "Ex. : Recharge de fluide faite, un kilo et demi, une heure, contrôle d'étanchéité fait";
  if (partName) return `Ex. : Remplacement ${partName} fait, une heure dix, essais OK`;
  if (ctx.job.isReturn) return `Ex. : Retour sur ${machine}, panne résolue, trois quarts d'heure, essais OK`;
  // A first call-out: the usual part for this kind of machine.
  const usual = /lave-vaisselle/.test(machine) ? "pompe de vidange remplacée"
    : /four|plaque/.test(machine) ? "résistance remplacée"
    : /hotte/.test(machine) ? "moteur d'extraction remplacé"
    : /glaçons/.test(machine) ? "électrovanne remplacée"
    : "ventilateur évaporateur remplacé";
  return `Ex. : ${machine.charAt(0).toUpperCase()}${machine.slice(1)} en panne, ${usual}, une heure, essais OK`;
}

const demoPath = (note) => path.join(ROOT, "public", "demo", note.file);
const demoNotes = () => DEMO_NOTES.filter((n) => fs.existsSync(demoPath(n)) && mods.data?.getJob(n.jobId));

// Drafts the offer texts for the sales flags in the background; the office screen polls and shows them when ready.
function draftOffers(submission) {
  const ai = mods.ai;
  if (!ai?.draftText) return;
  const ctx = submission.context;
  const base = {
    client: ctx.client?.nom || ctx.job.clientNom,
    ville: ctx.client?.ville || null,
    agence: ctx.job.agence,
    equipement: machineLabel(ctx.machine),
    dateIntervention: frDate(ctx.job.date),
  };
  const kinds = { no_contract: "contract_offer", fgas_due: "fgas_offer", r404a: "replacement_quote" };
  const titles = { no_contract: "Proposition de contrat", fgas_due: "Contrôle d'étanchéité", r404a: "Remplacement (fluide R404A)" };
  for (const flag of submission.draft.flags || []) {
    const kind = kinds[flag.code];
    if (!kind || submission.offers.some((o) => o.code === flag.code)) continue;
    ai.draftText({ kind, facts: { ...base, constat: flag.detail, montantHt: flag.amountHt ?? null, situationContrat: ctx.coverage.reason, fluide: ctx.machine?.fluide || null, chargeKg: ctx.machine?.chargeKg ?? null, dernierControle: ctx.machine?.dernierControle ? frDate(ctx.machine.dernierControle) : null } })
      .then((text) => {
        if (!submission.offers.some((o) => o.code === flag.code)) submission.offers.push({ code: flag.code, title: titles[flag.code], text });
      })
      .catch((err) => console.error(`[offers] ${flag.code}: ${err.message}`));
  }
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "2mb" }));

// The site has no login, so every call that costs money (AI or speech) is
// capped per visitor and per day, and in total.
const AI_PATHS = /^\/api\/(transcribe|ocr|translate|demo-notes\/[^/]+\/run|jobs\/[^/]+\/(preview|submit)|renewals\/[^/]+\/draft|quotes\/draft|payments\/[^/]+\/(reminder|handoff))$/;
const IP_DAILY_LIMIT = Number(process.env.IP_DAILY_LIMIT) || 1500;
const GLOBAL_DAILY_LIMIT = Number(process.env.GLOBAL_DAILY_LIMIT) || 8000;
const usage = { day: today(), total: 0, perIp: new Map() };
app.use((req, res, next) => {
  if (req.method !== "POST" || !AI_PATHS.test(req.path)) return next();
  if (usage.day !== today()) Object.assign(usage, { day: today(), total: 0, perIp: new Map() });
  const ip = req.ip || "inconnu";
  const n = (usage.perIp.get(ip) || 0) + 1;
  usage.perIp.set(ip, n);
  usage.total += 1;
  if (n > IP_DAILY_LIMIT || usage.total > GLOBAL_DAILY_LIMIT) {
    return res.status(429).json({ error: "Limite quotidienne de la démonstration atteinte. Réessayez demain, merci." });
  }
  next();
});

app.get("/health", (req, res) => {
  const stats = mods.data?.db?.stats || null;
  res.json({
    ok: true,
    startedAt,
    modules: Object.fromEntries(Object.keys(mods).map((k) => [k, Boolean(mods[k])])),
    moduleErrors: modErrors,
    data: stats,
    keys: { anthropic: Boolean(process.env.ANTHROPIC_API_KEY), stt: Boolean(process.env.ELEVENLABS_API_KEY) },
  });
});

// ---- Technician side -------------------------------------------------------

app.get("/api/jobs", h((req, res) => {
  const { listOpenPlannedJobs, db } = need("data");
  const submitted = store.submittedJobIds();
  const all = listOpenPlannedJobs(); // return visits already done in the history are left out
  const dates = [...new Set(all.map((j) => j.date))].sort();
  const techs = [...new Set(all.map((j) => j.technicien).filter(Boolean))].sort();
  const jobs = all
    .filter((j) => (!req.query.date || j.date === req.query.date) && (!req.query.tech || j.technicien === req.query.tech))
    .map((j) => ({
      id: j.id,
      date: j.date,
      creneau: j.creneau,
      agence: j.agence,
      region: j.region,
      clientNom: j.clientNom,
      type: j.type,
      isReturn: j.isReturn,
      priorite: j.priorite,
      technicien: j.technicien,
      machineLabel: machineLabel(db.machines.get(j.equipementId || j.machineId || "")) || null,
      pieceAttendue: j.pieceAttendue || null,
      notes: j.notes || null,
      submitted: submitted.has(j.id),
    }))
    .sort((a, b) => `${a.date} ${a.creneau}`.localeCompare(`${b.date} ${b.creneau}`));
  res.json({ dates, techs, jobs, returnsAlreadyDone: db.stats?.returnsAlreadyDone ?? 0 });
}));

app.get("/api/jobs/:id", h((req, res) => {
  const ctx = need("data").jobContext(req.params.id);
  if (!ctx) throw new HttpError(404, `Intervention ${req.params.id} introuvable.`);
  res.json({ context: { ...ctx, noteExample: noteExample(ctx) } });
}));

app.post("/api/transcribe", express.raw({ type: () => true, limit: "25mb" }), h(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "Aucun enregistrement reçu.");
  const mime = (req.headers["content-type"] || "audio/webm").split(";")[0];
  res.json({ text: await transcribeAudio(req.body, mime, req.query.lang === "en" ? "en" : "fr") });
}));

app.post("/api/ocr", express.raw({ type: () => true, limit: "15mb" }), h(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "Aucune photo reçue.");
  const mime = (req.headers["content-type"] || "image/jpeg").split(";")[0];
  const { text } = await need("ai").ocrSheet(req.body, mime);
  res.json({ text });
}));

app.post("/api/jobs/:id/preview", h(async (req, res) => {
  const { extraction, draft } = await analyse(req.params.id, req.body?.text);
  res.json({ extraction, draft });
}));

async function submitNote(jobId, noteText, source) {
  const { ctx, extraction, draft, text } = await analyse(jobId, noteText);
  const submission = store.addSubmission({
    jobId: ctx.job.id,
    source: ["voice", "text", "photo"].includes(source) ? source : "text",
    text,
    status: "pending",
    approvedAt: null,
    replay: false,
    context: ctx,
    extraction,
    draft,
    offers: [],
    sms: smsPreview(ctx, draft),
  });
  draftOffers(submission);
  return submission;
}

app.post("/api/jobs/:id/submit", h(async (req, res) => {
  res.json({ submission: await submitNote(req.params.id, req.body?.text, req.body?.source) });
}));

app.get("/api/demo-notes", h((req, res) => {
  res.json({ notes: demoNotes().map((n) => {
    const job = mods.data.getJob(n.jobId);
    return { id: n.id, jobId: n.jobId, title: n.title, audioUrl: `/demo/${n.file}`, audioType: "audio/mp4", clientNom: job.clientNom, date: job.date };
  }), planning: { openJobs: mods.data.listOpenPlannedJobs().length, returnsAlreadyDone: mods.data.db.stats?.returnsAlreadyDone ?? 0 } });
}));

// Runs a recorded voice note end to end: speech to text, extraction, rules, office queue.
app.post("/api/demo-notes/:id/run", h(async (req, res) => {
  const note = demoNotes().find((n) => n.id === req.params.id);
  if (!note) throw new HttpError(404, "Note de démonstration introuvable.");
  const text = await transcribeAudio(fs.readFileSync(demoPath(note)), "audio/mp4");
  res.json({ text, submission: await submitNote(note.jobId, text, "voice") });
}));

// ---- Office side -----------------------------------------------------------

app.get("/api/queue", h((req, res) => {
  res.json({ submissions: store.listSubmissions(), counter: store.counter() });
}));

function getSubmission(sid) {
  const s = store.submissions.get(sid);
  if (!s) throw new HttpError(404, "Dossier introuvable.");
  return s;
}

app.get("/api/submissions/:sid", h((req, res) => {
  res.json({ submission: getSubmission(req.params.sid) });
}));

app.patch("/api/submissions/:sid", h((req, res) => {
  const s = getSubmission(req.params.sid);
  if (s.status === "approved") throw new HttpError(409, "Dossier déjà approuvé : il n'est plus modifiable.");
  const { db } = need("data");
  const body = req.body || {};
  if (body.durationMin !== undefined) {
    const n = body.durationMin === null || body.durationMin === "" ? null : Number(body.durationMin);
    if (n !== null && (!Number.isFinite(n) || n < 0 || n > 1440)) throw new HttpError(400, "Durée invalide.");
    s.extraction.durationMin = n;
    s.extraction.uncertain = (s.extraction.uncertain || []).filter((f) => !/dur/i.test(f));
  }
  if (Array.isArray(body.parts) || Array.isArray(body.dismiss)) {
    // Matched parts come from the edit; parts still to confirm stay until picked or dismissed.
    const payload = Array.isArray(body.parts)
      ? body.parts
      : (s.extraction.parts || []).filter((p) => p.ref).map((p) => ({ id: p.id, ref: p.ref, qty: p.qty }));
    s.extraction.parts = mergePatchedParts(s.extraction.parts, payload, db.catalogue, body.dismiss);
  }
  if (body.leakCheck !== undefined) s.extraction.leakCheck = Boolean(body.leakCheck);
  const audit = s.draft?.audit;
  s.draft = computeFor(s.context, s.extraction);
  if (audit) s.draft.audit = { ...need("billing").auditInvoice(s.context, s.draft, audit.invoicedHt), complaints: audit.complaints || [] };
  s.sms = smsPreview(s.context, s.draft);
  draftOffers(s);
  res.json({ submission: s });
}));

app.post("/api/submissions/:sid/approve", h((req, res) => {
  const s = getSubmission(req.params.sid);
  if (s.status !== "approved") {
    s.status = "approved";
    s.approvedAt = new Date().toISOString();
  }
  res.json({ submission: s, counter: store.counter() });
}));

// Re-runs the rules on a job from the history and compares with what was really invoiced.
app.post("/api/replay/:interventionId", h((req, res) => {
  const { jobContext } = need("data");
  const { auditInvoice } = need("billing");
  const ctx = jobContext(req.params.interventionId);
  if (!ctx || ctx.job.source !== "history") throw new HttpError(404, `Intervention passée ${req.params.interventionId} introuvable.`);
  const rec = ctx.job.recorded || {};
  const { db } = need("data");
  const parts = assignPartIds((rec.parts || []).map((p) => {
    const part = db.catalogue.get(p.ref);
    return { description: part?.libelle || p.ref, qty: p.qty || 1, ref: part ? p.ref : null, libelle: part?.libelle || null, prixVenteHt: part?.prixVenteHt ?? null, toConfirm: !part, candidates: [] };
  }));
  const extraction = {
    parts,
    durationMin: rec.durationMin ?? null,
    resultat: rec.resultat ?? null,
    remarks: rec.compteRendu || "",
    quoteNeeded: rec.resultat === "devis_a_faire",
    leakCheck: ctx.job.type === "controle_fluide",
    returnNeeded: rec.resultat === "piece_a_commander",
    uncertain: [],
  };
  const draft = computeFor(ctx, extraction);
  const invoicedHt = round2((ctx.invoices || []).reduce((sum, inv) => sum + (inv.montantHt || 0), 0));
  draft.audit = auditInvoice(ctx, draft, invoicedHt);
  // What the customer wrote about this invoice at the time, from the mailbox export.
  draft.audit.complaints = (ctx.invoices || []).flatMap((inv) => mods.disputes?.disputesFor(inv.numero) || []);
  if (draft.audit?.flag && !draft.flags.some((f) => f.code === "over_billing")) draft.flags.unshift(draft.audit.flag);
  const submission = store.addSubmission({
    jobId: ctx.job.id,
    source: "text",
    text: rec.compteRendu || "",
    status: "pending",
    approvedAt: null,
    replay: true,
    context: ctx,
    extraction,
    draft,
    offers: [],
    sms: smsPreview(ctx, draft),
  });
  res.json({ submission });
}));

const fold = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

app.get("/api/catalogue", h((req, res) => {
  const { db } = need("data");
  const words = fold(req.query.q).split(/\s+/).filter(Boolean);
  const marque = fold(req.query.marque);
  const out = [];
  for (const p of db.catalogue.values()) {
    const hay = fold(`${p.ref} ${p.libelle} ${p.famille} ${p.marque}`);
    if (!words.every((w) => hay.includes(w))) continue;
    out.push(p);
  }
  out.sort((a, b) => Number(fold(b.marque) === marque) - Number(fold(a.marque) === marque) || a.ref.localeCompare(b.ref));
  res.json({ parts: out.slice(0, 30).map((p) => ({ ref: p.ref, libelle: p.libelle, famille: p.famille, marque: p.marque, prixVenteHt: p.prixVenteHt })) });
}));

// Import file for the accounting tools: one row per invoice line, French number format.
app.get("/api/export.csv", h((req, res) => {
  const num = (n) => Number(n || 0).toFixed(2).replace(".", ",");
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = ["numero_piece", "date", "code_client", "client", "ref_bon", "agence", "technicien", "nature", "reference", "libelle", "quantite", "pu_ht", "total_ht", "tva", "total_ttc", "regle"];
  const rows = [header.join(";")];
  let n = 0;
  for (const s of store.listSubmissions().reverse()) {
    if (s.status !== "approved" || s.replay) continue;
    n += 1;
    const piece = `PCF-${s.context.job.date.replace(/-/g, "")}-${String(n).padStart(4, "0")}`;
    for (const line of s.draft.lines) {
      if (!line.billed) continue;
      const tva = round2(line.totalHt * 0.2);
      rows.push([piece, frDate(s.context.job.date), s.context.job.clientRef, s.context.client?.nom || s.context.job.clientNom, s.jobId, s.context.job.agence, s.context.job.technicien, line.kind, line.ref || "", line.label, num(line.qty), num(line.unitHt), num(line.totalHt), num(tva), num(line.totalHt + tva), line.rule].map(cell).join(";"));
    }
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="export_sage_ebp_${today()}.csv"`);
  res.send(`﻿${rows.join("\r\n")}\r\n`);
}));

// English view: the screens are written in French and translated on demand.
app.post("/api/translate", h(async (req, res) => {
  const texts = Array.isArray(req.body?.texts) ? req.body.texts.slice(0, 80).map((t) => String(t).slice(0, 1500)) : [];
  res.json({ translations: await need("translate").translateTexts(texts) });
}));

let memoryGzip = { size: -1, body: null };
app.get("/api/i18n-memory", h((req, res) => {
  const t = need("translate");
  if (memoryGzip.size !== t.memorySize()) memoryGzip = { size: t.memorySize(), body: zlib.gzipSync(JSON.stringify(t.memoryObject())) };
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Cache-Control", "public, max-age=60");
  res.send(memoryGzip.body);
}));

// Proof score: every past invoice replayed through the rules.
app.get("/api/score", h(async (req, res) => {
  res.json(await need("score").getScore(today()));
}));

app.get("/api/outbox", h((req, res) => {
  res.json({ entries: store.outbox.list() });
}));

// ---- Renewals, quotes, late payments ---------------------------------------

if (mods.extras?.createExtrasRouter) {
  const lazyDraft = (args) => need("ai").draftText(args);
  app.use("/api", mods.extras.createExtrasRouter({
    draftText: lazyDraft,
    outbox: store.outbox,
    now: today,
    getQuoteNeeded: () => store.listSubmissions()
      .filter((s) => (s.draft?.flags || []).some((f) => f.code === "quote_needed" || f.code === "r404a"))
      .map((s) => ({
        submissionId: s.id,
        jobId: s.jobId,
        clientNom: s.context.client?.nom || s.context.job.clientNom,
        region: s.context.job.region,
        machine: s.context.machine ? { type: s.context.machine.type, marque: s.context.machine.marque, modele: s.context.machine.modele } : null,
        remarks: s.extraction.remarks || s.text,
      })),
  }));
}

app.use("/api", (req, res) => res.status(404).json({ error: "Adresse inconnue." }));
app.use(express.static(path.join(ROOT, "public"), { extensions: ["html"] }));

const port = Number(process.env.PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`Parle, c'est facturé : http://localhost:${port}`);
  // Warm the proof score in the background so the first visitor does not wait.
  mods.score?.getScore(today()).catch((err) => console.error(`[score] ${err.message}`));
});
