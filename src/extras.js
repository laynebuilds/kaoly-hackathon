// Extras: contract renewals, quotes and late payments.
// Reads the exports directly through src/csv.js, once at import.
// Everything is simulated: nothing is ever sent, a "send" only writes an
// outbox entry or a downloadable CSV.
import express from "express";
import fs from "node:fs";
import path from "node:path";
import {
  loadCsv, frNumber, isoDate, durationMin, daysBetween, addMonths, euro, frDate, round2, DATA_DIR,
} from "./csv.js";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const COMPANY = "Brévane";
const AGENCY = { IDF: "Gennevilliers", LYON: "Vénissieux" };

const regionOf = (clientRef, agence) => {
  if (agence === "Gennevilliers") return "IDF";
  if (agence === "Vénissieux") return "LYON";
  if (/^411LY/.test(clientRef || "")) return "LYON";
  if (/^CLI-/.test(clientRef || "")) return "IDF";
  return null;
};

const norm = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

// Long dashes are built from their code points so that none appears in this file.
const LONG_DASHES = new RegExp(`[${String.fromCharCode(0x2014, 0x2013)}]`, "g");
const BOM = String.fromCharCode(0xfeff);

/** Report text shortened for a list, without the long dash the UI forbids. */
function shortText(raw, max = 140) {
  const s = String(raw || "").replace(LONG_DASHES, "-").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 3).trimEnd()}...`;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const isIso = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

function readDoc(name) {
  try {
    return fs.readFileSync(path.join(DATA_DIR, "documents", name), "utf8");
  } catch {
    return "";
  }
}

/** Markdown table rows as arrays of trimmed cells. */
function tableRows(markdown) {
  return markdown
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith("|"))
    .map((line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()))
    .filter((cells) => !cells.every((c) => /^:?-*:?$/.test(c)));
}

// ---------------------------------------------------------------------------
// Reference documents: rate card and contract terms
// ---------------------------------------------------------------------------

// Fallback values are the 2026 rate card; the file is parsed first.
const RATES = { IDF: { travel: 79, labourHour: 92 }, LYON: { travel: 69, labourHour: 86 } };
{
  const firstAmount = (cell) => {
    const m = String(cell || "").match(/(\d+(?:[.,]\d+)?)\s*€/);
    return m ? frNumber(m[1]) : null;
  };
  for (const cells of tableRows(readDoc("grille_tarifaire_2026.md"))) {
    const label = norm(cells[0]);
    const idf = firstAmount(cells[1]);
    const lyon = firstAmount(cells[2]);
    if (idf === null || lyon === null) continue;
    if (label.startsWith("deplacement")) { RATES.IDF.travel = idf; RATES.LYON.travel = lyon; }
    if (label.startsWith("main-d") && label.includes("heure")) {
      RATES.IDF.labourHour = idf; RATES.LYON.labourHour = lyon;
    }
  }
}

// What each formula includes, straight from the contract terms table.
const FORMULA_TERMS = { Essentiel: {}, Confort: {}, Premium: {} };
{
  const rows = tableRows(readDoc("conditions_contrats_2026.md"));
  const header = rows.find((cells) => cells.includes("Essentiel") && cells.includes("Premium"));
  if (header) {
    for (const cells of rows) {
      if (cells === header || !cells[0] || cells.length !== header.length) continue;
      header.forEach((name, i) => {
        if (FORMULA_TERMS[name] && cells[i]) FORMULA_TERMS[name][cells[0]] = cells[i];
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Data, loaded once
// ---------------------------------------------------------------------------

const clients = new Map();
for (const r of loadCsv("crm/clients_idf_sellsy.csv")) {
  clients.set(r.id_client, {
    ref: r.id_client, nom: r.raison_sociale, ville: r.ville, codePostal: r.code_postal, adresse: r.adresse,
    siret: r.siret, telephone: r.telephone, email: r.email, contact: r.contact_principal, region: "IDF",
  });
}
for (const r of loadCsv("crm/clients_lyon_ebp.csv")) {
  clients.set(r.Code, {
    ref: r.Code, nom: r.Nom, ville: r.Ville, codePostal: r.CP, adresse: r["Adresse 1"],
    siret: r.Siret, telephone: r["Tél"], email: "", contact: "", region: "LYON",
  });
}

const contracts = new Map();
for (const r of loadCsv("contrats/contrats_maintenance.csv")) {
  contracts.set(r.contrat_id, {
    id: r.contrat_id,
    clientRef: r.client_ref,
    formule: r.formule,
    dateDebut: isoDate(r.date_debut),
    reconduction: r.reconduction,
    prixAnnuelHt: frNumber(r.prix_annuel_ht) ?? 0,
    nbEquipements: Number(r.nb_equipements) || 0,
    dateFin: isoDate(r.date_fin),
    statut: r.statut,
    dernierRenouvellement: isoDate(r.dernier_renouvellement),
  });
}
const activeContracts = [...contracts.values()].filter((c) => c.statut === "actif" && c.dateDebut);

const machines = new Map();
const machinesByContract = new Map();
for (const r of loadCsv("parc/parc_equipements.csv")) {
  const m = {
    id: r.equipement_id, clientRef: r.client_ref, agence: r.agence, type: r.type, marque: r.marque,
    modele: r.modele, fluide: r.fluide || null, localisation: r.localisation || "", contratId: r.contrat_id || null,
  };
  machines.set(m.id, m);
  if (m.contratId) push(machinesByContract, m.contratId, m);
}

const TYPE_IDF = { visite_devis: "visite", controle_etancheite: "controle_fluide" };
const TYPE_LYON = {
  DEP: "depannage", RETOUR: "revisite", PREV: "preventive", INSTAL: "installation", VISITE: "visite", "CTRL FLUIDE": "controle_fluide",
};

const visitsByClient = new Map();          // clientRef -> visits, newest first
const jobIndex = new Map();                // job id -> { region, clientRef, equipementId }
const installMinutesByType = new Map();    // machine type -> on-site minutes of past installations
const installMinutesAll = [];

function recordInstall(equipementId, minutes) {
  if (!(minutes > 0)) return;
  installMinutesAll.push(minutes);
  const type = machines.get(equipementId)?.type;
  if (type) push(installMinutesByType, type, minutes);
}

for (const r of loadCsv("interventions/interventions_idf.csv")) {
  jobIndex.set(r.intervention_id, { region: "IDF", clientRef: r.client_ref, equipementId: r.equipement_id || null });
  if (r.statut === "annulee") continue;
  const date = isoDate(r.debut_intervention) || isoDate(r.date_demande);
  if (!date) continue;
  const type = TYPE_IDF[r.type] || r.type;
  if (type === "installation" && r.statut === "terminee") recordInstall(r.equipement_id, Number(r.duree_sur_site_min));
  push(visitsByClient, r.client_ref, {
    id: r.intervention_id,
    date,
    type,
    resultat: r.statut === "client_absent" ? "client_absent" : r.resultat || null,
    resume: shortText(r.compte_rendu),
  });
}
for (const r of loadCsv("interventions/interventions_lyon.csv")) {
  const equipementId = /^EQ-/.test(r["Matériel"]) ? r["Matériel"] : null;
  jobIndex.set(r["N° bon"], { region: "LYON", clientRef: r["Code client"], equipementId });
  if (r.Etat === "ANNULEE") continue;
  const date = isoDate(r["Date interv"]) || isoDate(r["Date demande"]);
  if (!date) continue;
  const type = TYPE_LYON[r.Type] || norm(r.Type);
  if (type === "installation" && r.Etat === "TERMINEE") recordInstall(equipementId, durationMin(r["Durée"]));
  push(visitsByClient, r["Code client"], {
    id: r["N° bon"],
    date,
    type,
    resultat: r.Etat === "CLIENT ABSENT" ? "client_absent" : (r["Résultat"] || "").replace(/ /g, "_") || null,
    resume: shortText(r.Observations),
  });
}
for (const list of visitsByClient.values()) list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

try {
  for (const r of loadCsv("interventions/interventions_planifiees.csv")) {
    jobIndex.set(r.planif_id, {
      region: regionOf(r.client_ref, r.agence), clientRef: r.client_ref, equipementId: r.equipement_id || null,
    });
  }
} catch {
  // The planned file is only used to find the region of a job: not fatal.
}

const invoices = new Map();
for (const r of loadCsv("finance/factures_idf_sage.csv")) {
  // Some Sage lines have no client code: recover it from the contract or the job.
  const clientRef = r.client_ref
    || contracts.get(r.contrat_id)?.clientRef
    || jobIndex.get(r.intervention_id)?.clientRef
    || "";
  invoices.set(r.numero, {
    numero: r.numero, region: "IDF", clientRef, clientLibelle: r.client_libelle || "",
    date: isoDate(r.date_facture), echeance: isoDate(r.date_echeance), regleLe: isoDate(r.date_reglement),
    montantHt: frNumber(r.montant_ht) ?? 0, montantTtc: frNumber(r.montant_ttc) ?? 0,
    relances: Number(r.nb_relances) || 0, nature: norm(r.nature),
  });
}
for (const r of loadCsv("finance/factures_lyon_ebp.csv")) {
  invoices.set(r["N° pièce"], {
    numero: r["N° pièce"], region: "LYON", clientRef: r["Code client"], clientLibelle: "",
    date: isoDate(r.Date), echeance: isoDate(r["Echéance"]), regleLe: isoDate(r["Réglée le"]),
    montantHt: frNumber(r["Total HT"]) ?? 0, montantTtc: frNumber(r["Total TTC"]) ?? 0,
    relances: Number(r.Relances) || 0, nature: norm(r.Nature),
  });
}
const openInvoices = [...invoices.values()].filter((inv) => !inv.regleLe && inv.echeance);

const quotes = loadCsv("commerce/devis.csv").map((r) => ({
  devisId: r.devis_id, agence: r.agence, clientRef: r.client_ref, dateDemande: isoDate(r.date_demande),
  objet: r.objet, montantHt: frNumber(r.montant_ht) ?? 0, statut: r.statut,
}));
const unsentQuotes = quotes.filter((q) => q.statut === "a_envoyer");

const catalogue = loadCsv("stock/catalogue_pieces.csv").map((r) => ({
  ref: r.ref, libelle: r.libelle, famille: r.famille, marque: r.marque, prixVenteHt: frNumber(r.prix_vente_ht) ?? 0,
}));

// ---------------------------------------------------------------------------
// In-memory state (lost on restart, by design)
// ---------------------------------------------------------------------------

const renewalState = new Map();   // contratId -> { status, letter }
const sentQuotes = new Map();     // devisId -> ISO date of the simulated send
const quoteDrafts = new Map();    // submissionId -> draft text
const paymentState = new Map();   // numero -> "reminded" | "handed_off"
const handoffs = new Map();       // numero -> { row, letter }

// ---------------------------------------------------------------------------
// Renewals
// ---------------------------------------------------------------------------

const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

function anniversaryIn(dateDebut, year) {
  const monthDay = dateDebut.slice(5);
  if (monthDay === "02-29" && !isLeap(year)) return `${year}-02-28`;
  return `${year}-${monthDay}`;
}

/** Next yearly anniversary of dateDebut, on or after today. */
function nextAnniversary(dateDebut, today) {
  const year = Number(today.slice(0, 4));
  let next = anniversaryIn(dateDebut, year);
  if (next < today) next = anniversaryIn(dateDebut, year + 1);
  if (next <= dateDebut) next = anniversaryIn(dateDebut, Number(dateDebut.slice(0, 4)) + 1);
  return next;
}

function visitsLastYear(clientRef, today) {
  const from = addMonths(today, -12);
  return (visitsByClient.get(clientRef) || []).filter((v) => v.date > from && v.date <= today);
}

const clientName = (ref, fallback) => clients.get(ref)?.nom || fallback || ref || "Client inconnu";

function recipient(ref, fallback) {
  const c = clients.get(ref);
  const name = c?.nom || fallback || ref || "Client inconnu";
  return c?.email ? `${name} (${c.email})` : name;
}

function renewalRow(contract, today) {
  const client = clients.get(contract.clientRef);
  const next = nextAnniversary(contract.dateDebut, today);
  const state = renewalState.get(contract.id);
  return {
    contratId: contract.id,
    clientRef: contract.clientRef,
    clientNom: clientName(contract.clientRef),
    ville: client?.ville || "",
    formule: contract.formule,
    prixAnnuelHt: contract.prixAnnuelHt,
    nbEquipements: contract.nbEquipements,
    dateDebut: contract.dateDebut,
    reconduction: contract.reconduction,
    nextAnniversary: next,
    daysLeft: daysBetween(today, next),
    visitsThisYear: visitsLastYear(contract.clientRef, today),
    machineCount: (machinesByContract.get(contract.id) || []).length,
    status: state?.status || "todo",
    letter: state?.letter || null,
  };
}

const sumPrice = (list) => round2(list.reduce((s, c) => s + c.prixAnnuelHt, 0));
const tally = (list) => ({ count: list.length, totalHt: sumPrice(list) });

function renewalBanner(today) {
  const year = Number(today.slice(0, 4));
  const march = `${year}-03-01` > today ? `${year}-03-01` : `${year + 1}-03-01`;
  const withNext = activeContracts.map((c) => ({ c, next: nextAnniversary(c.dateDebut, today) }));
  const due = withNext.filter((x) => x.next >= today && x.next < march).map((x) => x.c);

  // Same question asked the way the sales team counts it: contracts that END
  // unless the customer signs (expresse), from the 1st of the current month
  // to the 31 March that follows.
  const monthStart = `${today.slice(0, 7)}-01`;
  const marchEndYear = `${year}-03-31` >= today ? year : year + 1;
  const seasonEnd = `${marchEndYear}-03-31`;
  const season = activeContracts.filter((c) => {
    if (c.reconduction !== "expresse") return false;
    const next = nextAnniversary(c.dateDebut, monthStart);
    return next >= monthStart && next <= seasonEnd;
  });

  return {
    dueBeforeMarch: {
      ...tally(due),
      from: today,
      before: march,
      expresse: tally(due.filter((c) => c.reconduction === "expresse")),
      tacite: tally(due.filter((c) => c.reconduction === "tacite")),
    },
    expresseSeason: { ...tally(season), from: monthStart, to: seasonEnd },
  };
}

function renewalFacts(contract, today) {
  const client = clients.get(contract.clientRef);
  const region = client?.region || regionOf(contract.clientRef);
  const next = nextAnniversary(contract.dateDebut, today);
  const visits = visitsLastYear(contract.clientRef, today);
  const linked = machinesByContract.get(contract.id) || [];
  const byType = {};
  for (const v of visits) byType[v.type] = (byType[v.type] || 0) + 1;
  const expresse = contract.reconduction === "expresse";
  const proposalDeadline = addMonths(next, -1);

  return {
    dateDuJour: frDate(today),
    emetteur: { societe: COMPANY, agence: AGENCY[region] || null },
    client: {
      reference: contract.clientRef,
      nom: clientName(contract.clientRef),
      ville: client?.ville || null,
      contact: client?.contact || null,
    },
    contrat: {
      numero: contract.id,
      formule: contract.formule,
      dateDebut: frDate(contract.dateDebut),
      prixAnnuelHt: euro(contract.prixAnnuelHt),
      prixRenouvellementHt: euro(contract.prixAnnuelHt),
      noteSurLePrix: "Renouvellement proposé au prix annuel actuel du contrat.",
      nombreEquipementsAuContrat: contract.nbEquipements,
      dateAnniversaire: frDate(next),
      joursAvantEcheance: daysBetween(today, next),
    },
    prestationsDeLaFormule: FORMULA_TERMS[contract.formule] || {},
    machines: {
      nombreRattacheesAuContrat: linked.length,
      liste: linked.slice(0, 15).map((m) => [m.type, m.marque, m.modele].filter(Boolean).join(" ") + (m.localisation ? ` (${m.localisation})` : "")),
    },
    visitesDes12DerniersMois: {
      periode: `du ${frDate(addMonths(today, -12))} au ${frDate(today)}`,
      nombre: visits.length,
      parType: byType,
      resolues: visits.filter((v) => v.resultat === "resolu").length,
      detail: visits.slice(0, 12).map((v) => ({ date: frDate(v.date), type: v.type, resultat: v.resultat, resume: v.resume })),
    },
    reconduction: expresse
      ? {
          type: "expresse",
          regle: `Reconduction expresse : le contrat prend fin à l'échéance du ${frDate(next)} si le client ne signe pas la proposition de renouvellement.`,
          signatureRequiseAvantLe: frDate(next),
          propositionAEnvoyerAuPlusTardLe: frDate(proposalDeadline),
          delaiDEnvoiDepasse: today > proposalDeadline,
        }
      : {
          type: "tacite",
          regle: `Reconduction tacite : le contrat est reconduit automatiquement le ${frDate(next)}. Résiliation possible par lettre recommandée deux mois avant l'échéance.`,
          dateLimiteDeResiliation: frDate(addMonths(next, -2)),
        },
  };
}

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

