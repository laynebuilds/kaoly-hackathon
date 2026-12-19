// Run with: node --test test/billing.test.js
// Ctx fixtures are built by hand from the contract shape (src/data.js is written in parallel).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RATES,
  VAT,
  WARRANTY_LABOUR_ALLOWANCE,
  WARRANTY_CLAIM_DAYS,
  billedHours,
  computeDraft,
  auditInvoice,
  isExcludedFamily,
} from "../src/billing.js";

// ---------- fixtures ----------

const catalogue = new Map(
  [
    { ref: "POMPE-GLA-107", libelle: "Pompe de vidange Glacéo 107", famille: "POMPE", marque: "Glacéo", prixAchatHt: 55.97, prixVenteHt: 134.48 },
    { ref: "COMP-POL-100", libelle: "Compresseur hermétique Polarys 100", famille: "COMP", marque: "Polarys", prixAchatHt: 487.72, prixVenteHt: 1005.38 },
    { ref: "FILTR-GLA-100", libelle: "Filtre déshydrateur Glacéo 100", famille: "FILTR", marque: "Glacéo", prixAchatHt: 10, prixVenteHt: 25 },
    { ref: "CONDO-UNI-100", libelle: "Condensateur de démarrage", famille: "CONDO", marque: "", prixAchatHt: 7.21, prixVenteHt: 15.04 },
  ].map((p) => [p.ref, p])
);

const lookups = {
  catalogue,
  warrantyMonths: { Polarys: 24, "Glacéo": 24, Vulcane: 24, Frigonord: 12, Thermaline: 12, Inoxa: 12, Kalda: 12 },
  warrantyExcludedFamilies: ["fluide", "filtres", "joints", "sondes", "thermostats universels", "contacteurs", "condensateurs"],
  today: "2026-12-19",
};

function machine(over = {}) {
  return {
    id: "EQ-266103", clientRef: "411LY1350", agence: "Vénissieux", region: "LYON", type: "Machine à glaçons",
    marque: "Glacéo", modele: "GLA-MÀ896", numeroSerie: "GL12439773", dateMiseEnService: "2012-12-19",
    venduParBrevane: true, fluide: "R452A", chargeKg: null, contratId: "CT-LY-1293", dernierControle: null,
    localisation: "cuisine", ...over,
  };
}

function contract(over = {}) {
  return {
    id: "CT-LY-1293", clientRef: "411LY1350", formule: "Premium", dateDebut: "2023-04-01", dateFin: "2025-03-31",
    reconduction: "expresse", prixAnnuelHt: 3980, nbEquipements: 12, statut: "échu non renouvelé",
    dernierRenouvellement: null, activeOnJobDate: false, coversMachine: true, ...over,
  };
}

function job(over = {}) {
  return {
    id: "PLAN-2026-0073", source: "planned", date: "2026-12-03", creneau: "13:30-15:30", agence: "Vénissieux",
    region: "LYON", type: "revisite", isReturn: true, priorite: "P2", technicien: "E094",
    pieceAttendue: "POMPE-GLA-107", origine: "LY26-5583", notes: null, clientRef: "411LY1350",
    clientNom: "Cuisine centrale EHPAD Les Tilleuls II 41", recorded: null, ...over,
  };
}

/** Acceptance 1: PLAN-2026-0073, Lyon, expired Premium contract, return visit. */
function ctxExpiredReturn() {
  return {
    job: job(),
    client: { ref: "411LY1350", nom: "Cuisine centrale EHPAD Les Tilleuls II 41", ville: "Lyon", region: "LYON" },
    machine: machine(),
    contract: contract(),
    coverage: { active: false, formule: null, reason: "Contrat CT-LY-1293 (Premium) échu le 31/03/2025 : hors contrat" },
    invoices: [],
  };
}

/** No contract at all, first visit. */
function ctxNoContract(region = "IDF", jobOver = {}, machineOver = {}) {
  const idf = region === "IDF";
  return {
    job: job({
      id: "PLAN-2026-0001", type: "depannage", isReturn: false, origine: null, pieceAttendue: null,
      region, agence: idf ? "Gennevilliers" : "Vénissieux", clientRef: idf ? "CLI-10030" : "411LY1350",
      clientNom: "Brasserie du Test", ...jobOver,
    }),
    client: null,
    machine: machine({ id: "EQ-100266", region, agence: idf ? "Gennevilliers" : "Vénissieux", contratId: null, ...machineOver }),
    contract: null,
    coverage: { active: false, formule: null, reason: "Aucun contrat pour cet équipement" },
    invoices: [],
  };
}

