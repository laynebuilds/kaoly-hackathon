// A part whose exact catalogue reference is written on the technician's sheet must be
// billed under that reference, and a part that still cannot be matched must be reported
// in unresolvedParts, never dropped. Case: photo of fiche 3, job PLAN-2026-0189.
import test from "node:test";
import assert from "node:assert/strict";
import { db, jobContext } from "../src/data.js";
import { matchParts, extractNote } from "../src/ai.js";
import { computeDraft } from "../src/billing.js";
import { billingParts, findRefsInText, isKgPart, mergePatchedParts, partQty } from "../src/parts.js";

// The photo, as read back by the sheet reader (19 Dec, word for word).
const FICHE_3 = `BRÉVANE FROID & CUISINE
Agence Lyon · Vénissieux · Froid commercial et cuisine professionnelle
Bon d'intervention N° : LY 0431
BON D'INTERVENTION
Date : 05/12/2026
Technicien : E106
Client : L'Atelier des Amis Sud 20
Adresse : 171 rue de la République, Bron
Matériel (type, marque, modèle) : Armoire réfrigérée Frigonord FRI-AR323
N° de série :
Type d'intervention : [X] Dépannage [ ] Préventive [ ] Retour / revisite [ ] Installation
Réf. planning / bon d'origine : PLAN-2026-0189
Panne constatée : Armoire à 12°C, ventilateur évaporateur ne tourne plus
Travaux effectués :
Ventilateur évaporateur HS, remplacé.
Dégivrage manuel évaporateur.
Recherche de fuite : micro-fuite sur raccord, resserré.
Complément R452A 0,3 kg. 3°C atteint en 40 min.
Pièces fournies :
Référence : VEVAP-FRI-100 ; Désignation : Ventilateur évaporateur Frigonord ; Qté : 1
Référence : FLUID-UNI-100 ; Désignation : Recharge R452A (kg) ; Qté : 0,3
Fluide frigorigène : R452A
Charge (kg) / Récupéré (kg) : 0,3 / 0
[X] Contrôle d'étanchéité effectué
Heure arrivée / départ : 08h20 / 09h45
Durée : 1h25
Résultat : [X] Résolu [ ] Pièce à commander [ ] À revoir
Signature client : M. Duval
Signature technicien : E106
Exemplaire agence · à remettre au bureau en fin de semaine
Brévane Froid & Cuisine · Vénissieux`;

// The same parts table as another reading of the photo returned it (from the bug report).
const FICHE_3_TABLE = `Pièces fournies :
VEVAP-FRI-100 | Ventilateur évaporateur Frigonord | 1
FLUID-UNI-100 | Recharge R452A (kg) | 0,3`;

// What the extraction returned for that text: the fan kept its reference, the refill lost it.
const EXTRACTED = [
  { description: "ventilateur évaporateur VEVAP-FRI-100", qty: 1 },
  { description: "recharge fluide frigorigène R452A", qty: 0.3 },
];

const ctx = jobContext("PLAN-2026-0189");
const lookups = { catalogue: db.catalogue, warrantyMonths: db.warrantyMonths, warrantyExcludedFamilies: db.warrantyExcludedFamilies || [], today: "2026-12-19" };
const match = (parts, noteText) => matchParts(parts, { machine: ctx.machine, pieceAttendue: ctx.job.pieceAttendue, catalogue: db.catalogue, noteText });
const draftFor = (parts) => computeDraft(ctx, { parts: billingParts(parts), durationMin: 85, leakCheck: true, resultat: "resolu", quoteNeeded: false }, lookups);

test("the fiche's job and parts are what the test assumes", () => {
  assert.equal(ctx.job.region, "LYON");
  assert.equal(ctx.coverage.active, false);
  assert.equal(db.catalogue.get("FLUID-UNI-100").prixVenteHt, 86.62);
  // Twelve refrigerant refills share the same label: the label alone cannot decide.
  const refills = [...db.catalogue.values()].filter((p) => p.famille === "FLUID");
  assert.ok(refills.length > 1 && refills.every((p) => p.libelle.trim() === refills[0].libelle.trim()));
});

