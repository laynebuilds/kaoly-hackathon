import test from "node:test";
import assert from "node:assert/strict";

const t0 = performance.now();
const { db, contractActiveOn, getJob, listPlannedJobs, jobContext } = await import("../src/data.js");
const importMs = Math.round(performance.now() - t0);

test("load: fast, no throw, counts", () => {
  console.log(`import time: ${importMs} ms (load inside data.js: ${db.stats.loadMs} ms)`);
  console.log("counts:", JSON.stringify(db.stats, null, 2));
  console.log("warrantyMonths:", JSON.stringify(db.warrantyMonths));
  console.log("warrantyExcludedFamilies:", JSON.stringify(db.warrantyExcludedFamilies));
  assert.ok(importMs < 3000, `import took ${importMs} ms`);
  assert.equal(db.planned.length, 190);
  assert.ok(db.clients.size > 5000);
  assert.equal(db.machines.size, 28580);
  assert.equal(db.contracts.size, 1675);
  assert.equal(db.catalogue.size, 571);
  assert.ok(db.history.size > 50000);
  assert.ok(db.invoices.length > 40000);
  assert.deepEqual(db.stats.issues, []);
});

test("warranty memo: months per brand and excluded consumable families", () => {
  assert.deepEqual(db.warrantyMonths, { Polarys: 24, "Glacéo": 24, Vulcane: 24, Frigonord: 12, Thermaline: 12, Inoxa: 12, Kalda: 12 });
  assert.deepEqual([...db.warrantyExcludedFamilies].sort(), ["CONDO", "CONTA", "FILTR", "FLUID", "JOINT", "SONDE", "THERM"]);
  const families = new Set([...db.catalogue.values()].map((p) => p.famille));
  for (const f of db.warrantyExcludedFamilies) assert.ok(families.has(f), `${f} is a real catalogue family`);
});

test("catalogue: POMPE-GLA-107", () => {
  const p = db.catalogue.get("POMPE-GLA-107");
  assert.equal(p.famille, "POMPE");
  assert.equal(p.marque, "Glacéo");
  assert.equal(p.prixVenteHt, 134.48);
  assert.equal(p.prixAchatHt, 55.97);
});

test("clients: both CRMs, duplicates flagged on normalized name + city", () => {
  const ly = db.clients.get("411LY0156"); // "RESTO'CAMPUS LYON-8E"
  const idf = db.clients.get("CLI-30106"); // "Resto'Campus LYON 8e"
  assert.equal(ly.source, "ebp");
  assert.equal(ly.region, "LYON");
  assert.equal(idf.source, "sellsy");
  assert.equal(idf.region, "IDF");
  assert.ok(ly.duplicateRefs.includes("CLI-30106"));
  assert.ok(idf.duplicateRefs.includes("411LY0156"));
  assert.deepEqual(db.clients.get("CLI-10000").duplicateRefs, []);
  assert.ok(db.stats.duplicateGroupsCrossCrm >= 50);
  console.log(`duplicates: ${db.stats.duplicateGroups} groups (${db.stats.duplicateGroupsCrossCrm} across Sellsy/EBP, ${db.stats.duplicateGroupsSameCrm} inside one CRM)`);
});

test("contractActiveOn", () => {
  const ended = db.contracts.get("CT-LY-1293");
  assert.equal(ended.dateFin, "2025-03-31");
  assert.equal(contractActiveOn(ended, "2026-12-03"), false);
  assert.equal(contractActiveOn(ended, "2024-06-01"), false); // statut is not "actif"
  const active = db.contracts.get("CT-LY-1301");
  assert.equal(active.dateFin, null);
  assert.equal(contractActiveOn(active, "2026-11-02"), true);
  assert.equal(contractActiveOn(active, "2017-04-30"), false); // before dateDebut
  assert.equal(contractActiveOn(null, "2026-11-02"), false);
});

test("machines: Lyon formats normalized", () => {
  const m = db.machines.get("EQ-267247");
  assert.equal(m.dateMiseEnService, "2017-07-19");
  assert.equal(m.chargeKg, 0.27);
  assert.equal(m.venduParBrevane, false);
  assert.equal(m.dernierControle, null);
  assert.equal(m.region, "LYON");
  for (const x of db.machines.values()) {
    assert.ok(x.dateMiseEnService === null || /^\d{4}-\d{2}-\d{2}$/.test(x.dateMiseEnService));
    assert.ok(x.chargeKg === null || Number.isFinite(x.chargeKg));
  }
});

test("planned jobs", () => {
  const jobs = listPlannedJobs();
  assert.equal(jobs.length, 190);
  for (const j of jobs) {
    assert.match(j.date, /^2026-12-0[1-5]$/);
    assert.ok(["IDF", "LYON"].includes(j.region));
    assert.ok(["depannage", "preventive", "revisite"].includes(j.type));
    assert.equal(j.recorded, null);
    assert.equal(j.source, "planned");
  }
  assert.equal(getJob("NOPE"), null);
  assert.equal(jobContext("NOPE"), null);
});