/** Active contract of the given tier. */
function ctxActive(formule, region = "IDF", jobOver = {}, machineOver = {}) {
  const idf = region === "IDF";
  const id = idf ? "CT-IDF-0002" : "CT-LY-1301";
  return {
    job: job({
      id: "PLAN-2026-0002", type: "depannage", isReturn: false, origine: null, pieceAttendue: null,
      region, agence: idf ? "Gennevilliers" : "Vénissieux", clientNom: "Restaurant sous contrat", ...jobOver,
    }),
    client: null,
    machine: machine({ id: "EQ-100367", region, contratId: id, ...machineOver }),
    contract: contract({ id, formule, dateDebut: "2017-05-01", dateFin: null, statut: "actif", activeOnJobDate: true, coversMachine: true, nbEquipements: 15 }),
    coverage: { active: true, formule, reason: `Contrat ${id} (${formule}) actif` },
    invoices: [],
  };
}

const byKind = (draft, kind) => draft.lines.filter((l) => l.kind === kind);
const one = (draft, kind) => {
  const found = byKind(draft, kind);
  assert.equal(found.length, 1, `expected exactly one ${kind} line`);
  return found[0];
};
const flag = (draft, code) => draft.flags.find((f) => f.code === code) || null;
const pump = { ref: "POMPE-GLA-107", qty: 1 };

function assertLinesWellFormed(draft) {
  for (const l of draft.lines) {
    assert.equal(typeof l.rule, "string");
    assert.ok(l.rule.length > 20, `rule too short on ${l.kind}`);
    assert.ok(!l.rule.includes(String.fromCharCode(0x2014)), "no em dash in rules");
    assert.equal(l.totalHt, l.billed ? l.fullHt : 0);
    if (l.billed) assert.equal(l.blocked, false);
    assert.equal(Math.round(l.totalHt * 100) / 100, l.totalHt);
  }
  const sum = Math.round(draft.lines.reduce((s, l) => s + l.totalHt, 0) * 100) / 100;
  assert.equal(draft.totalHt, sum);
  assert.equal(draft.tva, Math.round(draft.totalHt * 0.2 * 100) / 100);
  assert.equal(draft.totalTtc, Math.round((draft.totalHt + draft.tva) * 100) / 100);
}

// ---------- constants ----------

test("constants match the 2026 rate card", () => {
  assert.deepEqual(RATES, { IDF: { travel: 79, labourHour: 92, leakCheck: 145 }, LYON: { travel: 69, labourHour: 86, leakCheck: 135 } });
  assert.equal(VAT, 0.2);
  assert.equal(WARRANTY_LABOUR_ALLOWANCE, 65);
  assert.equal(WARRANTY_CLAIM_DAYS, 60);
});

// ---------- billedHours ----------

test("billedHours: per started half hour, one hour minimum", () => {
  assert.equal(billedHours(70), 1.5);
  assert.equal(billedHours(55), 1);
  assert.equal(billedHours(30), 1);
  assert.equal(billedHours(61), 1.5);
  assert.equal(billedHours(120), 2);
  assert.equal(billedHours(60), 1);
  assert.equal(billedHours(90), 1.5);
  assert.equal(billedHours(91), 2);
  assert.equal(billedHours(0), 1);
  assert.equal(billedHours(null), 1);
  assert.equal(billedHours(undefined), 1);
});

// ---------- acceptance 1 ----------

