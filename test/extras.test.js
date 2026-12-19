// Extras router: renewals, quotes, late payments.
// Mounted on a throwaway express app (port 4871) with stubbed writer and outbox.
// Prints the real numbers the data gives for 2026-12-19.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createExtrasRouter } from "../src/extras.js";
import { euro } from "../src/csv.js";

const PORT = 4871;
const BASE = `http://127.0.0.1:${PORT}/api`;
const TODAY = "2026-12-19";

const sent = [];        // the stub outbox
const calls = [];       // every draftText call
let failWriter = false;

const outbox = {
  add(entry) {
    const full = { id: `ENV-${sent.length + 1}`, createdAt: new Date().toISOString(), ...entry };
    sent.push(full);
    return full;
  },
  list: () => [...sent].reverse(),
};

async function draftText({ kind, facts }) {
  calls.push({ kind, facts });
  if (failWriter) throw new Error("panne simulée");
  return `[${kind}] ${JSON.stringify(facts)}`;
}

const needed = [
  { submissionId: "SUB-test-1", jobId: "PLAN-2026-0073", clientNom: "Cuisine centrale EHPAD Les Tilleuls II 41", machine: { type: "Machine à glaçons", marque: "Glacéo", modele: "GLA-MÀ896" }, remarks: "Machine en fin de vie, devis de remplacement à faire" },
  { submissionId: "SUB-test-2", jobId: "INT-IDF-2026-18302", clientNom: "Client IDF", machine: null, remarks: "" },
];

let server;
before(async () => {
  const app = express();
  app.use("/api", createExtrasRouter({ draftText, outbox, getQuoteNeeded: () => needed, now: () => TODAY }));
  await new Promise((resolve) => { server = app.listen(PORT, "127.0.0.1", resolve); });
});
after(() => new Promise((resolve) => server.close(resolve)));