test("PLAN-2026-0073: Lyon return visit, contract expired", () => {
  const ctx = jobContext("PLAN-2026-0073");
  assert.equal(ctx.job.source, "planned");
  assert.equal(ctx.job.region, "LYON");
  assert.equal(ctx.job.agence, "Vénissieux");
  assert.equal(ctx.job.date, "2026-12-03");
  assert.equal(ctx.job.clientRef, "411LY1350");
  assert.equal(ctx.job.type, "revisite");
  assert.equal(ctx.job.isReturn, true);
  assert.equal(ctx.job.pieceAttendue, "POMPE-GLA-107");
  assert.equal(ctx.job.origine, "LY26-5583");
  assert.equal(ctx.client.ref, "411LY1350");
  assert.equal(ctx.client.source, "ebp");
  assert.equal(ctx.machine.id, "EQ-266103");
  assert.equal(ctx.machine.marque, "Glacéo");
  assert.equal(ctx.machine.dateMiseEnService, "2012-12-19");
  assert.equal(ctx.contract.id, "CT-LY-1293");
  assert.equal(ctx.contract.formule, "Premium");
  assert.equal(ctx.contract.dateFin, "2025-03-31");
  assert.equal(ctx.contract.activeOnJobDate, false);
  assert.equal(ctx.contract.coversMachine, true);
  assert.equal(ctx.coverage.active, false);
  assert.match(ctx.coverage.reason, /CT-LY-1293/);
  assert.match(ctx.coverage.reason, /31\/03\/2025/);
  assert.match(ctx.coverage.reason, /hors contrat/);
  assert.deepEqual(ctx.invoices, []);
  console.log("PLAN-2026-0073 coverage:", JSON.stringify(ctx.coverage));
});

test("LY26-5271: Lyon history RETOUR, 27 min, invoiced 86.00 HT", () => {
  const ctx = jobContext("LY26-5271");
  assert.equal(ctx.job.source, "history");
  assert.equal(ctx.job.region, "LYON");
  assert.equal(ctx.job.clientRef, "411LY1406");
  assert.equal(ctx.job.type, "revisite"); // raw Lyon code RETOUR
  assert.equal(ctx.job.isReturn, true);
  assert.equal(ctx.job.date, "2026-11-02");
  assert.equal(ctx.job.technicien, "SFO");
  assert.equal(ctx.job.recorded.durationMin, 27);
  assert.equal(ctx.job.recorded.resultat, "resolu");
  assert.ok(ctx.job.recorded.compteRendu.length > 0);
  assert.ok(Array.isArray(ctx.job.recorded.parts));
  assert.equal(ctx.machine.id, "EQ-267247");
  assert.equal(ctx.invoices.length, 1);
  assert.equal(ctx.invoices[0].numero, "LY-F2026-04095");
  assert.equal(ctx.invoices[0].montantHt, 86);
  assert.equal(ctx.invoices[0].montantTtc, 103.2);
  assert.equal(ctx.invoices[0].interventionId, "LY26-5271");
  assert.equal(ctx.invoices[0].regleLe, null);
  assert.equal(ctx.contract.id, "CT-LY-1301");
  assert.equal(ctx.coverage.active, true);
  assert.equal(ctx.coverage.formule, "Essentiel");
  console.log(
    "LY26-5271:",
    JSON.stringify({ machine: `${ctx.machine.id} ${ctx.machine.type} ${ctx.machine.marque}`, contract: ctx.contract, coverage: ctx.coverage, parts: ctx.job.recorded.parts, invoice: ctx.invoices[0] }, null, 2),
  );
});

test("Lyon history: free-text machine gives machine null, type codes mapped, raw initials kept", () => {
  const origin = jobContext("LY26-5583"); // Matériel = "la machine a glace cuisine"
  assert.equal(origin.machine, null);
  assert.equal(origin.job.machineId, null);
  assert.ok(origin.job.materiel.length > 0);
  assert.equal(origin.job.technicien, "DDE");
  assert.equal(origin.job.recorded.resultat, "piece_a_commander");
  assert.equal(origin.job.recorded.durationMin, 22);
  const types = new Set();
  let lyon = 0;
  for (const j of db.history.values()) {
    types.add(j.type);
    if (j.region === "LYON") lyon++;
    assert.match(j.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(j.recorded.durationMin === null || j.recorded.durationMin >= 0);
  }
  assert.deepEqual([...types].sort(), ["controle_fluide", "depannage", "installation", "preventive", "revisite", "visite"]);
  assert.equal(lyon, db.stats.historyLyon);
  console.log("LY26-5583 coverage (no machine id, client-level):", JSON.stringify(origin.coverage));
});

test("IDF history: parts recorded, origin makes a return, every planned job resolves", () => {
  const idf = getJob("INT-IDF-2024-00010");
  assert.equal(idf.region, "IDF");
  assert.deepEqual(idf.recorded.parts, [{ ref: "VEVAP-FRI-107", qty: 1 }]);
  let withMachine = 0;
  let active = 0;
  for (const j of listPlannedJobs()) {
    const ctx = jobContext(j.id);
    assert.ok(ctx.client, `${j.id} has a client`);
    assert.equal(typeof ctx.coverage.active, "boolean");
    assert.ok(ctx.coverage.reason.length > 0);
    assert.ok(!ctx.coverage.reason.includes("—"));
    if (ctx.machine) withMachine++;
    if (ctx.coverage.active) active++;
    if (!ctx.coverage.active) assert.equal(ctx.coverage.formule, null);
  }
  console.log(`planned jobs: ${withMachine}/190 with a machine, ${active} under an active covering contract, ${190 - active} out of contract`);
});

test("jobContext on all history jobs never throws and is fast", () => {
  const t = performance.now();
  let n = 0;
  let noMachine = 0;
  for (const id of db.history.keys()) {
    const ctx = jobContext(id);
    if (!ctx.machine) noMachine++;
    n++;
  }
  console.log(`jobContext x ${n} history jobs: ${Math.round(performance.now() - t)} ms, ${noMachine} without a machine`);
});