test("acceptance 1: PLAN-2026-0073, expired Premium, return, pump, 70 min -> 263.48 HT", () => {
  const draft = computeDraft(ctxExpiredReturn(), { parts: [pump], durationMin: 70, leakCheck: false, resultat: "resolu", quoteNeeded: false }, lookups);
  assertLinesWellFormed(draft);

  const travel = one(draft, "travel");
  assert.equal(travel.billed, false);
  assert.equal(travel.blocked, false);
  assert.equal(travel.totalHt, 0);
  assert.equal(travel.fullHt, 69);
  assert.match(travel.rule, /règle tarifaire/);
  assert.match(travel.rule, /pas un avantage du contrat/);

  const labour = one(draft, "labour");
  assert.equal(labour.billed, true);
  assert.equal(labour.qty, 1.5);
  assert.equal(labour.unitHt, 86);
  assert.equal(labour.totalHt, 129);
  assert.match(labour.rule, /CT-LY-1293/);
  assert.match(labour.rule, /Premium/);
  assert.match(labour.rule, /échu le 31\/03\/2025/);
  assert.match(labour.rule, /1,5 h x 86,00/);

  const part = one(draft, "part");
  assert.equal(part.ref, "POMPE-GLA-107");
  assert.equal(part.billed, true);
  assert.equal(part.totalHt, 134.48);
  assert.match(part.rule, /CT-LY-1293/);
  assert.match(part.rule, /échu le 31\/03\/2025/);

  assert.equal(byKind(draft, "leak_check").length, 0);
  assert.equal(draft.totalHt, 263.48);
  assert.equal(draft.tva, 52.7);
  assert.equal(draft.totalTtc, 316.18);
  assert.deepEqual(draft.unresolvedParts, []);
  assert.equal(draft.warranty.length, 0, "machine in service since 2012: out of warranty");

  const noContract = flag(draft, "no_contract");
  assert.ok(noContract);
  assert.match(noContract.detail, /CT-LY-1293/);
  assert.match(noContract.detail, /480,00/);
  assert.match(noContract.detail, /60,00/);
  assert.equal(noContract.amountHt, 480 + 60 * 12);
});

test("acceptance 1 edit: duration 55 min -> 220.48 HT", () => {
  const draft = computeDraft(ctxExpiredReturn(), { parts: [pump], durationMin: 55 }, lookups);
  assertLinesWellFormed(draft);
  assert.equal(one(draft, "labour").totalHt, 86);
  assert.equal(one(draft, "labour").qty, 1);
  assert.equal(draft.totalHt, 220.48);
});

test("nothing hard-coded: changing the catalogue price changes the total", () => {
  const other = new Map(catalogue);
  other.set("POMPE-GLA-107", { ...catalogue.get("POMPE-GLA-107"), prixVenteHt: 150 });
  const draft = computeDraft(ctxExpiredReturn(), { parts: [{ ref: "POMPE-GLA-107", qty: 2 }], durationMin: 70 }, { ...lookups, catalogue: other });
  assert.equal(draft.totalHt, 129 + 300);
});

// ---------- out of contract ----------

test("out of contract, first visit, IDF: travel 79 + labour 92/h", () => {
  const draft = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 70 }, lookups);
  assertLinesWellFormed(draft);
  const travel = one(draft, "travel");
  assert.equal(travel.billed, true);
  assert.equal(travel.totalHt, 79);
  assert.match(travel.rule, /Aucun contrat/);
  const labour = one(draft, "labour");
  assert.equal(labour.totalHt, 138);
  assert.match(labour.rule, /1,5 h x 92,00/);
  assert.equal(draft.totalHt, 217);
  assert.equal(draft.tva, 43.4);
  assert.equal(draft.totalTtc, 260.4);
  assert.equal(flag(draft, "no_contract").amountHt, 540);
});

test("out of contract, first visit, Lyon: travel 69 + labour 86/h, missing duration -> 1 h minimum", () => {
  const draft = computeDraft(ctxNoContract("LYON"), { parts: [pump], durationMin: null }, lookups);
  assertLinesWellFormed(draft);
  assert.equal(one(draft, "travel").totalHt, 69);
  assert.equal(one(draft, "labour").totalHt, 86);
  assert.match(one(draft, "labour").rule, /durée non renseignée/);
  assert.equal(draft.totalHt, 69 + 86 + 134.48);
});