const get = async (path) => {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.json() };
};
const post = async (path, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const say = (...args) => console.log("   ", ...args);

test("GET /renewals: contracts due within 60 days, with the year's visits", async () => {
  const { status, body } = await get("/renewals?days=60");
  assert.equal(status, 200);
  assert.equal(body.today, TODAY);
  assert.equal(body.days, 60);
  assert.equal(body.stats.count, body.contracts.length);
  assert.ok(body.contracts.length > 0);

  const first = body.contracts[0];
  assert.deepEqual(Object.keys(first).sort(), [
    "clientNom", "clientRef", "contratId", "dateDebut", "daysLeft", "formule", "letter", "machineCount", "nbEquipements",
    "nextAnniversary", "prixAnnuelHt", "reconduction", "status", "ville", "visitsThisYear",
  ]);
  let previous = -1;
  let total = 0;
  for (const c of body.contracts) {
    assert.ok(c.daysLeft >= 0 && c.daysLeft <= 60, `${c.contratId} daysLeft ${c.daysLeft}`);
    assert.ok(c.daysLeft >= previous, "sorted by daysLeft");
    previous = c.daysLeft;
    assert.equal(c.nextAnniversary.slice(5), c.dateDebut.slice(5));
    assert.ok(c.nextAnniversary >= TODAY);
    assert.equal(c.status, "todo");
    assert.equal(c.letter, null);
    assert.ok(c.clientNom && c.clientNom !== c.clientRef, `client name resolved for ${c.clientRef}`);
    for (const v of c.visitsThisYear) {
      assert.ok(v.date > "2025-12-19" && v.date <= TODAY, `visit ${v.id} dated ${v.date}`);
      assert.deepEqual(Object.keys(v).sort(), ["date", "id", "resultat", "resume", "type"]);
    }
    total += c.prixAnnuelHt;
  }
  assert.equal(body.stats.totalHt, Math.round(total * 100) / 100);

  const banner = body.stats.banner;
  assert.ok(banner.dueBeforeMarch.count > 0 && banner.dueBeforeMarch.totalHt > 0);
  const withVisits = body.contracts.filter((c) => c.visitsThisYear.length).length;
  const expresse = body.contracts.filter((c) => c.reconduction === "expresse");

  say(`RENEWALS, 60 days from ${TODAY}: ${body.stats.count} contracts, ${euro(body.stats.totalHt)} HT`);
  say(`  of which expresse (end unless signed): ${expresse.length}, ${euro(expresse.reduce((s, c) => s + c.prixAnnuelHt, 0))}`);
  say(`  with at least one visit in the last 12 months: ${withVisits}`);
  say(`BANNER due before ${banner.dueBeforeMarch.before}: ${banner.dueBeforeMarch.count} contracts, ${euro(banner.dueBeforeMarch.totalHt)} HT`);
  say(`  expresse ${banner.dueBeforeMarch.expresse.count} / ${euro(banner.dueBeforeMarch.expresse.totalHt)}, tacite ${banner.dueBeforeMarch.tacite.count} / ${euro(banner.dueBeforeMarch.tacite.totalHt)}`);
  say(`  expresse season ${banner.expresseSeason.from} to ${banner.expresseSeason.to}: ${banner.expresseSeason.count} contracts, ${euro(banner.expresseSeason.totalHt)} HT`);
  say(`  first row: ${first.contratId} ${first.clientNom} (${first.ville}) ${first.formule} ${euro(first.prixAnnuelHt)} anniversary ${first.nextAnniversary} J-${first.daysLeft}, ${first.visitsThisYear.length} visits, ${first.machineCount} machines`);
});

test("GET /renewals honours ?days and ?today, rejects a bad date", async () => {
  const short = await get("/renewals?days=10");
  const long = await get("/renewals?days=60");
  assert.ok(short.body.stats.count < long.body.stats.count);
  const other = await get("/renewals?days=60&today=2026-06-15");
  assert.equal(other.body.today, "2026-06-15");
  assert.notEqual(other.body.stats.count, long.body.stats.count);
  assert.ok(other.body.contracts.every((c) => c.nextAnniversary >= "2026-06-15"));
  const bad = await get("/renewals?today=19/12/2026");
  assert.equal(bad.status, 400);
  assert.ok(bad.body.error);
});

test("POST /renewals/:id/draft then approve: real facts, one outbox entry", async () => {
  const list = (await get("/renewals?days=60")).body.contracts;
  const target = list.find((c) => c.reconduction === "expresse" && c.visitsThisYear.length > 0) || list[0];
  const tacite = list.find((c) => c.reconduction === "tacite");

  const before = calls.length;
  const drafted = await post(`/renewals/${target.contratId}/draft`);
  assert.equal(drafted.status, 200);
  assert.equal(typeof drafted.body.letter, "string");
  const { kind, facts } = calls[before];
  assert.equal(kind, "renewal_letter");
  assert.equal(facts.contrat.numero, target.contratId);
  assert.equal(facts.contrat.formule, target.formule);
  assert.equal(facts.contrat.prixAnnuelHt, euro(target.prixAnnuelHt));
  assert.equal(facts.client.nom, target.clientNom);
  assert.equal(facts.machines.nombreRattacheesAuContrat, target.machineCount);
  assert.equal(facts.visitesDes12DerniersMois.nombre, target.visitsThisYear.length);
  if (target.reconduction === "expresse") {
    assert.equal(facts.reconduction.type, "expresse");
    assert.match(facts.reconduction.regle, /prend fin/);
  }
  assert.ok(Object.keys(facts.prestationsDeLaFormule).length >= 5, "formula terms parsed from the contract terms file");

  const afterDraft = (await get("/renewals?days=60")).body.contracts.find((c) => c.contratId === target.contratId);
  assert.equal(afterDraft.status, "drafted");
  assert.equal(afterDraft.letter, drafted.body.letter);

  const outboxBefore = sent.length;
  const approved = await post(`/renewals/${target.contratId}/approve`, { letter: `${drafted.body.letter}\nCordialement` });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.ok, true);
  assert.equal(sent.length, outboxBefore + 1);
  assert.equal(approved.body.entry.kind, "renewal_letter");
  assert.equal(approved.body.entry.ref, target.contratId);
  assert.equal(approved.body.entry.amountHt, target.prixAnnuelHt);
  assert.match(approved.body.entry.body, /Cordialement$/);
  const afterApprove = (await get("/renewals?days=60")).body.contracts.find((c) => c.contratId === target.contratId);
  assert.equal(afterApprove.status, "approved");

  if (tacite) {
    const n = calls.length;
    await post(`/renewals/${tacite.contratId}/draft`);
    assert.equal(calls[n].facts.reconduction.type, "tacite");
  }

  assert.equal((await post("/renewals/CT-NOPE-0000/draft")).status, 404);
  assert.equal((await post("/renewals/CT-IDF-0001/draft")).status, 409); // "échu non renouvelé"
  const untouched = list.find((c) => c.contratId !== target.contratId && c.contratId !== tacite?.contratId);
  assert.equal((await post(`/renewals/${untouched.contratId}/approve`, {})).status, 400);

  say(`RENEWAL LETTER for ${target.contratId} (${target.clientNom}), facts sent to the writer:`);
  say(`  ${JSON.stringify({ contrat: facts.contrat, reconduction: facts.reconduction, visites: { nombre: facts.visitesDes12DerniersMois.nombre, parType: facts.visitesDes12DerniersMois.parType } })}`);
  say(`  outbox subject: ${approved.body.entry.subject}`);
});

