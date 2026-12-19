// Live smoke test of src/ai.js (real API calls, costs a few cents).
// Run: node --env-file=.env scripts/ai-smoke.mjs [--ocr=/path/to/sheet.png] [--only=extract|stt|draft|ocr]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCsv, frNumber } from "../src/csv.js";
import { extractNote, matchParts, transcribe, ocrSheet, draftText, sttProvider, AI_MODELS } from "../src/ai.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=") ?? null;
const only = arg("only");
const wants = (step) => !only || only === step;

const catalogue = new Map(
  loadCsv("stock/catalogue_pieces.csv").map((r) => [
    r.ref,
    { ref: r.ref, libelle: r.libelle, famille: r.famille, marque: r.marque || null, prixAchatHt: frNumber(r.prix_achat_ht), prixVenteHt: frNumber(r.prix_vente_ht) },
  ]),
);

// The four scripts of VOICE_NOTES.md, with the job context the server would pass as hint.
const NOTES = [
  {
    name: "note 1 (pompe)",
    text: "Alors, euh... machine à glace, Le Comptoir... c'est bon, c'était la pompe. J'ai remplacé la pompe, une heure dix de boulot, essais OK, elle refait des glaçons. Voilà.",
    hint: { machine: { type: "Machine à glaçons", marque: "Glacéo", modele: "GLA-MÀ896" }, pieceAttendue: "POMPE-GLA-107", jobType: "revisite" },
  },
  {
    name: "note 2 (compresseur, R404A)",
    text: "Chambre froide négative chez le client, le compresseur était mort. J'ai posé un compresseur neuf, même marque, deux heures de taf. Par contre c'est du R404A là-dedans, faudra prévoir autre chose.",
    hint: { machine: { type: "Chambre froide négative", marque: "Polarys", modele: "POL-CFN200" }, pieceAttendue: null, jobType: "depannage" },
  },
  {
    name: "note 3 (four, pièce à commander)",
    text: "Le four de la boulangerie, c'est la carte électronique qui est HS. J'ai pas la pièce dans le camion, faut la commander. Je reviendrai. Et franchement le four est en fin de vie, faudrait faire un devis pour un neuf.",
    hint: { machine: { type: "Four mixte", marque: "Vulcane", modele: "VUL-FM10" }, pieceAttendue: null, jobType: "depannage" },
  },
  {
    name: "note 4 (Kevin, brouillon)",
    text: "Ouais c'est Kevin... le frigo de la cuisine chez... chez le resto là, avenue machin... bref. Joint de porte changé, et j'ai regonflé le circuit, une demi-heure. Ah et la dame a payé un café, super sympa. Voilà, salut.",
    hint: { machine: { type: "Armoire réfrigérée", marque: "Kalda", modele: "KAL-AR70" }, pieceAttendue: null, jobType: "depannage" },
  },
];

const DRAFTS = [
  { kind: "renewal_letter", facts: { client: "Brasserie du Parc", contact: "Mme Lefèvre", contrat: "CT-LY-2041", formule: "Confort", prix_annuel_ht: 1140, nb_equipements: 4, date_echeance: "2027-01-15", interventions_annee: [{ date: "2026-03-12", type: "preventive", resume: "Visite annuelle, nettoyage des condenseurs" }, { date: "2026-08-02", type: "depannage", resume: "Ventilateur évaporateur remplacé sur la chambre froide" }] } },
  { kind: "contract_offer", facts: { client: "Le Comptoir des Halles", intervention_date: "2026-12-03", machine: "Machine à glaçons Glacéo", facture_ht: 263.48, formule_proposee: "Essentiel", prix_annuel_ht: 540, couverture: "déplacements inclus, contrôle d'étanchéité inclus" } },
  { kind: "fgas_offer", facts: { client: "Boucherie Morel", machine: "Chambre froide négative Polarys", fluide: "R449A", charge_kg: 7.5, dernier_controle: "2025-06-10", prix_controle_ht: 135 } },
  { kind: "replacement_quote", facts: { client: "Boulangerie Martin", machine_actuelle: "Four mixte Vulcane", mise_en_service: "2014-05-20", raison: "carte électronique hors service, four en fin de vie selon le technicien", proposition: "remplacement par un four mixte équivalent, pose et reprise de l'ancien incluses" } },
  { kind: "payment_reminder", facts: { client: "Restaurant Le Quai", facture: "FA-2026-08812", date_facture: "2026-09-04", echeance: "2026-10-04", montant_ttc: 742.8, jours_de_retard: 76, relances_deja_envoyees: 1 } },
  { kind: "collection_handoff", facts: { debiteur: "SARL Les Terrasses", siret: "81234567800021", factures: [{ numero: "FA-2026-05102", echeance: "2026-06-15", montant_ttc: 1284.0 }], total_ttc: 1284.0, jours_de_retard: 187, relances_deja_envoyees: 3 } },
];