test("active contract that does not cover the machine is out of contract", () => {
  const ctx = ctxActive("Premium", "IDF");
  ctx.contract.coversMachine = false;
  ctx.coverage = { active: false, formule: null, reason: "Équipement non rattaché" };
  const draft = computeDraft(ctx, { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(draft.totalHt, 79 + 92 + 134.48);
  assert.match(one(draft, "labour").rule, /n'y est pas rattaché/);
  assert.ok(flag(draft, "no_contract"));
});

test("unknown and missing part refs are not billed and are reported", () => {
  const draft = computeDraft(ctxNoContract("IDF"), { parts: [{ ref: null, qty: 1, description: "une sonde" }, { ref: "XXX-000", qty: 2 }, pump], durationMin: 30 }, lookups);
  assert.equal(byKind(draft, "part").length, 1);
  assert.equal(draft.unresolvedParts.length, 2);
  assert.equal(draft.unresolvedParts[0].description, "une sonde");
  assert.equal(draft.unresolvedParts[1].ref, "XXX-000");
  assert.equal(draft.totalHt, 79 + 92 + 134.48);
});

// ---------- active contract matrices ----------

test("active Essentiel: travel included, labour billed, parts billed", () => {
  const draft = computeDraft(ctxActive("Essentiel", "IDF"), { parts: [pump], durationMin: 70 }, lookups);
  assertLinesWellFormed(draft);
  const travel = one(draft, "travel");
  assert.equal(travel.billed, false);
  assert.equal(travel.blocked, true);
  assert.match(travel.rule, /CT-IDF-0002 \(Essentiel\) actif/);
  assert.equal(one(draft, "labour").totalHt, 138);
  assert.equal(one(draft, "labour").blocked, false);
  assert.equal(one(draft, "part").totalHt, 134.48);
  assert.equal(draft.totalHt, 272.48);
  assert.equal(flag(draft, "no_contract"), null);
});

test("active Confort: travel and labour included, parts billed", () => {
  const draft = computeDraft(ctxActive("Confort", "IDF"), { parts: [pump], durationMin: 70 }, lookups);
  assertLinesWellFormed(draft);
  assert.equal(one(draft, "travel").blocked, true);
  const labour = one(draft, "labour");
  assert.equal(labour.billed, false);
  assert.equal(labour.blocked, true);
  assert.equal(labour.fullHt, 138);
  assert.match(labour.rule, /Confort/);
  assert.equal(one(draft, "part").billed, true);
  assert.equal(draft.totalHt, 134.48);
});

test("active Premium: everything included", () => {
  const draft = computeDraft(ctxActive("Premium", "LYON"), { parts: [pump], durationMin: 70 }, lookups);
  assertLinesWellFormed(draft);
  for (const l of draft.lines) {
    assert.equal(l.billed, false);
    assert.equal(l.blocked, true);
    assert.match(l.rule, /Premium/);
  }
  assert.equal(one(draft, "part").fullHt, 134.48);
  assert.equal(draft.totalHt, 0);
  assert.equal(draft.tva, 0);
  assert.equal(draft.totalTtc, 0);
});

test("active contract, return visit: labour not billed and blocked, travel is the rate-card rule", () => {
  for (const formule of ["Essentiel", "Confort", "Premium"]) {
    const ctx = ctxActive(formule, "LYON", { type: "revisite", isReturn: true, origine: "LY26-5000" });
    const draft = computeDraft(ctx, { parts: [pump], durationMin: 27 }, lookups);
    assertLinesWellFormed(draft);
    const labour = one(draft, "labour");
    assert.equal(labour.billed, false, formule);
    assert.equal(labour.blocked, true, formule);
    assert.equal(labour.fullHt, 86);
    assert.match(labour.rule, /hors contrat/);
    assert.match(labour.rule, /règle tarifaire/);
    const travel = one(draft, "travel");
    assert.equal(travel.billed, false);
    assert.match(travel.rule, /règle tarifaire/);
    assert.equal(draft.totalHt, formule === "Premium" ? 0 : 134.48, formule);
  }
});

test("active contract, preventive visit: labour included for every tier", () => {
  const draft = computeDraft(ctxActive("Essentiel", "IDF", { type: "preventive" }), { parts: [], durationMin: 90 }, lookups);
  assert.equal(one(draft, "labour").blocked, true);
  assert.match(one(draft, "labour").rule, /visite préventive incluse/);
  assert.equal(draft.totalHt, 0);
});

// ---------- leak check ----------

test("leak check out of contract: billed at the regional flat rate", () => {
  const idf = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 60, leakCheck: true }, lookups);
  assertLinesWellFormed(idf);
  assert.equal(one(idf, "leak_check").totalHt, 145);
  assert.equal(idf.totalHt, 79 + 92 + 145);
  const lyon = computeDraft(ctxNoContract("LYON"), { parts: [], durationMin: 60, leakCheck: true }, lookups);
  assert.equal(one(lyon, "leak_check").totalHt, 135);
  assert.equal(one(lyon, "leak_check").billed, true);
});

test("leak check under any active contract: included and blocked", () => {
  for (const formule of ["Essentiel", "Confort", "Premium"]) {
    const draft = computeDraft(ctxActive(formule, "IDF"), { parts: [], durationMin: 60, leakCheck: true }, lookups);
    const leak = one(draft, "leak_check");
    assert.equal(leak.billed, false, formule);
    assert.equal(leak.blocked, true, formule);
    assert.equal(leak.fullHt, 145);
    assert.match(leak.rule, /inclus dans toutes les formules/);
  }
});

test("no leak check line unless asked", () => {
  const draft = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 60, leakCheck: false }, lookups);
  assert.equal(byKind(draft, "leak_check").length, 0);
});