test("writer failure gives 502 with a French error and no outbox entry", async () => {
  const list = (await get("/renewals?days=60")).body.contracts;
  const target = list.find((c) => c.status === "todo");
  const outboxBefore = sent.length;
  failWriter = true;
  try {
    const res = await post(`/renewals/${target.contratId}/draft`);
    assert.equal(res.status, 502);
    assert.match(res.body.error, /rédaction automatique a échoué/);
    const pay = (await get("/payments?limit=1")).body.invoices[0];
    const reminder = await post(`/payments/${pay.numero}/reminder`);
    assert.equal(reminder.status, 502);
    assert.ok(reminder.body.error);
    const quote = await post("/quotes/draft", { submissionId: "SUB-test-1" });
    assert.equal(quote.status, 502);
  } finally {
    failWriter = false;
  }
  assert.equal(sent.length, outboxBefore);
  const still = (await get("/renewals?days=60")).body.contracts.find((c) => c.contratId === target.contratId);
  assert.equal(still.status, "todo");
});

test("GET /quotes: unsent quotes with total, needed list", async () => {
  const { status, body } = await get("/quotes");
  assert.equal(status, 200);
  assert.equal(body.unsent.count, body.unsent.items.length);
  assert.ok(body.unsent.count > 0);
  const total = body.unsent.items.reduce((s, i) => s + i.montantHt, 0);
  assert.equal(body.unsent.totalHt, Math.round(total * 100) / 100);
  for (const i of body.unsent.items) {
    assert.equal(i.sent, false);
    assert.ok(i.ageDays >= 0);
    assert.ok(i.clientNom && i.clientNom !== i.clientRef);
  }
  assert.equal(body.needed.length, 2);
  assert.deepEqual(Object.keys(body.needed[0]).sort(), ["clientNom", "draft", "jobId", "machine", "remarks", "submissionId"]);
  assert.equal(body.needed[0].draft, null);
  const ages = body.unsent.items.map((i) => i.ageDays);
  say(`QUOTES unsent (statut a_envoyer): ${body.unsent.count} quotes, ${euro(body.unsent.totalHt)} HT, waiting ${Math.min(...ages)} to ${Math.max(...ages)} days`);
  const o = body.unsent.items[0];
  say(`  oldest: ${o.devisId} ${o.clientNom} "${o.objet}" ${euro(o.montantHt)} asked ${o.dateDemande} (${o.ageDays} days)`);
});

