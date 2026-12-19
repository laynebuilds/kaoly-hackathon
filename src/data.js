// Joint CRM: loads every Brévane export once at import and normalizes the
// Paris (Sellsy / Sage) and Lyon (EBP) formats into one in-memory store.
// Interface: see CONTRACT.md, section `src/data.js`.
import fs from "node:fs";
import path from "node:path";
import { loadCsv, frNumber, durationMin, frDate, DATA_DIR } from "./csv.js";

const loadStart = performance.now();

// ---------- small helpers ----------

const blank = (v) => (v === undefined || v === null || v === "" ? null : v);

/** Accent-free, lower-case, punctuation-free text used for duplicate matching. */
export function normalizeText(s) {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Any export date -> "YYYY-MM-DD" or null. Local on purpose: the shared `isoDate` in csv.js
 * reads the 4-digit year of "19/07/2017" as "20" (its pattern tries 2 digits first), giving 2020.
 */
function isoDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d)/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  return null;
}

/** A date that cannot be in the future (commissioning, creation): "19/07/98" means 1998, not 2098. */
function pastDate(raw) {
  const iso = isoDate(raw);
  if (iso && iso > "2027-12-31" && /^\d{1,2}\/\d{1,2}\/\d{2}(\D|$)/.test(String(raw).trim())) return `19${iso.slice(2)}`;
  return iso;
}

function regionOf(agence, clientRef) {
  if (agence === "Vénissieux") return "LYON";
  if (agence === "Gennevilliers") return "IDF";
  if (/^411LY/.test(clientRef || "")) return "LYON";
  if (/^CLI-/.test(clientRef || "")) return "IDF";
  return "IDF";
}

function safeLoad(relPath, issues) {
  try {
    return loadCsv(relPath);
  } catch (err) {
    issues.push(`${relPath}: ${err.message}`);
    return [];
  }
}

/** Runs fn on every row; a dirty row is counted and skipped, never thrown. */
function eachRow(rows, label, issues, fn) {
  let skipped = 0;
  for (let i = 0; i < rows.length; i++) {
    try {
      if (fn(rows[i]) === false) skipped++;
    } catch {
      skipped++;
    }
  }
  if (skipped) issues.push(`${label}: ${skipped} ligne(s) ignorée(s)`);
  return skipped;
}

function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const TYPE_MAP = {
  // Paris
  depannage: "depannage",
  preventive: "preventive",
  revisite: "revisite",
  installation: "installation",
  visite_devis: "visite",
  controle_etancheite: "controle_fluide",
  // Lyon
  DEP: "depannage",
  RETOUR: "revisite",
  PREV: "preventive",
  INSTAL: "installation",
  VISITE: "visite",
  "CTRL FLUIDE": "controle_fluide",
};

function normType(raw) {
  const key = String(raw ?? "").trim();
  return TYPE_MAP[key] ?? TYPE_MAP[key.toUpperCase()] ?? TYPE_MAP[key.toLowerCase()] ?? (normalizeText(key).replace(/ /g, "_") || "depannage");
}

/** "piece a commander" / "PIECE_A_COMMANDER" -> "piece_a_commander", "" -> null */
function normCode(raw) {
  const s = normalizeText(raw).replace(/ /g, "_");
  return s || null;
}

// ---------- load ----------

const issues = [];
const stats = {};