const COLD = ["COMP", "VEVAP", "VCOND", "REGUL", "DETEN"];
// Main component families of each machine type (catalogue family codes).
const MAIN_FAMILIES = [
  ["groupe de condensation", ["COMP", "VCOND", "REGUL", "DETEN"]],
  ["machine a glacons", ["COMP", "VCOND", "POMPE", "ELECV", "REGUL"]],
  ["lave-vaisselle", ["POMPE", "BRAS", "SURCH", "ELECV", "REGUL"]],
  ["four mixte", ["GENVA", "MOTEX", "ELECV", "REGUL"]],
  ["hotte", ["MOTEX", "REGUL"]],
  ["fourneau", ["GENVA", "REGUL"]],
];

function mainFamilies(type) {
  const t = norm(type);
  for (const [needle, families] of MAIN_FAMILIES) if (t.includes(needle)) return families;
  return COLD;
}

/** Hours billed per started half hour, one hour minimum (rate card rule). */
const billedHours = (minutes) => Math.max(1, Math.ceil((minutes || 0) / 30) / 2);

function unsentRow(q, today) {
  return {
    devisId: q.devisId,
    agence: q.agence,
    clientRef: q.clientRef,
    clientNom: clientName(q.clientRef),
    dateDemande: q.dateDemande,
    objet: q.objet,
    montantHt: q.montantHt,
    ageDays: q.dateDemande ? daysBetween(q.dateDemande, today) : null,
    sent: sentQuotes.has(q.devisId),
  };
}