test("POST /quotes/draft: replacement quote facts priced from catalogue and rate card", async () => {
  const before = calls.length;
  const res = await post("/quotes/draft", { submissionId: "SUB-test-1" });
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.draft, "string");
  const { kind, facts } = calls[before];
  assert.equal(kind, "replacement_quote");
  assert.equal(facts.emetteur.agence, "Vénissieux");
  assert.equal(facts.installation.tauxHoraireHt, euro(86));
  assert.equal(facts.deposeAncienneMachine.montantHt, euro(86));
  assert.equal(facts.deplacement.montantHt, euro(69));
  assert.ok(facts.equivalentActuel.composants.length >= 3);
  for (const part of facts.equivalentActuel.composants) assert.match(part.ref, /-GLA-/);
  assert.equal((await get("/quotes")).body.needed[0].draft, res.body.draft);

  // Machine not given by the caller: found through the job in the equipment file, IDF rates.
  const n = calls.length;
  const second = await post("/quotes/draft", { submissionId: "SUB-test-2" });
  assert.equal(second.status, 200);
  assert.equal(calls[n].facts.installation.tauxHoraireHt, euro(92));
  assert.equal(calls[n].facts.deplacement.montantHt, euro(79));
  assert.ok(calls[n].facts.machineARemplacer.marque);

  assert.equal((await post("/quotes/draft", { submissionId: "SUB-unknown" })).status, 404);
  assert.equal((await post("/quotes/draft", {})).status, 400);

  say(`REPLACEMENT QUOTE for PLAN-2026-0073 (${facts.machineARemplacer.type} ${facts.machineARemplacer.marque}):`);
  for (const part of facts.equivalentActuel.composants) say(`  ${part.ref} ${part.libelle}: ${part.prixHt}`);
  say(`  components ${facts.equivalentActuel.sousTotalHt}, install ${facts.installation.heures} h x ${facts.installation.tauxHoraireHt} = ${facts.installation.montantHt} (${facts.installation.base})`);
  say(`  removal ${facts.deposeAncienneMachine.montantHt}, travel ${facts.deplacement.montantHt}, TOTAL ${facts.totalEstimeHt} HT`);
  say(`  comparable accepted quotes: ${JSON.stringify(facts.devisComparablesAcceptes)}`);
  const f2 = calls[n].facts;
  say(`  second (machine looked up, IDF): ${f2.machineARemplacer.type} ${f2.machineARemplacer.marque} ${f2.machineARemplacer.modele}, TOTAL ${f2.totalEstimeHt} HT`);
});

test("POST /quotes/send-batch: outbox only, marks quotes sent", async () => {
  const start = (await get("/quotes")).body.unsent;
  const two = start.items.slice(0, 2).map((i) => i.devisId);
  const outboxBefore = sent.length;

  const partial = await post("/quotes/send-batch", { devisIds: two });
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.body, { ok: true, count: 2, totalHt: Math.round((start.items[0].montantHt + start.items[1].montantHt) * 100) / 100 });
  assert.equal(sent.length, outboxBefore + 2);
  assert.equal(sent.at(-1).kind, "quote_send");

  const again = await post("/quotes/send-batch", { devisIds: two });
  assert.equal(again.status, 400);
  assert.equal((await post("/quotes/send-batch", { devisIds: "DV26-01439" })).status, 400);

  const rest = await post("/quotes/send-batch");
  assert.equal(rest.status, 200);
  assert.equal(rest.body.count, start.count - 2);
  assert.equal(sent.length, outboxBefore + start.count);
  assert.equal(Math.round((partial.body.totalHt + rest.body.totalHt) * 100) / 100, start.totalHt);

  const end = (await get("/quotes")).body.unsent;
  assert.equal(end.count, 0);
  assert.equal(end.totalHt, 0);
  assert.equal(end.sentCount, start.count);
  assert.ok(end.items.every((i) => i.sent === true));
  const empty = await post("/quotes/send-batch", {});
  assert.deepEqual(empty.body, { ok: true, count: 0, totalHt: 0 });
  say(`SEND BATCH: ${partial.body.count} + ${rest.body.count} quotes logged to the outbox (${euro(start.totalHt)}), nothing sent`);
});

