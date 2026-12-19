// Billing rules for Brévane interventions. Pure functions: no file access, no network, no LLM.
// Sources: data/documents/grille_tarifaire_2026.md (rate card), conditions_contrats_2026.md
// (what each contract tier includes, return visits, absent client), garanties_fabricants.md
// (manufacturer warranty claims), memo_fluides_frigorigenes_2026.md (leak checks).
import { round2, euro, frDate, addMonths, addDays, daysBetween } from "./csv.js";

/** Rate card 2026, euros HT. */
export const RATES = {
  IDF: { travel: 79, labourHour: 92, leakCheck: 145 },
  LYON: { travel: 69, labourHour: 86, leakCheck: 135 },
};
export const VAT = 0.2;
export const WARRANTY_LABOUR_ALLOWANCE = 65;
export const WARRANTY_CLAIM_DAYS = 60;

/** Catalogue price of a contract per year: base + perMachine for each machine. */
export const CONTRACT_CATALOGUE = {
  Essentiel: { base: 480, perMachine: 60 },
  Confort: { base: 890, perMachine: 110 },
  Premium: { base: 1450, perMachine: 190 },
};

/** Global warming potential per refrigerant (memo fluides 2026), used only to word the leak check flag. */
export const FLUID_GWP = { R404A: 3922, R134A: 1430, R452A: 2140, R449A: 1397, R290: 3, R744: 1 };

const REGION_LABEL = { IDF: "Île-de-France", LYON: "Lyon" };
const TIERS = ["Essentiel", "Confort", "Premium"];

// Preventive visits included per contract year (conditions_contrats_2026.md, "Visites préventives").
export const PREVENTIVE_VISITS_PER_YEAR = { Essentiel: 1, Confort: 2, Premium: 2 };

/**
 * A preventive visit beyond what the formula includes this contract year. The contract only pays
 * for the included visits, so an extra one is billed at the 2026 grid. ctx.preventive comes from data.js.
 */
function extraPreventive(ctx, cov) {
  const job = ctx.job || {};
  const p = ctx.preventive;
  if (job.type !== "preventive" || !cov.active || !p || !Array.isArray(p.done)) return null;
  const allowed = PREVENTIVE_VISITS_PER_YEAR[cov.formule];
  if (!allowed || p.done.length < allowed) return null;
  const many = p.done.length > 1;
  const done = p.done.map((v) => `${frDate(v.date)} (${v.id})`).join(", ");
  const why =
    `visite préventive n°${p.done.length + 1} de l'année contractuelle (du ${frDate(p.yearStart)} au ${frDate(p.yearEnd)}) : ` +
    `la formule ${cov.formule} en inclut ${allowed} par an, déjà faite${many ? "s les" : " le"} ${done}`;
  return { allowed, why };
}

// ---------- small helpers ----------

const norm = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();

/** 1.5 -> "1,5" ; 2 -> "2" */
const frNum = (n) => String(round2(n)).replace(".", ",");

const hoursText = (h) => `${frNum(h)} h`;

function regionOf(ctx) {
  const job = ctx?.job || {};
  if (job.region === "IDF" || job.region === "LYON") return job.region;
  const agence = norm(job.agence || ctx?.machine?.agence);
  if (agence.startsWith("gennevilliers")) return "IDF";
  if (agence.startsWith("venissieux")) return "LYON";
  const ref = String(job.clientRef || ctx?.client?.ref || "");
  if (ref.startsWith("411LY")) return "LYON";
  return "IDF";
}

function normResultat(raw) {
  return norm(raw).replace(/[\s-]+/g, "_");
}