function replacementFacts(item, today) {
  const job = jobIndex.get(item.jobId) || null;
  const parcMachine = job?.equipementId ? machines.get(job.equipementId) : null;
  const machine = item.machine?.marque ? item.machine : parcMachine;
  if (!machine?.marque) return { error: "Machine inconnue pour ce chantier : impossible de chiffrer un remplacement." };
  const region = job?.region || regionOf(job?.clientRef || parcMachine?.clientRef, parcMachine?.agence);
  if (!region) return { error: "Agence du chantier introuvable : impossible d'appliquer la grille tarifaire." };
  const rates = RATES[region];

  // Current equivalent: one catalogue part per main family of the brand, the middle-priced one.
  const components = [];
  for (const famille of mainFamilies(machine.type)) {
    const options = catalogue
      .filter((p) => p.famille === famille && p.marque === machine.marque)
      .sort((a, b) => a.prixVenteHt - b.prixVenteHt);
    if (!options.length) continue;
    const pick = options[Math.floor(options.length / 2)];
    components.push({ ref: pick.ref, libelle: pick.libelle, quantite: 1, prixVenteHt: pick.prixVenteHt });
  }
  if (!components.length) return { error: `Aucune pièce au catalogue pour la marque ${machine.marque}.` };
  const componentsHt = round2(components.reduce((s, p) => s + p.prixVenteHt, 0));

  // Installation time: median on-site time of past installations of the same machine type.
  const sameType = installMinutesByType.get(machine.type) || [];
  const sample = sameType.length >= 5 ? sameType : installMinutesAll;
  const installMinutes = median(sample);
  const installHours = billedHours(installMinutes);
  const installHt = round2(installHours * rates.labourHour);

  // Removal of the old machine: the rate card minimum (one hour of labour).
  const removalHours = 1;
  const removalHt = round2(removalHours * rates.labourHour);
  const totalHt = round2(componentsHt + installHt + removalHt + rates.travel);

  // What Brévane really quoted for this kind of replacement (accepted quotes).
  const objet = `remplacement ${norm(machine.type)}`;
  let comparable = quotes.filter((q) => q.statut === "accepte" && norm(q.objet) === objet);
  let comparableLabel = `Remplacement ${String(machine.type || "").toLowerCase()}`;
  if (comparable.length < 5) {
    comparable = quotes.filter((q) => q.statut === "accepte" && norm(q.objet) === "remplacement equipement");
    comparableLabel = "Remplacement équipement";
  }

  const client = clients.get(job?.clientRef);
  return {
    region,
    totalHt,
    facts: {
      dateDuJour: frDate(today),
      emetteur: { societe: COMPANY, agence: AGENCY[region] },
      client: { nom: item.clientNom || clientName(job?.clientRef), ville: client?.ville || null },
      chantier: { reference: item.jobId, remarquesDuTechnicien: item.remarks || null },
      machineARemplacer: {
        type: machine.type || null,
        marque: machine.marque,
        modele: machine.modele || null,
        fluide: parcMachine?.fluide || null,
      },
      equivalentActuel: {
        description: `Équivalent actuel ${machine.marque}, chiffré sur ses composants principaux au prix de vente du catalogue`,
        composants: components.map((p) => ({ ref: p.ref, libelle: p.libelle, quantite: p.quantite, prixHt: euro(p.prixVenteHt) })),
        sousTotalHt: euro(componentsHt),
      },
      installation: {
        libelle: "Installation et mise en service",
        heures: installHours,
        tauxHoraireHt: euro(rates.labourHour),
        montantHt: euro(installHt),
        base: `Durée médiane de ${sample.length} installations passées (${installMinutes} min), facturée par demi-heure entamée`,
      },
      deposeAncienneMachine: {
        libelle: "Dépose et enlèvement de l'ancienne machine",
        heures: removalHours,
        tauxHoraireHt: euro(rates.labourHour),
        montantHt: euro(removalHt),
        base: "Minimum d'une heure de main-d'œuvre de la grille tarifaire, à ajuster après visite",
      },
      deplacement: { libelle: "Déplacement (forfait)", montantHt: euro(rates.travel) },
      totalEstimeHt: euro(totalHt),
      tva: "20 %",
      totalEstimeTtc: euro(round2(totalHt * 1.2)),
      devisComparablesAcceptes: comparable.length
        ? { objet: comparableLabel, nombre: comparable.length, montantMedianHt: euro(median(comparable.map((q) => q.montantHt))) }
        : null,
      mentions: [
        "Estimation à confirmer après une visite avant devis, offerte selon la grille tarifaire 2026.",
        "Prix hors taxes.",
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Late payments
// ---------------------------------------------------------------------------

const RECOVERY_FEE = 40; // indemnité forfaitaire de recouvrement, article D441-5 du Code de commerce
const BUCKETS = [
  { key: "0-30", label: "1 à 30 jours", max: 30 },
  { key: "31-60", label: "31 à 60 jours", max: 60 },
  { key: "61-90", label: "61 à 90 jours", max: 90 },
  { key: "91-180", label: "91 à 180 jours", max: 180 },
  { key: "180+", label: "Plus de 180 jours", max: Infinity },
];
const bucketOf = (daysLate) => BUCKETS.find((b) => daysLate <= b.max).key;

function unpaidRow(inv, today) {
  const daysLate = daysBetween(inv.echeance, today);
  return {
    numero: inv.numero,
    region: inv.region,
    clientRef: inv.clientRef,
    clientNom: clientName(inv.clientRef, inv.clientLibelle),
    date: inv.date,
    echeance: inv.echeance,
    daysLate,
    montantHt: inv.montantHt,
    montantTtc: inv.montantTtc,
    relances: inv.relances,
    bucket: bucketOf(daysLate),
    status: paymentState.get(inv.numero) || "todo",
  };
}

function unpaidRows(today) {
  return openInvoices
    .filter((inv) => inv.echeance < today)
    .map((inv) => unpaidRow(inv, today))
    .sort((a, b) => b.daysLate - a.daysLate || (a.numero < b.numero ? -1 : 1));
}

function paymentFacts(inv, row, today) {
  const client = clients.get(inv.clientRef);
  return {
    dateDuJour: frDate(today),
    emetteur: { societe: COMPANY, agence: AGENCY[inv.region] },
    client: {
      reference: inv.clientRef || null,
      nom: row.clientNom,
      adresse: client ? [client.adresse, client.codePostal, client.ville].filter(Boolean).join(" ") : null,
      siret: client?.siret || null,
      contact: client?.contact || null,
    },
    facture: {
      numero: inv.numero,
      nature: inv.nature || null,
      dateFacture: frDate(inv.date),
      dateEcheance: frDate(inv.echeance),
      joursDeRetard: row.daysLate,
      montantHt: euro(inv.montantHt),
      montantTtc: euro(inv.montantTtc),
      relancesDejaEnvoyees: inv.relances,
    },
    indemniteForfaitaireDeRecouvrement: {
      montant: euro(RECOVERY_FEE),
      mention: "Indemnité forfaitaire pour frais de recouvrement de 40 €, due de plein droit pour toute facture professionnelle payée en retard (articles L441-10 et D441-5 du Code de commerce).",
    },
    penalitesDeRetard: {
      mention: "Des pénalités de retard sont exigibles de plein droit dès le lendemain de la date d'échéance, sans qu'un rappel soit nécessaire, au taux prévu par nos conditions générales de vente (article L441-10 du Code de commerce).",
      courentDepuisLe: frDate(inv.echeance),
    },
    totalDuTtcHorsPenalites: euro(round2(inv.montantTtc + RECOVERY_FEE)),
  };
}

const HANDOFF_COLUMNS = [
  "numero", "agence", "code_client", "client", "siret", "adresse", "code_postal", "ville", "telephone", "email",
  "date_facture", "date_echeance", "jours_retard", "montant_ht", "montant_ttc", "indemnite_forfaitaire",
  "total_a_recouvrer_ttc", "nb_relances", "date_transmission",
];
const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvAmount = (n) => Number(n).toFixed(2).replace(".", ",");
const csvLine = (row) => HANDOFF_COLUMNS.map((k) => csvCell(row[k])).join(";");
const csvFile = (rows) => `${[HANDOFF_COLUMNS.join(";"), ...rows.map(csvLine)].join("\r\n")}\r\n`;

function handoffRow(inv, row, today) {
  const client = clients.get(inv.clientRef);
  return {
    numero: inv.numero,
    agence: AGENCY[inv.region],
    code_client: inv.clientRef,
    client: row.clientNom,
    siret: client?.siret || "",
    adresse: client?.adresse || "",
    code_postal: client?.codePostal || "",
    ville: client?.ville || "",
    telephone: client?.telephone || "",
    email: client?.email || "",
    date_facture: frDate(inv.date),
    date_echeance: frDate(inv.echeance),
    jours_retard: row.daysLate,
    montant_ht: csvAmount(inv.montantHt),
    montant_ttc: csvAmount(inv.montantTtc),
    indemnite_forfaitaire: csvAmount(RECOVERY_FEE),
    total_a_recouvrer_ttc: csvAmount(round2(inv.montantTtc + RECOVERY_FEE)),
    nb_relances: inv.relances,
    date_transmission: frDate(today),
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export function createExtrasRouter({ draftText, outbox, getQuoteNeeded, now } = {}) {
  const router = express.Router();
  const json = express.json({ limit: "1mb" });

  const fail = (res, status, message) => res.status(status).json({ error: message });

  /** Today's ISO date: ?today= when valid, else the injected clock. Returns null after answering 400. */
  function todayOf(req, res) {
    const asked = req.query?.today;
    if (asked !== undefined && asked !== "") {
      if (!isIso(asked)) {
        fail(res, 400, "Paramètre today invalide : format attendu AAAA-MM-JJ.");
        return null;
      }
      return asked;
    }
    const current = typeof now === "function" ? now() : null;
    return isIso(current) ? current : new Date().toISOString().slice(0, 10);
  }

  /** Calls the writer; answers 502 in French and returns null when it fails. */
  async function write(res, kind, facts) {
    try {
      if (typeof draftText !== "function") throw new Error("rédacteur indisponible");
      const text = await draftText({ kind, facts });
      if (typeof text !== "string" || !text.trim()) throw new Error("texte vide");
      return text;
    } catch (err) {
      fail(res, 502, `La rédaction automatique a échoué (${shortText(err?.message || "erreur inconnue", 160)}). Réessayez dans un instant.`);
      return null;
    }
  }

  const log = (entry) => (outbox && typeof outbox.add === "function" ? outbox.add(entry) || entry : entry);

  function neededList() {
    let list = [];
    try {
      list = (typeof getQuoteNeeded === "function" ? getQuoteNeeded() : []) || [];
    } catch {
      list = [];
    }
    return Array.isArray(list) ? list : [];
  }

  // ----- Renewals -----------------------------------------------------------

  router.get("/renewals", (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const asked = Number.parseInt(req.query.days, 10);
    const days = Number.isFinite(asked) ? Math.min(Math.max(asked, 0), 366) : 60;
    const rows = activeContracts
      .map((c) => renewalRow(c, today))
      .filter((r) => r.daysLeft >= 0 && r.daysLeft <= days)
      .sort((a, b) => a.daysLeft - b.daysLeft || (a.contratId < b.contratId ? -1 : 1));
    res.json({
      today,
      days,
      stats: {
        count: rows.length,
        totalHt: round2(rows.reduce((s, r) => s + r.prixAnnuelHt, 0)),
        banner: renewalBanner(today),
      },
      contracts: rows,
    });
  });

  function activeContract(req, res) {
    const contract = contracts.get(req.params.contratId);
    if (!contract) {
      fail(res, 404, `Contrat ${req.params.contratId} introuvable.`);
      return null;
    }
    if (contract.statut !== "actif" || !contract.dateDebut) {
      fail(res, 409, `Le contrat ${contract.id} n'est pas actif (${contract.statut}) : pas de renouvellement à proposer.`);
      return null;
    }
    return contract;
  }

  router.post("/renewals/:contratId/draft", json, async (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const contract = activeContract(req, res);
    if (!contract) return;
    const letter = await write(res, "renewal_letter", renewalFacts(contract, today));
    if (letter === null) return;
    // A letter already approved stays approved: the new text is only returned.
    if (renewalState.get(contract.id)?.status !== "approved") renewalState.set(contract.id, { status: "drafted", letter });
    res.json({ letter });
  });

  router.post("/renewals/:contratId/approve", json, (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const contract = activeContract(req, res);
    if (!contract) return;
    const sent = typeof req.body?.letter === "string" ? req.body.letter.trim() : "";
    const letter = sent || renewalState.get(contract.id)?.letter || "";
    if (!letter) return fail(res, 400, "Aucune lettre à valider : rédigez d'abord la proposition de renouvellement.");
    const next = nextAnniversary(contract.dateDebut, today);
    const entry = log({
      kind: "renewal_letter",
      ref: contract.id,
      to: recipient(contract.clientRef),
      subject: `Renouvellement de votre contrat ${contract.formule} ${contract.id}, échéance du ${frDate(next)}`,
      body: letter,
      amountHt: contract.prixAnnuelHt,
    });
    renewalState.set(contract.id, { status: "approved", letter });
    res.json({ ok: true, entry });
  });

  // ----- Quotes -------------------------------------------------------------

  router.get("/quotes", (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const items = unsentQuotes
      .map((q) => unsentRow(q, today))
      .sort((a, b) => (b.ageDays ?? 0) - (a.ageDays ?? 0) || (a.devisId < b.devisId ? -1 : 1));
    const waiting = items.filter((i) => !i.sent);
    const done = items.filter((i) => i.sent);
    res.json({
      unsent: {
        count: waiting.length,
        totalHt: round2(waiting.reduce((s, i) => s + i.montantHt, 0)),
        sentCount: done.length,
        sentTotalHt: round2(done.reduce((s, i) => s + i.montantHt, 0)),
        items,
      },
      needed: neededList().map((n) => ({
        submissionId: n.submissionId,
        jobId: n.jobId,
        clientNom: n.clientNom,
        machine: n.machine || null,
        remarks: n.remarks ?? null,
        draft: quoteDrafts.get(n.submissionId) || null,
      })),
    });
  });

  router.post("/quotes/send-batch", json, (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const asked = req.body?.devisIds;
    if (asked !== undefined && asked !== null && !Array.isArray(asked)) {
      return fail(res, 400, "devisIds doit être une liste d'identifiants de devis.");
    }
    const wanted = Array.isArray(asked) ? new Set(asked.map(String)) : null;
    const batch = unsentQuotes.filter((q) => !sentQuotes.has(q.devisId) && (!wanted || wanted.has(q.devisId)));
    if (wanted && wanted.size && !batch.length) {
      return fail(res, 400, "Aucun devis à envoyer parmi ceux demandés (inconnus ou déjà envoyés).");
    }
    for (const q of batch) {
      const name = clientName(q.clientRef);
      log({
        kind: "quote_send",
        ref: q.devisId,
        to: recipient(q.clientRef),
        subject: `Devis ${q.devisId} : ${q.objet}`,
        body: [
          "Bonjour,",
          "",
          `Veuillez trouver ci-joint notre devis ${q.devisId} (${q.objet}) pour ${name}, d'un montant de ${euro(q.montantHt)} HT, suite à votre demande du ${frDate(q.dateDemande)}.`,
          "Nous restons à votre disposition pour toute question.",
          "",
          `${COMPANY}, agence de ${q.agence}`,
          "",
          "(Envoi simulé : aucun message n'a quitté l'application.)",
        ].join("\n"),
        amountHt: q.montantHt,
      });
      sentQuotes.set(q.devisId, today);
    }
    res.json({ ok: true, count: batch.length, totalHt: round2(batch.reduce((s, q) => s + q.montantHt, 0)) });
  });

  router.post("/quotes/draft", json, async (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const submissionId = req.body?.submissionId;
    if (!submissionId) return fail(res, 400, "submissionId manquant.");
    const item = neededList().find((n) => n.submissionId === submissionId);
    if (!item) return fail(res, 404, "Aucun devis à faire pour cette intervention.");
    const built = replacementFacts(item, today);
    if (built.error) return fail(res, 422, built.error);
    const draft = await write(res, "replacement_quote", built.facts);
    if (draft === null) return;
    quoteDrafts.set(submissionId, draft);
    res.json({ draft });
  });

  // ----- Late payments ------------------------------------------------------

  router.get("/payments/handoff.csv", (req, res) => {
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", 'attachment; filename="transmission_recouvrement.csv"');
    res.send(`${BOM}${csvFile([...handoffs.values()].map((h) => h.row))}`);
  });

  router.get("/payments", (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const bucket = req.query.bucket;
    if (bucket && !BUCKETS.some((b) => b.key === bucket)) {
      return fail(res, 400, `Tranche inconnue : ${bucket}. Valeurs possibles : ${BUCKETS.map((b) => b.key).join(", ")}.`);
    }
    const askedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(askedLimit) && askedLimit > 0 ? Math.min(askedLimit, 10000) : 100;
    const rows = unpaidRows(today);
    const buckets = BUCKETS.map((b) => {
      const inBucket = rows.filter((r) => r.bucket === b.key);
      return {
        key: b.key,
        label: b.label,
        count: inBucket.length,
        totalHt: round2(inBucket.reduce((s, r) => s + r.montantHt, 0)),
        totalTtc: round2(inBucket.reduce((s, r) => s + r.montantTtc, 0)),
      };
    });
    const selected = bucket ? rows.filter((r) => r.bucket === bucket) : rows;
    res.json({
      today,
      totalUnpaidHt: round2(rows.reduce((s, r) => s + r.montantHt, 0)),
      totalUnpaidTtc: round2(rows.reduce((s, r) => s + r.montantTtc, 0)),
      count: rows.length,
      buckets,
      invoices: selected.slice(0, limit),
    });
  });

  /** The unpaid invoice of the request, or null after answering the error. */
  function unpaidInvoice(req, res, today) {
    const inv = invoices.get(req.params.numero);
    if (!inv) {
      fail(res, 404, `Facture ${req.params.numero} introuvable.`);
      return null;
    }
    if (inv.regleLe) {
      fail(res, 409, `La facture ${inv.numero} est réglée depuis le ${frDate(inv.regleLe)}.`);
      return null;
    }
    if (!inv.echeance || inv.echeance >= today) {
      fail(res, 409, `La facture ${inv.numero} n'est pas encore échue (échéance du ${frDate(inv.echeance)}).`);
      return null;
    }
    return inv;
  }

  router.post("/payments/:numero/reminder", json, async (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const inv = unpaidInvoice(req, res, today);
    if (!inv) return;
    const row = unpaidRow(inv, today);
    const text = await write(res, "payment_reminder", paymentFacts(inv, row, today));
    if (text === null) return;
    log({
      kind: "payment_reminder",
      ref: inv.numero,
      to: recipient(inv.clientRef, inv.clientLibelle),
      subject: `Relance de paiement : facture ${inv.numero}, échue depuis ${row.daysLate} jours`,
      body: text,
      amountHt: inv.montantHt,
    });
    if (paymentState.get(inv.numero) !== "handed_off") paymentState.set(inv.numero, "reminded");
    res.json({ text });
  });

  router.post("/payments/:numero/handoff", json, async (req, res) => {
    const today = todayOf(req, res);
    if (!today) return;
    const inv = unpaidInvoice(req, res, today);
    if (!inv) return;
    const done = handoffs.get(inv.numero);
    if (done) return res.json({ letter: done.letter, csv: csvFile([done.row]) });
    const row = unpaidRow(inv, today);
    if (row.daysLate <= 90) {
      return fail(res, 409, `Transmission au recouvrement réservée aux factures échues depuis plus de 90 jours (${row.daysLate} jours pour ${inv.numero}).`);
    }
    const facts = {
      ...paymentFacts(inv, row, today),
      transmission: {
        destinataire: "Cabinet de recouvrement (simulation, aucun envoi réel)",
        motif: `Facture impayée depuis ${row.daysLate} jours malgré ${inv.relances} relance(s)`,
        montantARecouvrerTtc: euro(round2(inv.montantTtc + RECOVERY_FEE)),
        pieceJointe: "Ligne CSV du dossier (facture, client, montants, relances)",
      },
    };
    const letter = await write(res, "collection_handoff", facts);
    if (letter === null) return;
    const csvRow = handoffRow(inv, row, today);
    handoffs.set(inv.numero, { row: csvRow, letter });
    paymentState.set(inv.numero, "handed_off");
    log({
      kind: "collection_handoff",
      ref: inv.numero,
      to: "Cabinet de recouvrement (simulation)",
      subject: `Transmission au recouvrement : facture ${inv.numero}, ${row.clientNom}`,
      body: letter,
      amountHt: inv.montantHt,
    });
    res.json({ letter, csv: csvFile([csvRow]) });
  });

  // Errors raised inside this router (bad JSON body, unexpected failure).
  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err?.status >= 400 && err?.status < 500 ? err.status : 500;
    fail(res, status, status === 500 ? "Erreur interne du serveur." : "Requête invalide : le corps doit être du JSON valide.");
  });

  return router;
}