// Customers (Sellsy = Paris, EBP = Lyon)
const clients = new Map();
eachRow(safeLoad("crm/clients_idf_sellsy.csv", issues), "clients sellsy", issues, (r) => {
  if (!r.id_client) return false;
  clients.set(r.id_client, {
    ref: r.id_client,
    nom: r.raison_sociale,
    ville: r.ville,
    codePostal: r.code_postal,
    segment: blank(r.segment),
    source: "sellsy",
    region: "IDF",
    actif: normalizeText(r.statut) === "actif",
    duplicateRefs: [],
    adresse: blank(r.adresse),
    siret: blank(String(r.siret || "").replace(/\D/g, "")),
    contact: blank(r.contact_principal),
    telephone: blank(r.telephone),
    email: blank(r.email),
    enseigne: blank(r.enseigne_groupe),
  });
});
stats.clientsSellsy = clients.size;
eachRow(safeLoad("crm/clients_lyon_ebp.csv", issues), "clients ebp", issues, (r) => {
  if (!r.Code) return false;
  clients.set(r.Code, {
    ref: r.Code,
    nom: r.Nom,
    ville: r.Ville,
    codePostal: r.CP,
    segment: blank(r["Catégorie"]),
    source: "ebp",
    region: "LYON",
    actif: normalizeText(r.Actif) === "oui",
    duplicateRefs: [],
    adresse: blank(r["Adresse 1"]),
    siret: blank(String(r.Siret || "").replace(/\D/g, "")),
    contact: null,
    telephone: blank(r["Tél"]),
    email: null,
    enseigne: null,
  });
});
stats.clientsEbp = clients.size - stats.clientsSellsy;
stats.clients = clients.size;

// Duplicates: same normalized name + city (across the two CRMs, and inside one CRM).
{
  const groups = new Map();
  for (const c of clients.values()) {
    const name = normalizeText(c.nom);
    if (!name) continue;
    pushTo(groups, `${name}|${normalizeText(c.ville)}`, c);
  }
  let dupGroups = 0;
  let cross = 0;
  let dupClients = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    dupGroups++;
    dupClients += group.length;
    if (new Set(group.map((c) => c.source)).size > 1) cross++;
    for (const c of group) c.duplicateRefs = group.filter((o) => o !== c).map((o) => o.ref);
  }
  stats.duplicateGroups = dupGroups;
  stats.duplicateGroupsCrossCrm = cross;
  stats.duplicateGroupsSameCrm = dupGroups - cross;
  stats.duplicateClients = dupClients;
}

// Contracts
const contracts = new Map();
const contractsByClient = new Map();
eachRow(safeLoad("contrats/contrats_maintenance.csv", issues), "contrats", issues, (r) => {
  if (!r.contrat_id) return false;
  const c = {
    id: r.contrat_id,
    clientRef: r.client_ref,
    formule: r.formule,
    dateDebut: isoDate(r.date_debut),
    dateFin: isoDate(r.date_fin),
    reconduction: blank(r.reconduction),
    prixAnnuelHt: frNumber(r.prix_annuel_ht),
    nbEquipements: frNumber(r.nb_equipements),
    statut: r.statut,
    dernierRenouvellement: isoDate(r.dernier_renouvellement),
  };
  contracts.set(c.id, c);
  pushTo(contractsByClient, c.clientRef, c);
});
stats.contracts = contracts.size;
stats.contractsActifs = [...contracts.values()].filter((c) => c.statut === "actif").length;

// Machines
const machines = new Map();
const machinesByClient = new Map();
eachRow(safeLoad("parc/parc_equipements.csv", issues), "parc", issues, (r) => {
  if (!r.equipement_id) return false;
  const m = {
    id: r.equipement_id,
    clientRef: r.client_ref,
    agence: r.agence,
    region: regionOf(r.agence, r.client_ref),
    type: r.type,
    marque: r.marque,
    modele: r.modele,
    numeroSerie: blank(r.numero_serie),
    dateMiseEnService: pastDate(r.date_mise_en_service),
    venduParBrevane: normalizeText(r.vendu_par_brevane) === "oui",
    fluide: blank(r.fluide),
    chargeKg: frNumber(r.charge_kg),
    contratId: blank(r.contrat_id),
    dernierControle: pastDate(r.dernier_controle_etancheite),
    localisation: blank(r.localisation),
  };
  machines.set(m.id, m);
  pushTo(machinesByClient, m.clientRef, m);
});
stats.machines = machines.size;
stats.machinesSousContrat = [...machines.values()].filter((m) => m.contratId).length;

// Parts catalogue
const catalogue = new Map();
eachRow(safeLoad("stock/catalogue_pieces.csv", issues), "catalogue", issues, (r) => {
  if (!r.ref) return false;
  catalogue.set(r.ref, {
    ref: r.ref,
    libelle: r.libelle,
    famille: r.famille,
    marque: blank(r.marque),
    prixAchatHt: frNumber(r.prix_achat_ht),
    prixVenteHt: frNumber(r.prix_vente_ht),
  });
});
stats.catalogue = catalogue.size;