test("job of type controle_fluide out of contract: only the flat rate is billed", () => {
  const draft = computeDraft(ctxNoContract("LYON", { type: "controle_fluide" }), { parts: [], durationMin: 40 }, lookups);
  assertLinesWellFormed(draft);
  assert.equal(one(draft, "travel").billed, false);
  assert.equal(one(draft, "labour").billed, false);
  assert.equal(draft.totalHt, 135);
});

// ---------- other job types ----------

test("visit before quote is free, absent client out of contract pays travel only", () => {
  const visite = computeDraft(ctxNoContract("IDF", { type: "visite" }), { parts: [], durationMin: 45 }, lookups);
  assert.equal(visite.totalHt, 0);
  assert.match(one(visite, "travel").rule, /offerte/);
  const absent = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: null, resultat: "client_absent" }, lookups);
  assert.equal(absent.totalHt, 79);
  assert.match(one(absent, "travel").rule, /client absent/);
  const absentCovered = computeDraft(ctxActive("Essentiel", "IDF"), { parts: [], durationMin: null, resultat: "client_absent" }, lookups);
  assert.equal(absentCovered.totalHt, 0);
});

// ---------- warranty ----------

test("warranty claim: same brand, in window, not a consumable", () => {
  const ctx = ctxNoContract("LYON", {}, { dateMiseEnService: "2025-06-10" });
  const draft = computeDraft(ctx, { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(draft.warranty.length, 1);
  const w = draft.warranty[0];
  assert.equal(w.partRef, "POMPE-GLA-107");
  assert.equal(w.libelle, "Pompe de vidange Glacéo 107");
  assert.equal(w.marque, "Glacéo");
  assert.equal(w.claimHt, 120.97);
  assert.equal(w.fittedOn, "2026-12-03");
  assert.equal(w.claimDeadline, "2027-02-01");
  assert.equal(w.warrantyEnds, "2027-06-10");
  assert.equal(w.expired, false);
  assert.match(w.text, /POMPE-GLA-107/);
  assert.match(w.text, /120,97/);
  assert.match(w.text, /01\/02\/2027/);
  assert.match(w.text, /10\/06\/2027/);
  // the customer invoice is not changed by the claim
  assert.equal(one(draft, "part").totalHt, 134.48);
});

test("warranty claim: quantity multiplies the purchase price, one allowance per claim", () => {
  const ctx = ctxNoContract("LYON", {}, { dateMiseEnService: "2025-06-10" });
  const draft = computeDraft(ctx, { parts: [{ ref: "POMPE-GLA-107", qty: 2 }], durationMin: 60 }, lookups);
  assert.equal(draft.warranty[0].claimHt, 176.94);
});

test("warranty claim: last day of the window counts, the day after does not", () => {
  const lastDay = computeDraft(ctxNoContract("LYON", {}, { dateMiseEnService: "2024-12-03" }), { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(lastDay.warranty.length, 1);
  const dayAfter = computeDraft(ctxNoContract("LYON", {}, { dateMiseEnService: "2024-12-02" }), { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(dayAfter.warranty.length, 0);
});

test("warranty negatives: other brand, out of window, consumable, no brand, no service date", () => {
  const inWindow = { dateMiseEnService: "2025-06-10" };
  const otherBrand = computeDraft(ctxNoContract("LYON", {}, inWindow), { parts: [{ ref: "COMP-POL-100", qty: 1 }], durationMin: 60 }, lookups);
  assert.equal(otherBrand.warranty.length, 0);

  const tooOld = computeDraft(ctxNoContract("LYON", {}, { dateMiseEnService: "2012-12-19" }), { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(tooOld.warranty.length, 0);

  const twelveMonthBrand = computeDraft(
    ctxNoContract("LYON", {}, { marque: "Polarys", dateMiseEnService: "2024-11-01" }),
    { parts: [{ ref: "COMP-POL-100", qty: 1 }], durationMin: 60 },
    { ...lookups, warrantyMonths: { Polarys: 12 } }
  );
  assert.equal(twelveMonthBrand.warranty.length, 0);

  const consumable = computeDraft(ctxNoContract("LYON", {}, inWindow), { parts: [{ ref: "FILTR-GLA-100", qty: 1 }], durationMin: 60 }, lookups);
  assert.equal(consumable.warranty.length, 0);
  assert.equal(one(consumable, "part").billed, true);

  const universal = computeDraft(ctxNoContract("LYON", {}, inWindow), { parts: [{ ref: "CONDO-UNI-100", qty: 1 }], durationMin: 60 }, lookups);
  assert.equal(universal.warranty.length, 0);

  const noDate = computeDraft(ctxNoContract("LYON", {}, { dateMiseEnService: null }), { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(noDate.warranty.length, 0);

  const unknownBrandTerms = computeDraft(ctxNoContract("LYON", {}, inWindow), { parts: [pump], durationMin: 60 }, { ...lookups, warrantyMonths: {} });
  assert.equal(unknownBrandTerms.warranty.length, 0);
});

test("warranty claim past its 60 day deadline is marked expired", () => {
  const ctx = ctxNoContract("LYON", { date: "2026-06-01" }, { dateMiseEnService: "2025-06-10" });
  const draft = computeDraft(ctx, { parts: [pump], durationMin: 60 }, lookups);
  assert.equal(draft.warranty[0].claimDeadline, "2026-07-31");
  assert.equal(draft.warranty[0].expired, true);
  assert.match(draft.warranty[0].text, /Délai dépassé/);
});

test("excluded families match catalogue codes and the memo wording", () => {
  const memo = lookups.warrantyExcludedFamilies;
  for (const fam of ["FLUID", "FILTR", "JOINT", "SONDE", "THERM", "CONTA", "CONDO"]) assert.equal(isExcludedFamily(fam, memo), true, fam);
  for (const fam of ["POMPE", "COMP", "VCOND", "VEVAP", "MOTEX", "REGUL", "RESIS", "DETEN", "ELECV", "SURCH", "BRAS", "CHARN", "GENVA"]) assert.equal(isExcludedFamily(fam, memo), false, fam);
  assert.equal(isExcludedFamily("FILTR", ["FILTR", "JOINT"]), true);
  assert.equal(isExcludedFamily("POMPE", ["FILTR", "JOINT"]), false);
});

// ---------- flags ----------

test("flag no_contract: only when coverage is not active, with the Essentiel catalogue price", () => {
  const out = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 60 }, lookups);
  const f = flag(out, "no_contract");
  assert.ok(f);
  assert.equal(typeof f.label, "string");
  assert.match(f.detail, /Essentiel/);
  assert.match(f.detail, /480,00/);
  assert.match(f.detail, /60,00/);
  assert.equal(f.amountHt, 540);
  const covered = computeDraft(ctxActive("Confort"), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(covered, "no_contract"), null);
});

test("flag fgas_due: fluid, charge >= 5 kg, last check older than 12 months or missing", () => {
  const due = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8.03, dernierControle: "2022-12-24" }), { parts: [], durationMin: 60 }, lookups);
  const f = flag(due, "fgas_due");
  assert.ok(f);
  assert.equal(f.amountHt, 145);
  assert.match(f.detail, /8,03 kg de R404A/);
  assert.match(f.detail, /24\/12\/2022/);
  assert.match(f.detail, /145,00/);

  const never = computeDraft(ctxNoContract("LYON", {}, { fluide: "R452A", chargeKg: 5, dernierControle: null }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(never, "fgas_due").amountHt, 135);
  assert.match(flag(never, "fgas_due").detail, /aucun contrôle/);

  const recent = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8, dernierControle: "2026-06-29" }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(recent, "fgas_due"), null);
  const exactlyTwelveMonths = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8, dernierControle: "2025-12-03" }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(exactlyTwelveMonths, "fgas_due"), null);
  const justOver = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8, dernierControle: "2025-12-02" }), { parts: [], durationMin: 60 }, lookups);
  assert.ok(flag(justOver, "fgas_due"));

  const small = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 4.99, dernierControle: null }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(small, "fgas_due"), null);
  const unknownCharge = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: null, dernierControle: null }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(unknownCharge, "fgas_due"), null);
  const noFluid = computeDraft(ctxNoContract("IDF", {}, { fluide: null, chargeKg: 9, dernierControle: null }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(noFluid, "fgas_due"), null);
});