for (const [name, text] of [["full reading", FICHE_3], ["table reading", FICHE_3_TABLE]]) {
  test(`exact reference written on the sheet wins over the label (${name})`, () => {
    const [fan, refill] = match(EXTRACTED, text);
    assert.equal(fan.ref, "VEVAP-FRI-100");
    assert.equal(refill.ref, "FLUID-UNI-100");
    assert.equal(refill.toConfirm, false);
    assert.equal(refill.qty, 0.3);
  });
}

test("the refill is billed: 0,3 kg x 86,62 = 25,99, total 658,11 HT", () => {
  const draft = draftFor(match(EXTRACTED, FICHE_3));
  const refill = draft.lines.find((l) => l.ref === "FLUID-UNI-100");
  assert.ok(refill, "refill line missing");
  assert.equal(refill.qty, 0.3);
  assert.equal(refill.totalHt, 25.99);
  assert.equal(draft.totalHt, 658.11); // travel 69 + labour 129 + fan 299,12 + refill 25,99 + leak check 135
  assert.deepEqual(draft.unresolvedParts, []);
});

test("a part that still cannot be matched is reported in unresolvedParts, never dropped", () => {
  // Without the sheet text the refill is ambiguous among the twelve refills.
  const matched = match(EXTRACTED, "Ventilateur changé VEVAP-FRI-100, recharge de gaz, 1h25.");
  const refill = matched[1];
  assert.equal(refill.ref, null);
  assert.equal(refill.toConfirm, true);
  assert.ok(refill.candidates.some((c) => c.ref === "FLUID-UNI-100"));
  const draft = draftFor(matched);
  assert.equal(draft.unresolvedParts.length, 1);
  assert.equal(draft.unresolvedParts[0].description, "recharge fluide frigorigène R452A");
  assert.equal(draft.unresolvedParts[0].qty, 0.3);
  assert.match(draft.unresolvedParts[0].reason, /non facturée/);
  assert.ok(!draft.lines.some((l) => l.kind === "part" && /FLUID/.test(l.ref || "")), "an unmatched part is never billed");
  // A part with no catalogue match at all is reported the same way.
  const nothing = draftFor(match([{ description: "bidule chromé", qty: 2 }], "bidule chromé changé"));
  assert.equal(nothing.unresolvedParts.length, 1);
  assert.equal(nothing.unresolvedParts[0].description, "bidule chromé");
});

test("a reference written for a part to order is not billed as fitted", () => {
  const note = "Complément de gaz fait, 0,5 kg.\nPrévoir FLUID-UNI-107 à commander pour la prochaine visite.";
  const [refill] = match([{ description: "recharge fluide frigorigène", qty: 0.5 }], note);
  assert.equal(refill.ref, null);
  assert.equal(refill.toConfirm, true);
  assert.ok(refill.candidates.some((c) => c.ref === "FLUID-UNI-107"));
});

test("a reference the extraction wrote but that is not in the note does not count", () => {
  const [refill] = match([{ description: "FLUID-UNI-121 recharge fluide frigorigène", qty: 1 }], "Recharge de gaz faite, 1 kg.");
  assert.equal(refill.ref, null);
  assert.equal(refill.toConfirm, true);
});

test("two written references of the same family: the office chooses, both offered first", () => {
  const note = "FLUID-UNI-100 et FLUID-UNI-114 sur la fiche, recharge 1 kg.";
  const [refill] = match([{ description: "recharge fluide frigorigène", qty: 1 }], note);
  assert.equal(refill.ref, null);
  assert.deepEqual(refill.candidates.slice(0, 2).map((c) => c.ref), ["FLUID-UNI-100", "FLUID-UNI-114"]);
});