function qtyOf(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/**
 * Billed labour hours: per started half hour, one hour minimum.
 * 70 -> 1.5, 55 -> 1, 30 -> 1, 61 -> 1.5, 120 -> 2. Missing or zero duration -> 1 (a visit happened).
 */
export function billedHours(durationMin) {
  const min = Number(durationMin);
  if (!Number.isFinite(min) || min <= 0) return 1;
  return Math.max(1, Math.ceil(min / 30) / 2);
}

/**
 * Reads the contract situation of the job and returns a ready-to-print French status.
 * active = the job is covered by an active contract of a known tier.
 */
function coverageOf(ctx) {
  const contract = ctx?.contract || null;
  const coverage = ctx?.coverage || null;
  const jobDate = ctx?.job?.date || null;
  const machine = ctx?.machine || null;

  let active;
  if (coverage && typeof coverage.active === "boolean") active = coverage.active;
  else active = Boolean(contract && contract.activeOnJobDate && (contract.coversMachine || !machine));

  const formule = active ? coverage?.formule || contract?.formule || null : null;
  if (active && !TIERS.includes(formule)) active = false;

  const name = contract ? `Contrat ${contract.id}${contract.formule ? ` (${contract.formule})` : ""}` : null;

  if (active) {
    return { active: true, formule, contract, status: `${name || `Contrat ${formule}`} actif`, endDate: null };
  }

  if (!contract) {
    const what = machine ? "Aucun contrat pour cet équipement" : "Aucun contrat pour ce client";
    return { active: false, formule: null, contract: null, status: what, endDate: null };
  }

  const statut = norm(contract.statut);
  const ended = contract.dateFin && (!jobDate || contract.dateFin < jobDate);
  let status;
  if (contract.activeOnJobDate && machine && contract.coversMachine === false) {
    status = `${name} actif, mais l'équipement ${machine.id} n'y est pas rattaché`;
  } else if (statut.startsWith("resili")) {
    status = `${name} résilié${contract.dateFin ? ` le ${frDate(contract.dateFin)}` : ""}`;
  } else if (ended || statut.startsWith("echu")) {
    status = `${name} échu${contract.dateFin ? ` le ${frDate(contract.dateFin)}` : ""}`;
  } else if (contract.dateDebut && jobDate && contract.dateDebut > jobDate) {
    status = `${name} pas encore commencé (début le ${frDate(contract.dateDebut)})`;
  } else {
    status = `${name} non actif à la date de l'intervention`;
  }
  return { active: false, formule: null, contract, status, endDate: contract.dateFin || null };
}

function line(kind, ref, label, qty, unit, unitHt, billed, blocked, rule) {
  const fullHt = round2(qty * unitHt);
  return {
    kind,
    ref,
    label,
    qty,
    unit,
    unitHt: round2(unitHt),
    fullHt,
    totalHt: billed ? fullHt : 0,
    billed,
    blocked: billed ? false : blocked,
    rule,
  };
}

// ---------- the four kinds of lines ----------

function travelLine(ctx, cov, region, absent) {
  const job = ctx.job || {};
  const price = RATES[region].travel;
  const label = `Déplacement (forfait ${REGION_LABEL[region]})`;
  const notBilled = `${euro(price)} non facturés.`;
  const mk = (billed, blocked, rule) => line("travel", null, label, 1, "forfait", price, billed, blocked, rule);

  if (job.type === "visite") {
    return mk(false, false, `Visite avant devis : offerte selon la grille tarifaire 2026. ${notBilled}`);
  }
  if (job.type === "installation") {
    return mk(false, false, `Installation : facturée à part sur le devis accepté, pas à la grille de dépannage. ${notBilled}`);
  }
  if (job.type === "controle_fluide") {
    return mk(false, false, `Contrôle d'étanchéité : le forfait comprend le déplacement. ${notBilled}`);
  }
  if (job.isReturn) {
    const origin = job.origine ? ` (suite de l'intervention ${job.origine})` : "";
    return mk(
      false,
      false,
      `Retour${origin} : le déplacement d'un retour n'est jamais refacturé, pour aucun client. C'est une règle tarifaire, pas un avantage du contrat. ${notBilled}`
    );
  }
  const extra = absent ? null : extraPreventive(ctx, cov);
  if (extra) {
    return mk(true, false, `${cov.status}, ${extra.why}. Visite en plus facturée à la grille : forfait ${REGION_LABEL[region]} ${euro(price)}.`);
  }
  if (cov.active) {
    const why = absent ? "client absent, un client sous contrat ne paie rien" : `déplacement inclus dans la formule ${cov.formule}`;
    return mk(false, true, `${cov.status} : ${why}. ${notBilled}`);
  }
  const why = absent ? "client absent au rendez-vous, le déplacement reste dû" : "hors contrat, déplacement facturé";
  return mk(true, false, `${cov.status} : ${why}, forfait ${REGION_LABEL[region]} ${euro(price)}.`);
}

function labourLine(ctx, cov, region, durationMin, absent) {
  const job = ctx.job || {};
  const rate = RATES[region].labourHour;
  const known = Number.isFinite(Number(durationMin)) && Number(durationMin) > 0;
  const hours = billedHours(durationMin);
  const full = round2(hours * rate);
  const calc = `${hoursText(hours)} x ${euro(rate)} = ${euro(full)}`;
  const basis = known
    ? `${Math.round(Number(durationMin))} min sur site, facturé par demi-heure entamée avec une heure minimum`
    : "durée non renseignée, minimum d'une heure appliqué";
  const label = known ? `Main-d'œuvre (${Math.round(Number(durationMin))} min, soit ${hoursText(hours)})` : `Main-d'œuvre (${hoursText(hours)} minimum)`;
  const mk = (billed, blocked, rule) => line("labour", null, label, hours, "h", rate, billed, blocked, rule);
  const notBilled = `${calc} non facturés.`;

  if (absent) {
    return line("labour", null, "Main-d'œuvre (client absent)", 0, "h", rate, false, false, "Client absent au rendez-vous : aucune main-d'œuvre réalisée, rien à facturer sur cette ligne.");
  }
  if (job.type === "visite") {
    return mk(false, false, `Visite avant devis : offerte selon la grille tarifaire 2026. ${notBilled}`);
  }
  if (job.type === "installation") {
    return mk(false, false, `Installation : facturée à part sur le devis accepté, pas à la grille de dépannage. ${notBilled}`);
  }
  if (job.type === "controle_fluide") {
    return mk(false, false, `Contrôle d'étanchéité : le forfait comprend la main-d'œuvre. ${notBilled}`);
  }
  if (job.isReturn) {
    if (cov.active) {
      return mk(
        false,
        true,
        `Retour sous ${lowerFirst(cov.status)} : la main-d'œuvre d'un retour n'est facturée qu'aux clients hors contrat (règle tarifaire). ${notBilled}`
      );
    }
    return mk(true, false, `Retour, ${lowerFirst(cov.status)} : hors contrat, la main-d'œuvre du retour est facturée, ${calc} (${basis}).`);
  }
  if (cov.active) {
    if (job.type === "preventive") {
      const extra = extraPreventive(ctx, cov);
      if (extra) return mk(true, false, `${cov.status}, ${extra.why}. Visite en plus facturée à la grille, ${calc} (${basis}).`);
      return mk(false, true, `${cov.status} : visite préventive incluse dans la formule ${cov.formule}. ${notBilled}`);
    }
    if (cov.formule === "Essentiel") {
      return mk(true, false, `${cov.status} : la formule Essentiel n'inclut pas la main-d'œuvre de dépannage, elle est facturée, ${calc} (${basis}).`);
    }
    return mk(false, true, `${cov.status} : main-d'œuvre incluse dans la formule ${cov.formule}. ${notBilled}`);
  }
  return mk(true, false, `${cov.status} : hors contrat, main-d'œuvre facturée, ${calc} (${basis}).`);
}

function partLine(cov, part, qty) {
  const unit = Number(part.prixVenteHt);
  const full = round2(qty * unit);
  const calc = `${frNum(qty)} x ${euro(unit)} = ${euro(full)}`;
  const label = part.libelle ? String(part.libelle).trim() : part.ref;
  const mk = (billed, blocked, rule) => line("part", part.ref, label, qty, "u", unit, billed, blocked, rule);

  if (cov.active && cov.formule === "Premium") {
    return mk(false, true, `${cov.status} : pièces incluses dans la formule Premium. ${calc} non facturés.`);
  }
  if (cov.active) {
    return mk(true, false, `${cov.status} : la formule ${cov.formule} n'inclut pas les pièces, facturée au prix de vente du catalogue, ${calc}.`);
  }
  return mk(true, false, `${cov.status} : hors contrat, pièce facturée au prix de vente du catalogue, ${calc}.`);
}

function leakCheckLine(cov, region) {
  const price = RATES[region].leakCheck;
  const label = "Contrôle d'étanchéité réglementaire (forfait)";
  if (cov.active) {
    return line(
      "leak_check",
      null,
      label,
      1,
      "forfait",
      price,
      false,
      true,
      `${cov.status} : le contrôle d'étanchéité réglementaire est inclus dans toutes les formules. ${euro(price)} non facturés.`
    );
  }
  return line(
    "leak_check",
    null,
    label,
    1,
    "forfait",
    price,
    true,
    false,
    `${cov.status} : hors contrat, contrôle d'étanchéité facturé au forfait ${REGION_LABEL[region]}, ${euro(price)}.`
  );
}

function lowerFirst(s) {
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

// ---------- warranty ----------

function monthsFor(warrantyMonths, marque) {
  if (!warrantyMonths || !marque) return null;
  const key = norm(marque);
  for (const [brand, months] of Object.entries(warrantyMonths)) {
    if (norm(brand) === key) {
      const n = Number(months);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
  }
  return null;
}

/**
 * True when the catalogue family is a consumable excluded from manufacturer warranty.
 * Accepts either catalogue family codes ("FILTR") or the memo wording ("filtres", "thermostats universels").
 */
export function isExcludedFamily(famille, excludedFamilies) {
  const fam = norm(famille);
  if (!fam) return false;
  for (const raw of excludedFamilies || []) {
    const ex = norm(raw).split(/\s+/)[0];
    if (!ex) continue;
    if (fam === ex) return true;
    if (fam.length >= 4 && ex.length >= 4 && (ex.startsWith(fam.slice(0, 4)) || fam.startsWith(ex.slice(0, 4)))) return true;
  }
  return false;
}

function warrantyFor(ctx, part, qty, lookups) {
  const machine = ctx.machine;
  const jobDate = ctx.job?.date;
  if (!machine || !jobDate || !machine.dateMiseEnService) return null;
  if (!part.marque || !machine.marque || norm(part.marque) !== norm(machine.marque)) return null;
  const months = monthsFor(lookups.warrantyMonths, machine.marque);
  if (!months) return null;
  if (isExcludedFamily(part.famille, lookups.warrantyExcludedFamilies)) return null;
  const purchase = Number(part.prixAchatHt);
  if (!Number.isFinite(purchase)) return null;

  const warrantyEnds = addMonths(machine.dateMiseEnService, months);
  if (jobDate > warrantyEnds || jobDate < machine.dateMiseEnService) return null;

  const partsHt = round2(purchase * qty);
  const claimHt = round2(partsHt + WARRANTY_LABOUR_ALLOWANCE);
  const claimDeadline = addDays(jobDate, WARRANTY_CLAIM_DAYS);
  const today = lookups.today || null;
  const daysLeft = today ? daysBetween(today, claimDeadline) : null;
  const expired = daysLeft !== null && daysLeft < 0;
  const machineLabel = [machine.type, machine.marque, machine.modele].filter(Boolean).join(" ");
  const serial = machine.numeroSerie ? `, n° de série ${machine.numeroSerie}` : "";
  const libelle = part.libelle ? String(part.libelle).trim() : part.ref;

  const text =
    `Demande de garantie ${machine.marque} : pièce ${part.ref} (${libelle}), quantité ${frNum(qty)}, ` +
    `posée le ${frDate(jobDate)} sur ${machineLabel} (${machine.id}${serial}). ` +
    `Équipement mis en service le ${frDate(machine.dateMiseEnService)}, garantie pièces ${months} mois, valable jusqu'au ${frDate(warrantyEnds)}. ` +
    `Montant à réclamer : ${euro(partsHt)} de prix d'achat + ${euro(WARRANTY_LABOUR_ALLOWANCE)} de forfait main-d'œuvre = ${euro(claimHt)} HT. ` +
    (expired
      ? `Délai dépassé : la demande devait partir avant le ${frDate(claimDeadline)} (${WARRANTY_CLAIM_DAYS} jours après la pose), le fabricant la refusera.`
      : `Demande à envoyer avant le ${frDate(claimDeadline)} (${WARRANTY_CLAIM_DAYS} jours après la pose), après c'est un refus systématique.`);

  return {
    partRef: part.ref,
    libelle,
    marque: part.marque,
    qty,
    claimHt,
    fittedOn: jobDate,
    claimDeadline,
    warrantyEnds,
    daysLeft,
    expired,
    text,
  };
}

// ---------- flags ----------

function contractPrice(formule, machines) {
  const c = CONTRACT_CATALOGUE[formule];
  return c ? round2(c.base + c.perMachine * machines) : null;
}

function noContractFlag(cov) {
  const old = cov.contract;
  const n = old && Number(old.nbEquipements) > 0 ? Number(old.nbEquipements) : 1;
  const plural = n > 1 ? "s" : "";
  const ess = CONTRACT_CATALOGUE.Essentiel;
  const price = contractPrice("Essentiel", n);
  let detail =
    `${cov.status} : intervention facturée au tarif hors contrat. ` +
    `Proposer un contrat : la formule Essentiel est au prix catalogue de ${euro(ess.base)} HT par an + ${euro(ess.perMachine)} par équipement, ` +
    `soit ${euro(price)} HT par an pour ${n} équipement${plural}`;
  detail += old && n > 1 ? " (parc de l'ancien contrat)." : ".";
  if (old && TIERS.includes(old.formule) && old.formule !== "Essentiel") {
    detail += ` Reprise de l'ancienne formule ${old.formule} : ${euro(contractPrice(old.formule, n))} HT par an au prix catalogue.`;
  }
  return { code: "no_contract", label: "Client hors contrat", detail, amountHt: price };
}

function fgasFlag(ctx, cov, region) {
  const m = ctx.machine;
  if (!m || !m.fluide) return null;
  const charge = Number(m.chargeKg);
  if (m.chargeKg === null || m.chargeKg === undefined || m.chargeKg === "" || !Number.isFinite(charge) || charge < 5) return null;
  const jobDate = ctx.job?.date;
  const last = m.dernierControle || null;
  if (last && jobDate && last >= addMonths(jobDate, -12)) return null;

  const price = RATES[region].leakCheck;
  const gwp = FLUID_GWP[String(m.fluide).toUpperCase()];
  const teq = gwp ? ` (${frNum(round2((charge * gwp) / 1000))} t éq. CO2)` : "";
  const when = last
    ? `dernier contrôle d'étanchéité le ${frDate(last)}, soit plus de 12 mois avant le ${frDate(jobDate)}`
    : "aucun contrôle d'étanchéité enregistré";
  const what = cov.active
    ? `Le contrôle est inclus dans le contrat (${lowerFirst(cov.status)}) : à planifier sans facturation.`
    : `Client hors contrat : proposer le contrôle au forfait ${REGION_LABEL[region]} de ${euro(price)} HT.`;
  return {
    code: "fgas_due",
    label: "Contrôle d'étanchéité à faire",
    detail: `Équipement ${m.id} : ${frNum(charge)} kg de ${m.fluide}${teq}, ${when}. Contrôle obligatoire au moins tous les 12 mois. ${what}`,
    amountHt: cov.active ? 0 : price,
  };
}

function r404aFlag(ctx) {
  const m = ctx.machine;
  if (!m || String(m.fluide || "").toUpperCase() !== "R404A") return null;
  const label = [m.type, m.marque, m.modele].filter(Boolean).join(" ");
  return {
    code: "r404a",
    label: "Fluide R404A : remplacement à proposer",
    detail: `Équipement ${m.id}${label ? ` (${label})` : ""} au R404A : la recharge en fluide neuf est interdite depuis 2025. À la prochaine fuite la machine ne pourra plus être rechargée : proposer un devis de remplacement.`,
    amountHt: null,
  };
}

// ---------- public API ----------

/**
 * Builds the invoice draft, warranty claims and sales flags for one job.
 * @param ctx     job context (see CONTRACT.md, `Ctx`)
 * @param input   { parts: [{ref, qty}], durationMin, leakCheck, resultat, quoteNeeded }
 * @param lookups { catalogue: Map<ref, Part>, warrantyMonths, warrantyExcludedFamilies, today }
 */
export function computeDraft(ctx, input, lookups) {
  ctx = ctx || {};
  input = input || {};
  lookups = lookups || {};
  const job = ctx.job || {};
  const region = regionOf(ctx);
  const cov = coverageOf(ctx);
  const resultat = normResultat(input.resultat);
  const absent = resultat === "client_absent";
  const catalogue = lookups.catalogue instanceof Map ? lookups.catalogue : new Map();

  const lines = [];
  const unresolvedParts = [];
  const warranty = [];

  lines.push(travelLine(ctx, cov, region, absent));
  lines.push(labourLine(ctx, cov, region, input.durationMin, absent));

  for (const item of Array.isArray(input.parts) ? input.parts : []) {
    if (!item) continue;
    const ref = item.ref ? String(item.ref).trim() : null;
    const part = ref ? catalogue.get(ref) || catalogue.get(ref.toUpperCase()) : null;
    if (!part) {
      unresolvedParts.push({ ...item, reason: ref ? `Référence ${ref} absente du catalogue : pièce non facturée, à confirmer` : "Pièce sans référence catalogue : non facturée, à confirmer" });
      continue;
    }
    if (!Number.isFinite(Number(part.prixVenteHt))) {
      unresolvedParts.push({ ...item, reason: `Référence ${part.ref} sans prix de vente au catalogue : pièce non facturée, à confirmer` });
      continue;
    }
    const qty = qtyOf(item.qty);
    lines.push(partLine(cov, part, qty));
    const claim = warrantyFor(ctx, part, qty, lookups);
    if (claim) warranty.push(claim);
  }

  const leakDone = Boolean(input.leakCheck) || job.type === "controle_fluide";
  if (leakDone) lines.push(leakCheckLine(cov, region));

  const totalHt = round2(lines.reduce((sum, l) => sum + l.totalHt, 0));
  const tva = round2(totalHt * VAT);
  const totalTtc = round2(totalHt + tva);

  const flags = [];
  if (!cov.active) flags.push(noContractFlag(cov));
  const extra = absent ? null : extraPreventive(ctx, cov);
  if (extra) {
    const billedHt = round2(lines.filter((l) => l.kind === "travel" || l.kind === "labour").reduce((s, l) => s + l.totalHt, 0));
    let detail = `V${extra.why.slice(1)}. Cette visite en plus était offerte : ${euro(billedHt)} HT facturés (déplacement et main-d'œuvre à la grille 2026).`;
    if (cov.formule === "Essentiel") detail += " Si le client veut deux visites par an, proposer la formule Confort (2 visites incluses).";
    flags.push({ code: "extra_preventive", label: "Visite préventive en plus du contrat", detail, amountHt: billedHt });
  }
  if (!leakDone) {
    const fgas = fgasFlag(ctx, cov, region);
    if (fgas) flags.push(fgas);
  }
  const r404a = r404aFlag(ctx);
  if (r404a) flags.push(r404a);
  if (input.quoteNeeded || resultat === "devis_a_faire") {
    const m = ctx.machine;
    const label = m ? [m.type, m.marque, m.modele].filter(Boolean).join(" ") : "";
    flags.push({
      code: "quote_needed",
      label: "Devis à faire",
      detail: `Le technicien signale un devis à établir${label ? ` pour ${label}` : ""}${job.clientNom ? ` chez ${job.clientNom}` : ""}. La visite avant devis est offerte (grille tarifaire 2026).`,
      amountHt: null,
    });
  }

  return { lines, totalHt, tva, totalTtc, unresolvedParts, warranty, flags };
}

/** Smallest set of lines whose full prices add up exactly to the amount, or null. */
function linesSummingTo(candidates, amount) {
  const n = Math.min(candidates.length, 12);
  let best = null;
  for (let mask = 1; mask < 1 << n; mask++) {
    let sum = 0;
    const picked = [];
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) {
        sum += candidates[i].fullHt;
        picked.push(candidates[i]);
      }
    }
    if (Math.abs(round2(sum) - amount) < 0.005 && (!best || picked.length < best.length)) best = picked;
  }
  return best;
}

/**
 * Compares an invoice that was really sent with what the rules say is due.
 * @returns { invoicedHt, dueHt, overBilledHt, underBilledHt, blockedLines, matchedLines, flag }
 */
export function auditInvoice(ctx, draft, invoicedHt) {
  ctx = ctx || {};
  const invoices = Array.isArray(ctx.invoices) ? ctx.invoices : [];
  let invoiced = Number(invoicedHt);
  if (invoicedHt === null || invoicedHt === undefined || !Number.isFinite(invoiced)) {
    invoiced = invoices.reduce((sum, inv) => sum + (Number(inv.montantHt) || 0), 0);
  }
  invoiced = round2(invoiced);
  const dueHt = round2(draft?.totalHt || 0);
  const overBilledHt = round2(Math.max(0, invoiced - dueHt));
  const underBilledHt = round2(Math.max(0, dueHt - invoiced));
  const isReturn = Boolean(ctx.job?.isReturn);
  const lines = Array.isArray(draft?.lines) ? draft.lines : [];
  const blockedLines = lines.filter(
    (l) => l.blocked === true || (isReturn && (l.kind === "travel" || l.kind === "labour") && !l.billed)
  );

  let flag = null;
  let matchedLines = [];
  if (overBilledHt > 0) {
    const candidates = blockedLines.filter((l) => l.fullHt > 0);
    matchedLines = linesSummingTo(candidates, overBilledHt) || [];
    const named = matchedLines.length ? matchedLines : candidates;
    const numero = invoices.length === 1 ? ` ${invoices[0].numero}` : "";
    const jobId = ctx.job?.id ? ` pour l'intervention ${ctx.job.id}` : "";
    let detail =
      `Facture${numero}${jobId} : ${euro(invoiced)} HT facturés, ${euro(dueHt)} HT dus selon les règles, ` +
      `soit ${euro(overBilledHt)} HT facturés à tort.`;
    if (named.length) {
      const intro = matchedLines.length
        ? named.length > 1 ? " Lignes facturées à tort : " : " Ligne facturée à tort : "
        : " Lignes qui ne doivent pas être facturées : ";
      detail += intro + named.map((l) => `${l.label}, ${euro(l.fullHt)}. ${l.rule}`).join(" ");
    }
    flag = { code: "over_billing", label: "Surfacturation bloquée", detail, amountHt: overBilledHt };
  }

  return { invoicedHt: invoiced, dueHt, overBilledHt, underBilledHt, blockedLines, matchedLines, flag };
}