test("flag fgas_due under an active contract: check is included, nothing to sell", () => {
  const draft = computeDraft(ctxActive("Essentiel", "IDF", {}, { fluide: "R404A", chargeKg: 12.34, dernierControle: "2025-03-28" }), { parts: [], durationMin: 60 }, lookups);
  const f = flag(draft, "fgas_due");
  assert.ok(f);
  assert.equal(f.amountHt, 0);
  assert.match(f.detail, /inclus dans le contrat/);
});

test("flag fgas_due disappears when the leak check is done on this job", () => {
  const draft = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8.03, dernierControle: null }), { parts: [], durationMin: 60, leakCheck: true }, lookups);
  assert.equal(flag(draft, "fgas_due"), null);
  assert.ok(flag(draft, "r404a"));
});

test("flag r404a: only for R404A machines", () => {
  const yes = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 0.27 }), { parts: [], durationMin: 60 }, lookups);
  const f = flag(yes, "r404a");
  assert.ok(f);
  assert.equal(f.amountHt, null);
  assert.match(f.detail, /R404A/);
  assert.match(f.detail, /devis de remplacement/);
  const no = computeDraft(ctxNoContract("IDF", {}, { fluide: "R452A" }), { parts: [], durationMin: 60 }, lookups);
  assert.equal(flag(no, "r404a"), null);
});