test("references are found whatever the separators or a zero read as O", () => {
  for (const text of ["fluid uni 100", "FLUID–UNI–100", "FLUID - UNI - 100", "FLUID-UNI-1OO", "réf:FLUID-UNI-100;"]) {
    assert.deepEqual(findRefsInText(text, db.catalogue).map((r) => r.ref), ["FLUID-UNI-100"], text);
  }
  // Job numbers and model codes are not part references.
  assert.deepEqual(findRefsInText("PLAN-2026-0189 INT-IDF-2026-18134 FRI-AR323 CT-LY-1293", db.catalogue), []);
  // "carte de commande" is a part name, not an order.
  assert.equal(findRefsInText("REGUL-INO-100 Régulateur électronique / carte de commande", db.catalogue)[0].toOrder, false);
});

test("demo note unchanged: a pump on PLAN-2026-0073 still matches the planned pump", () => {
  const c = jobContext("PLAN-2026-0073");
  const [pump] = matchParts([{ description: "pompe", qty: 1 }], { machine: c.machine, pieceAttendue: c.job.pieceAttendue, catalogue: db.catalogue, noteText: "Pompe remplacée, une heure dix, essais OK" });
  assert.equal(pump.ref, "POMPE-GLA-107");
});

test("office and technician edits keep parts still to confirm", () => {
  const matched = match(EXTRACTED, "Ventilateur changé VEVAP-FRI-100, recharge de gaz, 1h25.");
  // Unrelated edit (fan quantity): the refill to confirm stays.
  let parts = mergePatchedParts(matched, [{ ref: "VEVAP-FRI-100", qty: 2 }], db.catalogue);
  assert.equal(parts.length, 2);
  assert.equal(parts[1].ref, null);
  // Picking one of its candidates settles it, with the kilos the technician gave.
  parts = mergePatchedParts(parts, [{ ref: "VEVAP-FRI-100", qty: 2 }, { ref: "FLUID-UNI-100", qty: 0.3 }], db.catalogue);
  assert.deepEqual(parts.map((p) => [p.ref, p.qty]), [["VEVAP-FRI-100", 2], ["FLUID-UNI-100", 0.3]]);
  assert.equal(parts[1].description, "recharge fluide frigorigène R452A");
  // Leaving it out is an explicit choice.
  const dismissed = mergePatchedParts(matched, [{ ref: "VEVAP-FRI-100", qty: 1 }], db.catalogue, ["recharge fluide frigorigène R452A"]);
  assert.deepEqual(dismissed.map((p) => p.ref), ["VEVAP-FRI-100"]);
  // Unknown references are refused.
  assert.throws(() => mergePatchedParts(matched, [{ ref: "FLUID-UNI-999", qty: 1 }], db.catalogue), (e) => e.status === 400);
});

test("refrigerant is counted in kilos, other parts in whole units", () => {
  const refill = db.catalogue.get("FLUID-UNI-100");
  const fan = db.catalogue.get("VEVAP-FRI-100");
  assert.equal(isKgPart(refill), true);
  assert.equal(isKgPart(fan), false);
  assert.equal(partQty(refill, "0,3"), 0.3);
  assert.equal(partQty(refill, 1.256), 1.26);
  assert.equal(partQty(fan, 0.3), 1);
  assert.equal(partQty(fan, 2.6), 3);
  assert.equal(partQty(fan, 0), null);
  assert.equal(partQty(fan, "abc"), null);
});

// Real extraction on the sheet text. Runs only with LIVE_AI=1 and a key (costs one call).
test("live: the sheet text goes through extraction and keeps the refill", { skip: !(process.env.LIVE_AI === "1" && process.env.ANTHROPIC_API_KEY) }, async () => {
  const raw = await extractNote(FICHE_3, { machine: { type: ctx.machine.type, marque: ctx.machine.marque, modele: ctx.machine.modele }, pieceAttendue: ctx.job.pieceAttendue, jobType: ctx.job.type });
  const matched = match(raw.parts, FICHE_3);
  const refill = matched.find((p) => p.ref === "FLUID-UNI-100");
  assert.ok(refill, `refill not matched: ${JSON.stringify(matched.map((p) => [p.description, p.ref]))}`);
  assert.equal(refill.qty, 0.3);
  assert.ok(matched.some((p) => p.ref === "VEVAP-FRI-100"));
  assert.deepEqual(draftFor(matched).unresolvedParts, []);
});