// Parts used per job
const partsUsed = new Map();
let partsUsedLines = 0;
eachRow(safeLoad("interventions/pieces_utilisees.csv", issues), "pieces utilisees", issues, (r) => {
  if (!r.intervention_id || !r.ref_piece) return false;
  pushTo(partsUsed, r.intervention_id, { ref: r.ref_piece, qty: frNumber(r.quantite) ?? 1 });
  partsUsedLines++;
});
stats.partsUsedLines = partsUsedLines;
stats.jobsWithParts = partsUsed.size;

// Planned jobs (the live schedule)
const planned = [];
const plannedById = new Map();
eachRow(safeLoad("interventions/interventions_planifiees.csv", issues), "planifiees", issues, (r) => {
  if (!r.planif_id) return false;
  const type = normType(r.type);
  const origine = blank(r.intervention_origine);
  const job = {
    id: r.planif_id,
    source: "planned",
    date: isoDate(r.date_prevue),
    creneau: blank(r.creneau_prevu),
    agence: r.agence,
    region: regionOf(r.agence, r.client_ref),
    type,
    isReturn: type === "revisite" || Boolean(origine),
    priorite: blank(r.priorite),
    technicien: blank(r.technicien),
    pieceAttendue: blank(r.piece_attendue),
    origine,
    notes: blank(r.notes_dispatch),
    clientRef: r.client_ref,
    clientNom: r.client_nom || clients.get(r.client_ref)?.nom || r.client_ref,
    recorded: null,
    machineId: blank(r.equipement_id),
    materiel: null,
    statut: blank(r.statut),
  };
  planned.push(job);
  plannedById.set(job.id, job);
});
planned.sort((a, b) => `${a.date}|${a.creneau}|${a.id}`.localeCompare(`${b.date}|${b.creneau}|${b.id}`));
stats.planned = planned.length;

// History jobs
const history = new Map();
const historyByClient = new Map();
let idfDuplicateRows = 0;
let suspectDurations = 0;
eachRow(safeLoad("interventions/interventions_idf.csv", issues), "interventions idf", issues, (r) => {
  const id = r.intervention_id;
  if (!id) return false;
  if (history.has(id)) {
    idfDuplicateRows++;
    return true;
  }
  const type = normType(r.type);
  const origine = blank(r.intervention_origine);
  let dur = durationMin(r.duree_sur_site_min);
  const suspect = dur !== null && dur < 0;
  if (suspect) {
    dur = Math.abs(dur);
    suspectDurations++;
  }
  const job = {
    id,
    source: "history",
    date: isoDate(r.debut_intervention) || isoDate(r.date_demande),
    creneau: null,
    agence: "Gennevilliers",
    region: "IDF",
    type,
    isReturn: type === "revisite" || Boolean(origine),
    priorite: blank(r.priorite),
    technicien: blank(r.technicien),
    pieceAttendue: null,
    origine,
    notes: blank(r.symptome_client),
    clientRef: r.client_ref,
    clientNom: clients.get(r.client_ref)?.nom || r.client_ref,
    recorded: {
      durationMin: dur,
      resultat: normCode(r.resultat),
      compteRendu: blank(r.compte_rendu),
      parts: partsUsed.get(id) ?? [],
      statut: normCode(r.statut),
      durationSuspect: suspect,
    },
    machineId: blank(r.equipement_id),
    materiel: null,
    statut: normCode(r.statut),
  };
  history.set(id, job);
  pushTo(historyByClient, job.clientRef, job);
});
stats.historyIdf = history.size;
stats.idfDuplicateRowsDropped = idfDuplicateRows;
stats.idfNegativeDurationsFixed = suspectDurations;