test("acceptance 4: R404A, charge >= 5 kg, no check in 12 months -> fgas_due and r404a together", () => {
  const draft = computeDraft(ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8.03, dernierControle: "2022-12-24" }), { parts: [], durationMin: 60 }, lookups);
  assert.deepEqual(draft.flags.map((f) => f.code), ["no_contract", "fgas_due", "r404a"]);
});

test("flag quote_needed: from the note or from the result", () => {
  const fromNote = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 60, quoteNeeded: true }, lookups);
  assert.ok(flag(fromNote, "quote_needed"));
  const fromResult = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 60, resultat: "devis_a_faire" }, lookups);
  assert.ok(flag(fromResult, "quote_needed"));
  const lyonWording = computeDraft(ctxNoContract("LYON"), { parts: [], durationMin: 60, resultat: "devis a faire" }, lookups);
  assert.ok(flag(lyonWording, "quote_needed"));
  const none = computeDraft(ctxNoContract("IDF"), { parts: [], durationMin: 60, resultat: "resolu", quoteNeeded: false }, lookups);
  assert.equal(flag(none, "quote_needed"), null);
});

test("every flag has a code, a short label and a French detail", () => {
  const draft = computeDraft(
    ctxNoContract("IDF", {}, { fluide: "R404A", chargeKg: 8.03, dernierControle: null }),
    { parts: [], durationMin: 60, quoteNeeded: true },
    lookups
  );
  assert.deepEqual(draft.flags.map((f) => f.code), ["no_contract", "fgas_due", "r404a", "quote_needed"]);
  for (const f of draft.flags) {
    assert.ok(f.label.length > 3);
    assert.ok(f.detail.length > 20);
    assert.ok("amountHt" in f);
  }
});

// ---------- auditInvoice ----------

function ctxLY265271() {
  return {
    job: {
      id: "LY26-5271", source: "history", date: "2026-11-02", creneau: null, agence: "Vénissieux", region: "LYON",
      type: "revisite", isReturn: true, priorite: "P2", technicien: "SFO", pieceAttendue: null, origine: null,
      notes: null, clientRef: "411LY1406", clientNom: "Cuisine centrale Tour Horizon Centre 35",
      recorded: { durationMin: 27, resultat: "resolu", compteRendu: "Rearmement securite HP, condenseur encrasse nettoye. OK.", parts: [] },
    },
    client: { ref: "411LY1406", nom: "Cuisine centrale Tour Horizon Centre 35", region: "LYON" },
    machine: machine({
      id: "EQ-267247", clientRef: "411LY1406", type: "Saladette / table réfrigérée", marque: "Frigonord", modele: "FRI-S/274",
      numeroSerie: "FR17649249", dateMiseEnService: "2017-07-19", venduParBrevane: false, fluide: "R404A", chargeKg: 0.27,
      contratId: "CT-LY-1301", dernierControle: null, localisation: "cour",
    }),
    contract: {
      id: "CT-LY-1301", clientRef: "411LY1406", formule: "Essentiel", dateDebut: "2017-05-01", dateFin: null, reconduction: "tacite",
      prixAnnuelHt: 1260, nbEquipements: 15, statut: "actif", dernierRenouvellement: "2026-05-01", activeOnJobDate: true, coversMachine: true,
    },
    coverage: { active: true, formule: "Essentiel", reason: "Contrat CT-LY-1301 (Essentiel) actif" },
    invoices: [{ numero: "LY-F2026-04095", date: "2026-11-18", clientRef: "411LY1406", nature: "INTERVENTION", interventionId: "LY26-5271", contratId: null, montantHt: 86, montantTtc: 103.2, echeance: "2026-12-18", regleLe: null, relances: 0, region: "LYON" }],
  };
}