test("GET /payments: unpaid invoices by age bucket, both finance files", async () => {
  const { status, body } = await get("/payments?limit=10000");
  assert.equal(status, 200);
  assert.equal(body.today, TODAY);
  assert.deepEqual(body.buckets.map((b) => b.key), ["0-30", "31-60", "61-90", "91-180", "180+"]);
  assert.equal(body.invoices.length, body.buckets.reduce((s, b) => s + b.count, 0));
  const sumHt = body.buckets.reduce((s, b) => s + b.totalHt, 0);
  assert.ok(Math.abs(sumHt - body.totalUnpaidHt) < 0.05);

  const limits = { "0-30": [1, 30], "31-60": [31, 60], "61-90": [61, 90], "91-180": [91, 180], "180+": [181, Infinity] };
  let previous = Infinity;
  for (const inv of body.invoices) {
    assert.ok(inv.daysLate >= 1, `${inv.numero} is late`);
    assert.ok(inv.echeance < TODAY);
    assert.ok(inv.daysLate <= previous, "sorted by daysLate desc");
    previous = inv.daysLate;
    const [lo, hi] = limits[inv.bucket];
    assert.ok(inv.daysLate >= lo && inv.daysLate <= hi, `${inv.numero} ${inv.daysLate} days in ${inv.bucket}`);
    assert.ok(inv.montantHt > 0 && inv.montantTtc >= inv.montantHt);
    assert.ok(inv.clientNom, `client name for ${inv.numero}`);
  }
  const regions = new Set(body.invoices.map((i) => i.region));
  assert.deepEqual([...regions].sort(), ["IDF", "LYON"]);
  // No Lyon date read in the wrong century: the oldest invoice in the exports is from December 2024.
  assert.ok(body.invoices.every((i) => i.echeance >= "2024-12-01"), "due dates parsed in the right year");

  const byDefault = await get("/payments");
  assert.equal(byDefault.body.invoices.length, 100);
  const one = await get("/payments?bucket=31-60&limit=5");
  assert.ok(one.body.invoices.length <= 5 && one.body.invoices.every((i) => i.bucket === "31-60"));
  assert.equal((await get("/payments?bucket=nope")).status, 400);
  const earlier = await get("/payments?today=2026-06-01&limit=1");
  assert.notEqual(earlier.body.totalUnpaidHt, body.totalUnpaidHt);

  const over90 = body.buckets.filter((b) => b.key === "91-180" || b.key === "180+");
  const neverChased = body.invoices.filter((i) => i.relances === 0);
  say(`PAYMENTS unpaid on ${TODAY}: ${body.count} invoices, ${euro(body.totalUnpaidHt)} HT (${euro(body.totalUnpaidTtc)} TTC)`);
  for (const b of body.buckets) say(`  ${b.key.padEnd(7)} ${String(b.count).padStart(5)} invoices  ${euro(b.totalHt).padStart(16)} HT  ${euro(b.totalTtc).padStart(16)} TTC`);
  say(`  more than 90 days late: ${over90.reduce((s, b) => s + b.count, 0)} invoices, ${euro(over90.reduce((s, b) => s + b.totalHt, 0))} HT, ${euro(over90.reduce((s, b) => s + b.totalTtc, 0))} TTC`);
  say(`  never chased (0 reminder): ${neverChased.length} invoices, ${euro(neverChased.reduce((s, i) => s + i.montantHt, 0))} HT`);
  say(`  by region: IDF ${body.invoices.filter((i) => i.region === "IDF").length}, LYON ${body.invoices.filter((i) => i.region === "LYON").length}`);
  const o = body.invoices[0];
  say(`  oldest: ${o.numero} ${o.clientNom} due ${o.echeance}, ${o.daysLate} days late, ${euro(o.montantHt)} HT`);
});