let lyonFreeTextMachine = 0;
eachRow(safeLoad("interventions/interventions_lyon.csv", issues), "interventions lyon", issues, (r) => {
  const id = r["N° bon"];
  if (!id) return false;
  if (history.has(id)) return true;
  const type = normType(r.Type);
  const rawMachine = (r["Matériel"] || "").trim();
  const machineId = /^EQ-\d+$/i.test(rawMachine) ? rawMachine.toUpperCase() : null;
  if (!machineId) lyonFreeTextMachine++;
  const clientRef = r["Code client"];
  const job = {
    id,
    source: "history",
    date: isoDate(r["Date interv"]) || isoDate(r["Date demande"]),
    creneau: null,
    agence: "Vénissieux",
    region: "LYON",
    type,
    isReturn: type === "revisite",
    priorite: blank(r.Prio),
    technicien: blank(r.Tech), // raw initials: two technicians share "DDE", never merged or guessed
    pieceAttendue: null,
    origine: null, // the Lyon export has no origin column
    notes: blank(r["Panne signalée"]),
    clientRef,
    clientNom: r.Client || clients.get(clientRef)?.nom || clientRef,
    recorded: {
      durationMin: durationMin(r["Durée"]),
      resultat: normCode(r["Résultat"]),
      compteRendu: blank(r.Observations),
      parts: partsUsed.get(id) ?? [],
      statut: normCode(r.Etat),
      durationSuspect: false,
    },
    machineId,
    materiel: machineId ? null : blank(rawMachine),
    statut: normCode(r.Etat),
  };
  history.set(id, job);
  pushTo(historyByClient, clientRef, job);
});
stats.historyLyon = history.size - stats.historyIdf;
stats.history = history.size;
stats.lyonHistoryWithoutMachineId = lyonFreeTextMachine;

// Planned return visits whose repair is already in the history: dispatch never cleared them.
// A return counts as done when, after the origin job, the same machine had a resolved return visit
// that fitted the awaited part (parts used, or the ref written in the report).
function sameMachine(a, b) {
  if (a.machineId && b.machineId) return a.machineId === b.machineId;
  if (a.materiel && b.materiel) return normalizeText(a.materiel) === normalizeText(b.materiel);
  return false;
}
let returnsAlreadyDone = 0;
for (const job of planned) {
  if (!job.isReturn || !job.origine) continue;
  const origin = history.get(job.origine);
  if (!origin?.date) continue;
  const ref = job.pieceAttendue ? job.pieceAttendue.toUpperCase() : null;
  const fix = (historyByClient.get(origin.clientRef) ?? []).find(
    (h) =>
      h !== origin &&
      h.isReturn &&
      h.date &&
      h.date > origin.date &&
      h.recorded?.resultat === "resolu" &&
      sameMachine(h, origin) &&
      (!ref || h.recorded.parts.some((p) => p.ref.toUpperCase() === ref) || (h.recorded.compteRendu || "").toUpperCase().includes(ref)),
  );
  if (fix) {
    job.alreadyDoneBy = fix.id;
    job.alreadyDoneOn = fix.date;
    returnsAlreadyDone++;
  }
}
stats.returnsAlreadyDone = returnsAlreadyDone;

// Invoices (Sage = Paris, EBP = Lyon)
const invoices = [];
const invoicesByJob = new Map();
eachRow(safeLoad("finance/factures_idf_sage.csv", issues), "factures idf", issues, (r) => {
  if (!r.numero) return false;
  const inv = {
    numero: r.numero,
    date: isoDate(r.date_facture),
    clientRef: r.client_ref,
    nature: normCode(r.nature),
    interventionId: blank(r.intervention_id),
    contratId: blank(r.contrat_id),
    montantHt: frNumber(r.montant_ht),
    montantTtc: frNumber(r.montant_ttc),
    echeance: isoDate(r.date_echeance),
    regleLe: isoDate(r.date_reglement),
    relances: frNumber(r.nb_relances) ?? 0,
    region: "IDF",
  };
  invoices.push(inv);
  if (inv.interventionId) pushTo(invoicesByJob, inv.interventionId, inv);
});
stats.invoicesIdf = invoices.length;
eachRow(safeLoad("finance/factures_lyon_ebp.csv", issues), "factures lyon", issues, (r) => {
  const numero = r["N° pièce"];
  if (!numero) return false;
  const inv = {
    numero,
    date: isoDate(r.Date),
    clientRef: r["Code client"],
    nature: normCode(r.Nature),
    interventionId: blank(r["Réf. bon"]),
    contratId: null, // the EBP export has no contract column
    montantHt: frNumber(r["Total HT"]),
    montantTtc: frNumber(r["Total TTC"]),
    echeance: isoDate(r["Echéance"]),
    regleLe: isoDate(r["Réglée le"]),
    relances: frNumber(r.Relances) ?? 0,
    region: "LYON",
  };
  invoices.push(inv);
  if (inv.interventionId) pushTo(invoicesByJob, inv.interventionId, inv);
});
stats.invoicesLyon = invoices.length - stats.invoicesIdf;
stats.invoices = invoices.length;
stats.invoicesWithoutJob = invoices.filter((i) => !i.interventionId).length;
stats.invoicesUnpaid = invoices.filter((i) => !i.regleLe).length;

