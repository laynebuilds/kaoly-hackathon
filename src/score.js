// Proof on Brévane's own history: replay every past job that has an invoice
// through the billing rules and compare with what was really invoiced.
import { db, jobContext, listOpenPlannedJobs } from "./data.js";
import { computeDraft, auditInvoice, PREVENTIVE_VISITS_PER_YEAR } from "./billing.js";
import { loadCsv, round2 } from "./csv.js";
import { disputesFor, customerDisputeCount } from "./disputes.js";

let cached = null;
let running = null;

const pause = () => new Promise((resolve) => setImmediate(resolve));

function draftFor(ctx, lookups) {
  const rec = ctx.job.recorded || {};
  return computeDraft(ctx, {
    parts: (rec.parts || []).filter((p) => db.catalogue.has(p.ref)),
    durationMin: rec.durationMin ?? null,
    leakCheck: ctx.job.type === "controle_fluide",
    resultat: rec.resultat ?? null,
    quoteNeeded: false,
  }, lookups);
}

async function compute(today) {
  const started = Date.now();
  const lookups = { catalogue: db.catalogue, warrantyMonths: db.warrantyMonths, warrantyExcludedFamilies: db.warrantyExcludedFamilies || [], today };
  const regions = {};
  const over = [];
  const under = [];
  let count = 0;
  let exact = 0;
  let overHt = 0;
  let underHt = 0;
  let i = 0;
  const disputes = { emails: customerDisputeCount(), invoices: 0, overBilled: 0, exact: 0, underBilled: 0 };

  for (const [jobId, invoices] of db.invoicesByJob) {
    if (++i % 400 === 0) await pause();
    const ctx = jobContext(jobId);
    if (!ctx || ctx.job.source !== "history") continue;
    const invoicedHt = round2(invoices.reduce((sum, inv) => sum + (inv.montantHt || 0), 0));
    const draft = draftFor(ctx, lookups);
    const diff = round2(invoicedHt - draft.totalHt);
    const region = (regions[ctx.job.region] ??= { region: ctx.job.region, count: 0, exact: 0 });
    count += 1;
    region.count += 1;
    const disputed = invoices.some((inv) => disputesFor(inv.numero).some((m) => m.fromCustomer));
    if (disputed) { disputes.invoices += 1; if (diff > 0) disputes.overBilled += 1; else if (diff === 0) disputes.exact += 1; else disputes.underBilled += 1; }
    if (diff === 0) {
      exact += 1;
      region.exact += 1;
      continue;
    }
    const row = { disputed, jobId, numero: invoices[0].numero, date: ctx.job.date, clientNom: ctx.client?.nom || ctx.job.clientNom || ctx.job.clientRef, region: ctx.job.region, coverage: ctx.coverage.reason, invoicedHt, dueHt: draft.totalHt, diffHt: Math.abs(diff) };
    if (diff > 0) { overHt += diff; over.push(row); } else { underHt -= diff; under.push(row); }
  }

  // Warranty: parts fitted under manufacturer warranty, against the claims really filed.
  const claimed = new Set(loadCsv("stock/garanties_constructeur.csv").map((r) => `${r.intervention_id}|${r.ref_piece}`));
  const warranty = { eligibleCount: 0, eligibleHt: 0, claimedCount: 0, unclaimedCount: 0, unclaimedHt: 0, openCount: 0, openHt: 0 };
  i = 0;
  for (const jobId of db.partsUsed.keys()) {
    if (++i % 400 === 0) await pause();
    const ctx = jobContext(jobId);
    if (!ctx || !ctx.machine) continue;
    for (const w of draftFor(ctx, lookups).warranty) {
      warranty.eligibleCount += 1;
      warranty.eligibleHt += w.claimHt;
      if (claimed.has(`${jobId}|${w.partRef}`)) { warranty.claimedCount += 1; continue; }
      warranty.unclaimedCount += 1;
      warranty.unclaimedHt += w.claimHt;
      if (w.claimDeadline >= today) { warranty.openCount += 1; warranty.openHt += w.claimHt; }
    }
  }
  for (const k of ["eligibleHt", "unclaimedHt", "openHt"]) warranty[k] = round2(warranty[k]);

  // Preventive visits beyond the contract's yearly allowance, given away for free.
  const extraFlag = (draft) => draft.flags.find((f) => f.code === "extra_preventive");
  const extraRows = [];
  i = 0;
  for (const h of db.history.values()) {
    if (++i % 400 === 0) await pause();
    if (h.type !== "preventive") continue;
    const ctx = jobContext(h.id);
    if (!ctx) continue;
    const flag = extraFlag(draftFor(ctx, lookups));
    if (!flag) continue;
    const formule = ctx.coverage.formule ?? ctx.contract?.formule ?? null;
    extraRows.push({
      jobId: ctx.job.id,
      date: ctx.job.date,
      clientNom: ctx.client?.nom || ctx.job.clientNom,
      clientRef: ctx.job.clientRef,
      region: ctx.job.region,
      contractId: ctx.contract?.id ?? null,
      formule,
      prixAnnuelHt: Number.isFinite(ctx.contract?.prixAnnuelHt) ? ctx.contract.prixAnnuelHt : null,
      visitNumber: (ctx.preventive?.done.length ?? 0) + 1,
      allowed: PREVENTIVE_VISITS_PER_YEAR[formule] ?? null,
      yearStart: ctx.preventive?.yearStart ?? null,
      yearEnd: ctx.preventive?.yearEnd ?? null,
      doneBefore: ctx.preventive?.done ?? [],
      amountHt: flag.amountHt,
      invoiced: (ctx.invoices || []).length > 0,
    });
  }
  extraRows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const byFormule = { Essentiel: 0, Confort: 0, Premium: 0 };
  for (const r of extraRows) if (r.formule in byFormule) byFormule[r.formule] += 1;
  const planned = { count: 0, totalHt: 0 };
  for (const j of listOpenPlannedJobs()) {
    if (j.type !== "preventive") continue;
    const ctx = jobContext(j.id);
    if (!ctx) continue;
    const flag = extraFlag(computeDraft(ctx, { durationMin: 60, parts: [], resultat: "resolu" }, lookups));
    if (!flag) continue;
    planned.count += 1;
    planned.totalHt += flag.amountHt;
  }
  planned.totalHt = round2(planned.totalHt);
  const extraPreventive = {
    count: extraRows.length,
    clients: new Set(extraRows.map((r) => r.clientRef)).size,
    totalHt: round2(extraRows.reduce((s, r) => s + r.amountHt, 0)),
    invoicedCount: extraRows.filter((r) => r.invoiced).length,
    byFormule,
    planned,
    rows: extraRows,
  };

  const top = (rows) => rows.sort((a, b) => Number(b.disputed) - Number(a.disputed) || (a.date < b.date ? 1 : -1)).slice(0, 25);
  const withReason = (rows) => rows.map((row) => {
    const ctx = jobContext(row.jobId);
    const audit = auditInvoice(ctx, draftFor(ctx, lookups), row.invoicedHt);
    return { ...row, reason: audit.flag?.detail || null };
  });

  return {
    computedAt: new Date().toISOString(),
    today,
    ms: Date.now() - started,
    invoices: {
      count,
      exact,
      exactPct: count ? round2((exact / count) * 100) : 0,
      over: { count: over.length, totalHt: round2(overHt) },
      under: { count: under.length, totalHt: round2(underHt) },
    },
    byRegion: Object.values(regions).map((r) => ({ ...r, exactPct: r.count ? round2((r.exact / r.count) * 100) : 0 })),
    warranty,
    disputes,
    examples: { over: withReason(top(over)), under: top(under) },
    extraPreventive,
  };
}

/** Full score, computed once per day and kept in memory. */
export function getScore(today) {
  if (cached && cached.today === today) return Promise.resolve(cached);
  if (!running) {
    running = compute(today).then((result) => { cached = result; running = null; return result; }, (err) => { running = null; throw err; });
  }
  return running;
}