test("POST /payments/:numero/reminder: 40 euro fee and late interest in the facts, logged", async () => {
  const all = (await get("/payments?limit=10000")).body.invoices;
  const lyon = all.find((i) => i.region === "LYON" && i.bucket === "31-60") || all.find((i) => i.region === "LYON");
  const before = calls.length;
  const outboxBefore = sent.length;
  const res = await post(`/payments/${lyon.numero}/reminder`);
  assert.equal(res.status, 200);
  assert.equal(typeof res.body.text, "string");
  const { kind, facts } = calls[before];
  assert.equal(kind, "payment_reminder");
  assert.equal(facts.facture.numero, lyon.numero);
  assert.equal(facts.facture.joursDeRetard, lyon.daysLate);
  assert.equal(facts.facture.montantTtc, euro(lyon.montantTtc));
  assert.equal(facts.indemniteForfaitaireDeRecouvrement.montant, euro(40));
  assert.match(facts.indemniteForfaitaireDeRecouvrement.mention, /Indemnité forfaitaire pour frais de recouvrement de 40 €/);
  assert.match(facts.penalitesDeRetard.mention, /pénalités de retard/i);
  assert.equal(sent.length, outboxBefore + 1);
  assert.equal(sent.at(-1).kind, "payment_reminder");
  assert.equal(sent.at(-1).ref, lyon.numero);
  assert.equal(sent.at(-1).amountHt, lyon.montantHt);
  const after = (await get("/payments?limit=10000")).body.invoices.find((i) => i.numero === lyon.numero);
  assert.equal(after.status, "reminded");

  assert.equal((await post("/payments/FA-NOPE/reminder")).status, 404);
  assert.equal((await post("/payments/FA2024-000327/reminder")).status, 409); // paid on 2025-02-14
  say(`REMINDER ${lyon.numero} (${lyon.clientNom}, ${lyon.daysLate} days late, ${euro(lyon.montantTtc)} TTC): total due with fee ${facts.totalDuTtcHorsPenalites}`);
});

test("POST /payments/:numero/handoff: 90+ days only, letter and CSV, download lists all", async () => {
  const all = (await get("/payments?limit=10000")).body.invoices;
  const recent = all.find((i) => i.daysLate <= 90);
  const refused = await post(`/payments/${recent.numero}/handoff`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /plus de 90 jours/);

  const oldIdf = all.find((i) => i.daysLate > 90 && i.region === "IDF");
  const oldLyon = all.find((i) => i.daysLate > 90 && i.region === "LYON");
  const before = calls.length;
  const outboxBefore = sent.length;
  const first = await post(`/payments/${oldIdf.numero}/handoff`);
  assert.equal(first.status, 200);
  assert.equal(calls[before].kind, "collection_handoff");
  assert.equal(calls[before].facts.facture.numero, oldIdf.numero);
  assert.equal(calls[before].facts.indemniteForfaitaireDeRecouvrement.montant, euro(40));
  assert.equal(typeof first.body.letter, "string");
  const lines = first.body.csv.trim().split("\r\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^numero;agence;code_client;client;/);
  assert.ok(lines[1].startsWith(`${oldIdf.numero};Gennevilliers;`));
  assert.equal(sent.length, outboxBefore + 1);
  assert.equal(sent.at(-1).kind, "collection_handoff");

  // Asking twice does not create a second file line or a second outbox entry.
  const twice = await post(`/payments/${oldIdf.numero}/handoff`);
  assert.equal(twice.status, 200);
  assert.equal(twice.body.letter, first.body.letter);
  assert.equal(sent.length, outboxBefore + 1);

  await post(`/payments/${oldLyon.numero}/handoff`);
  const download = await fetch(`${BASE}/payments/handoff.csv`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-type"), /text\/csv/);
  const text = (await download.text()).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), "");
  const rows = text.trim().split("\r\n");
  assert.equal(rows.length, 3);
  assert.ok(rows.some((r) => r.startsWith(`${oldLyon.numero};Vénissieux;`)));
  const status = (await get("/payments?limit=10000")).body.invoices.find((i) => i.numero === oldIdf.numero).status;
  assert.equal(status, "handed_off");
  say(`HANDOFF refused for ${recent.numero} (${recent.daysLate} days), accepted for ${oldIdf.numero} (${oldIdf.daysLate} days) and ${oldLyon.numero} (${oldLyon.daysLate} days)`);
  say(`  handoff.csv:`);
  for (const r of rows) say(`    ${r}`);
});

test("nothing leaves the app: every outbox entry is a simulated log line, text is clean", async () => {
  const kinds = {};
  for (const e of sent) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  assert.ok(sent.every((e) => e.kind && e.ref && e.to && e.subject && typeof e.body === "string"));
  const everything = JSON.stringify(sent) + JSON.stringify((await get("/renewals?days=60")).body);
  assert.ok(!everything.includes(String.fromCharCode(0x2014)), "no long dash in generated text");
  say(`OUTBOX: ${sent.length} entries ${JSON.stringify(kinds)}`);
});