async function timed(fn) {
  const t = performance.now();
  try {
    return { value: await fn(), ms: Math.round(performance.now() - t) };
  } catch (error) {
    return { error, ms: Math.round(performance.now() - t) };
  }
}
const fail = (label, error) => console.log(`${label} ECHEC [${error.status ?? "?"} ${error.code ?? ""}] ${error.message}`);

console.log(`Modèles : extraction=${AI_MODELS.extract} courrier=${AI_MODELS.draft} fiche=${AI_MODELS.ocr} | transcription=${sttProvider() ?? "aucune clé"}`);
let failures = 0;

if (wants("extract")) {
  console.log("\n=== extractNote + matchParts ===");
  for (const note of NOTES) {
    const { value, error, ms } = await timed(() => extractNote(note.text, note.hint));
    if (error) { failures++; fail(note.name, error); continue; }
    console.log(`\n--- ${note.name} : ${ms} ms`);
    console.log(JSON.stringify(value, null, 2));
    const matched = matchParts(value.parts, { machine: note.hint.machine, pieceAttendue: note.hint.pieceAttendue, catalogue });
    for (const m of matched) {
      console.log(`  pièce "${m.description}" x${m.qty} -> ${m.ref ?? "à confirmer"}${m.ref ? ` (${m.libelle}, ${m.prixVenteHt} HT)` : ` [${m.candidates.slice(0, 5).map((c) => c.ref).join(", ")}${m.candidates.length > 5 ? ", ..." : ""}]`}`);
    }
  }
}

if (wants("stt")) {
  console.log("\n=== transcribe ===");
  const file = ["note1_pompe.mp3", "note1_pompe.m4a"].map((f) => path.join(root, "public/demo", f)).find((f) => fs.existsSync(f));
  if (!file) console.log("Aucun fichier audio de démo dans public/demo.");
  else {
    const mime = file.endsWith(".mp3") ? "audio/mpeg" : "audio/mp4";
    const { value, error, ms } = await timed(() => transcribe(fs.readFileSync(file), mime));
    if (error) {
      if (error.code === "NO_STT_KEY") console.log(`Ignoré : ${error.message} (status ${error.status}, code ${error.code})`);
      else { failures++; fail(path.basename(file), error); }
    } else console.log(`${path.basename(file)} : ${ms} ms\n${value.text}`);
  }
}

if (wants("ocr") && arg("ocr")) {
  console.log("\n=== ocrSheet ===");
  const file = arg("ocr");
  const ext = path.extname(file).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".pdf" ? "application/pdf" : "image/jpeg";
  const { value, error, ms } = await timed(() => ocrSheet(fs.readFileSync(file), mime));
  if (error) { failures++; fail("ocrSheet", error); }
  else console.log(`${ms} ms\n${value.text}`);
}

if (wants("draft")) {
  console.log("\n=== draftText ===");
  const results = await Promise.all(DRAFTS.map((d) => timed(() => draftText(d))));
  results.forEach(({ value, error, ms }, i) => {
    const kind = DRAFTS[i].kind;
    if (error) { failures++; fail(kind, error); return; }
    const issues = [];
    if (/[\u2013\u2014]/.test(value)) issues.push("tiret long");
    if (/\p{Extended_Pictographic}/u.test(value)) issues.push("emoji");
    if (/\[[^\]]*\]|XXX/.test(value)) issues.push("champ à compléter");
    if (!value.trimEnd().endsWith("Brévane Froid & Cuisine")) issues.push("signature");
    console.log(`\n--- ${kind} : ${ms} ms, ${value.split(/\s+/).length} mots, contrôles : ${issues.length ? issues.join(", ") : "OK"}`);
    console.log(value);
  });
}

console.log(failures ? `\n${failures} appel(s) en échec.` : "\nTous les appels ont répondu.");
process.exitCode = failures ? 1 : 0;