// Manufacturer warranties (memo): months per brand + excluded consumable families.
const warrantyMonths = {};
const warrantyExcludedFamilies = [];
const warrantyExcludedTerms = [];
try {
  const memo = fs.readFileSync(path.join(DATA_DIR, "documents", "garanties_fabricants.md"), "utf8");
  for (const line of memo.split(/\r?\n/)) {
    const row = line.match(/^\|\s*([^|]+?)\s*\|\s*(\d+)\s*mois\b/i);
    if (row) warrantyMonths[row[1]] = Number(row[2]);
    const excl = line.match(/ne sont pas couverts[^(]*\(([^)]+)\)/i);
    if (excl) for (const term of excl[1].split(",")) if (term.trim()) warrantyExcludedTerms.push(term.trim());
  }
  // Map each French consumable word to the real catalogue families:
  // the family code starts the word (FLUID -> fluide) or the word is in the family's part labels.
  const singular = (w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);
  const familyWords = new Map();
  for (const p of catalogue.values()) {
    if (!p.famille) continue;
    let set = familyWords.get(p.famille);
    if (!set) familyWords.set(p.famille, (set = new Set()));
    for (const w of normalizeText(p.libelle).split(" ")) set.add(singular(w));
  }
  for (const term of warrantyExcludedTerms) {
    const head = singular(normalizeText(term).split(" ")[0] || "");
    if (!head) continue;
    for (const [famille, words] of familyWords) {
      const hit = head.startsWith(famille.toLowerCase()) || words.has(head);
      if (hit && !warrantyExcludedFamilies.includes(famille)) warrantyExcludedFamilies.push(famille);
    }
  }
} catch (err) {
  issues.push(`garanties_fabricants.md: ${err.message}`);
}

stats.issues = issues;
stats.loadMs = Math.round(performance.now() - loadStart);

export const db = {
  clients,
  contracts,
  contractsByClient,
  machines,
  machinesByClient,
  catalogue,
  planned,
  history,
  historyByClient,
  partsUsed,
  invoices,
  invoicesByJob,
  warrantyMonths,
  warrantyExcludedFamilies,
  warrantyExcludedTerms,
  stats,
};

// ---------- functions ----------

/** True when statut is "actif" and isoDate >= dateDebut and (dateFin is null or isoDate <= dateFin). */
export function contractActiveOn(contract, date) {
  if (!contract || !date) return false;
  if (contract.statut !== "actif") return false;
  if (contract.dateDebut && date < contract.dateDebut) return false;
  if (contract.dateFin && date > contract.dateFin) return false;
  return true;
}

/** Normalized job for a planned id (PLAN-...) or a history id (INT-IDF-..., LY26-...), else null. */
export function getJob(jobId) {
  if (!jobId) return null;
  const id = String(jobId).trim();
  return plannedById.get(id) ?? history.get(id) ?? null;
}

/** Normalized planned jobs, sorted by date then time slot. */
export function listPlannedJobs() {
  return planned;
}

/** Planned jobs still to do: drops return visits whose repair is already in the history (alreadyDoneBy). */
export function listOpenPlannedJobs() {
  return planned.filter((j) => !j.alreadyDoneBy);
}