test("auditInvoice: LY26-5271, active Essentiel, return, 27 min, invoiced 86.00 -> 86 over-billed", () => {
  const ctx = ctxLY265271();
  const draft = computeDraft(ctx, { parts: [], durationMin: 27, leakCheck: false, resultat: "resolu", quoteNeeded: false }, lookups);
  assertLinesWellFormed(draft);
  assert.equal(draft.totalHt, 0);
  const labour = one(draft, "labour");
  assert.equal(labour.billed, false);
  assert.equal(labour.blocked, true);
  assert.equal(labour.fullHt, 86);

  const audit = auditInvoice(ctx, draft, 86.0);
  assert.equal(audit.invoicedHt, 86);
  assert.equal(audit.dueHt, 0);
  assert.equal(audit.overBilledHt, 86);
  assert.deepEqual(audit.blockedLines.map((l) => l.kind).sort(), ["labour", "travel"]);
  assert.deepEqual(audit.matchedLines.map((l) => l.kind), ["labour"]);
  assert.ok(audit.flag);
  assert.equal(audit.flag.code, "over_billing");
  assert.equal(audit.flag.amountHt, 86);
  assert.match(audit.flag.detail, /LY-F2026-04095/);
  assert.match(audit.flag.detail, /LY26-5271/);
  assert.match(audit.flag.detail, /86,00/);
  assert.match(audit.flag.detail, /facturés à tort/);
  assert.match(audit.flag.detail, /CT-LY-1301/);
  assert.match(audit.flag.detail, /Essentiel/);
  assert.match(audit.flag.detail, /Main-d'œuvre/);
  assert.ok(!audit.flag.detail.includes(String.fromCharCode(0x2014)));
  // r404a is raised (0.27 kg of R404A) but not fgas_due (charge under 5 kg)
  assert.ok(flag(draft, "r404a"));
  assert.equal(flag(draft, "fgas_due"), null);
});

test("auditInvoice: falls back on the invoices of the context when no amount is given", () => {
  const ctx = ctxLY265271();
  const draft = computeDraft(ctx, { parts: [], durationMin: 27 }, lookups);
  assert.equal(auditInvoice(ctx, draft, null).overBilledHt, 86);
});

test("auditInvoice: a correct invoice raises no flag, an under-billed one is reported", () => {
  const ctx = ctxNoContract("IDF");
  const draft = computeDraft(ctx, { parts: [], durationMin: 70 }, lookups);
  const ok = auditInvoice(ctx, draft, 217);
  assert.equal(ok.overBilledHt, 0);
  assert.equal(ok.flag, null);
  assert.deepEqual(ok.blockedLines, []);
  const under = auditInvoice(ctx, draft, 171);
  assert.equal(under.overBilledHt, 0);
  assert.equal(under.underBilledHt, 46);
  assert.equal(under.flag, null);
});

test("auditInvoice: return travel billed to an out-of-contract client is over-billing too", () => {
  const ctx = ctxExpiredReturn();
  const draft = computeDraft(ctx, { parts: [pump], durationMin: 70 }, lookups);
  const audit = auditInvoice(ctx, draft, 263.48 + 69);
  assert.equal(audit.dueHt, 263.48);
  assert.equal(audit.overBilledHt, 69);
  assert.deepEqual(audit.matchedLines.map((l) => l.kind), ["travel"]);
  assert.match(audit.flag.detail, /règle tarifaire/);
});