function resolveContract(job, client, machine) {
  if (machine?.contratId && contracts.has(machine.contratId)) return contracts.get(machine.contratId);
  // No contract on the machine: look at the customer's contracts, duplicates of the customer included.
  const refs = new Set([job.clientRef, ...(client?.duplicateRefs ?? [])]);
  if (machine?.clientRef) refs.add(machine.clientRef);
  const list = [];
  for (const ref of refs) for (const c of contractsByClient.get(ref) ?? []) list.push(c);
  if (!list.length) return null;
  const recency = (c) => c.dateFin ?? c.dernierRenouvellement ?? c.dateDebut ?? "";
  const byRecent = (a, b) => recency(b).localeCompare(recency(a));
  const active = list.filter((c) => contractActiveOn(c, job.date)).sort(byRecent);
  return active[0] ?? list.sort(byRecent)[0];
}

function coverageOf(job, machine, contract) {
  if (!contract) {
    return { active: false, formule: null, reason: machine ? "Aucun contrat pour cet équipement" : "Aucun contrat pour ce client" };
  }
  const label = `Contrat ${contract.id} (${contract.formule})`;
  if (!contract.activeOnJobDate) {
    let why;
    if (contract.statut !== "actif") {
      const word = /résili/i.test(contract.statut) ? "résilié" : "échu";
      why = contract.dateFin ? `${word} le ${frDate(contract.dateFin)}` : word;
    } else if (contract.dateFin && job.date > contract.dateFin) why = `échu le ${frDate(contract.dateFin)}`;
    else why = `débute le ${frDate(contract.dateDebut)}`;
    return { active: false, formule: null, reason: `${label} ${why} : hors contrat` };
  }
  if (machine && !contract.coversMachine) {
    return { active: false, formule: null, reason: `${label} actif, mais cet équipement n'est pas couvert : hors contrat` };
  }
  return { active: true, formule: contract.formule, reason: `${label} actif` };
}

/** Contract year holding `date`: from the last anniversary of the start date to the day before the next one (ISO dates). */
function contractYear(dateDebut, date) {
  if (!dateDebut || !date) return null;
  const md = dateDebut.slice(4, 10) === "-02-29" ? "-02-28" : dateDebut.slice(4, 10);
  let y = Number(date.slice(0, 4));
  if (`${y}${md}` > date.slice(0, 10)) y -= 1;
  const next = new Date(`${y + 1}${md}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() - 1);
  return { start: `${y}${md}`, end: next.toISOString().slice(0, 10) };
}

/**
 * Preventive visits already done in this job's contract year, before the job's day: one per distinct
 * date (a visit covers the whole site), client absences excluded, visits on another contract's machines excluded.
 */
function preventivesThisYear(job, contract) {
  if (job.type !== "preventive" || !contract?.dateDebut || !job.date) return null;
  const year = contractYear(contract.dateDebut, job.date);
  const day = job.date.slice(0, 10);
  const byDate = new Map();
  for (const h of historyByClient.get(job.clientRef) ?? []) {
    if (h.id === job.id || h.type !== "preventive" || !h.date) continue;
    if (h.recorded?.resultat === "client_absent") continue;
    const d = h.date.slice(0, 10);
    if (d < year.start || d >= day) continue;
    const m = h.machineId ? machines.get(h.machineId) : null;
    if (m?.contratId && m.contratId !== contract.id) continue;
    if (!byDate.has(d)) byDate.set(d, { id: h.id, date: d });
  }
  return { yearStart: year.start, yearEnd: year.end, done: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

/** Everything the billing rules need for one job (see Ctx in CONTRACT.md), or null. */
export function jobContext(jobId) {
  const job = getJob(jobId);
  if (!job) return null;
  const client = clients.get(job.clientRef) ?? null;
  const machine = job.machineId ? machines.get(job.machineId) ?? null : null;
  const base = resolveContract(job, client, machine);
  const contract = base
    ? { ...base, activeOnJobDate: contractActiveOn(base, job.date), coversMachine: Boolean(machine) && machine.contratId === base.id }
    : null;
  return {
    job,
    client,
    machine,
    contract,
    coverage: coverageOf(job, machine, contract),
    invoices: job.source === "history" ? invoicesByJob.get(job.id) ?? [] : [],
    preventive: preventivesThisYear(job, contract),
  };
}
