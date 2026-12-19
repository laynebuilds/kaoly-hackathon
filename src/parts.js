// Part references and quantities, shared by the note matching (ai.js), the
// billing input and the office edits (server.js). Plain code, no AI.

// Catalogue references look like FAMILY-BRD-NNN: POMPE-GLA-107, FLUID-UNI-100.
// Typing, dictation and photo reading vary the separators ("FLUID UNI 100",
// "FLUID–UNI–100") and sometimes read a zero as the letter O.
const SEP = "[\\s\\-\\u2010-\\u2015\\u2212_]{1,3}";
const REF_RE = new RegExp(`(?<![A-Z0-9])([A-Z]{3,6})${SEP}([A-Z]{3})${SEP}([0-9OIL]{3})(?![0-9])`, "g");
const refOf = (family, brand, digits) =>
  `${family}-${brand}-${digits.replace(/O/g, "0").replace(/[IL]/g, "1")}`.toUpperCase();

// A reference on a line that talks about ordering is a part still to come, not a part fitted.
// Wording from the company's own reports included: "Pas en stock camion. Client prévenu, cder
// pièce.", "Besoin ... non dispo". ("carte de commande" is a part name: the noun "commande"
// alone does not count.)
const TO_ORDER_RE = new RegExp([
  "\\b(a |en )?commander\\b", "\\bcommandees?\\b", "\\ben commande\\b", "\\bcommande passee\\b", "\\bcde?\\b", "\\bcder\\b",
  "\\bprevoir\\b", "\\bdevis\\b", "\\ba recevoir\\b", "\\bpas recu", "\\bon attend\\b", "\\ben attente\\b",
  "\\bmanqu(?!e de (gaz|fluide|charge|froid|pression))", "\\ben rupture\\b", "\\bnecessaire\\b", "\\bdelai\\b", "\\ba installer\\b", "\\bpas dans le (camion|vehicule|kit)\\b", "\\bpas en stock\\b",
  "\\b(non|pas|plus) dispo", "\\bindispo", "\\bje repasse\\b", "\\ba remplacer\\b",
  "\\bout of stock\\b", "\\bto order\\b", "\\bon order\\b", "\\bnot available\\b", "\\bneed(s|ed)? to (be )?order",
].join("|"));
// The masculine "commandé" differs from the noun only by its accent, so it is read before folding.
const ORDERED_RE = /(?<![a-zà-ÿ])commandée?s?(?![a-zà-ÿ])/i;

const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const isToOrder = (text) => TO_ORDER_RE.test(fold(text)) || ORDERED_RE.test(String(text ?? ""));
// Positive signs that a part on this line was fitted: a parts-table row, or a "fitted" verb.
const FITTED_RE = /\||\bqte\b|\bquantite\b|\bdesignation\b|\bpieces? (fournies?|posees?)\b|\bpose(e|es|s)?\b|\bremplace(e|es|s)?\b|\bremplacement\b(?!\s+(necessaire|prevu|a prevoir|a faire|a programmer|a planifier))|\bchange(e|es|s)?\b|\bmonte(e|es|s)?\b|\bfourni(e|es|s)?\b|\binstalle(e|es|s)?\b|\bmis en place\b|\breplaced\b|\bfitted\b|\binstalled\b/;
const saysFitted = (text) => FITTED_RE.test(fold(text));
// The sentence of a line that holds a reference: a "fitted" verb about another part does not count.
// (Split on . ! ? only: "Référence : X ; Désignation : Y ; Qté : Z" is one table row.)
const sentenceOf = (line, ref) => line.split(/[.!?](?=\s|$)/).find((s) => compactText(s).includes(compactText(ref))) ?? line;

/** Upper case, letters and digits only: "POMPE-GLA-\n114" and "POMPE/GLA/114" both give POMPEGLA114. */
export const compactText = (s) => String(s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

function byRefMap(catalogue) {
  if (catalogue instanceof Map) {
    const upper = new Map();
    for (const [key, part] of catalogue) upper.set(String(part?.ref ?? key).toUpperCase(), part);
    return upper;
  }
  return new Map((Array.isArray(catalogue) ? catalogue : []).map((p) => [String(p.ref).toUpperCase(), p]));
}

const compactCache = new WeakMap(); // catalogue Map -> [[compact ref, ref]]

/**
 * Catalogue references written in a text, each once, with the line they sit on.
 * A reference cut across two lines (a narrow table cell on a photo) is read on the joined lines;
 * one written without separators or with other ones ("POMPE-GLA114", "POMPE/GLA/114") is read
 * on the line with only letters and digits kept.
 * @returns {{ ref: string, part: object, line: string, toOrder: boolean, fitted: boolean }[]}
 */
export function findRefsInText(text, catalogue) {
  const byRef = byRefMap(catalogue);
  let compacts = catalogue instanceof Map ? compactCache.get(catalogue) : null;
  if (!compacts) {
    compacts = [...byRef.keys()].map((ref) => [compactText(ref), ref]);
    if (catalogue instanceof Map) compactCache.set(catalogue, compacts);
  }
  const found = [];
  const seen = new Set();
  const add = (ref, line) => {
    const part = byRef.get(ref);
    if (!part || seen.has(ref)) return;
    seen.add(ref);
    found.push({ ref, part, line: line.trim(), toOrder: isToOrder(line), fitted: saysFitted(sentenceOf(line, ref)) });
  };
  const scan = (line) => {
    for (const m of line.toUpperCase().matchAll(REF_RE)) add(refOf(m[1], m[2], m[3]), line);
    const compact = compactText(line);
    if (compact.length >= 9) for (const [c, ref] of compacts) if (compact.includes(c)) add(ref, line);
  };
  const lines = String(text ?? "").split(/\r?\n/);
  for (const line of lines) scan(line);
  for (let i = 0; i + 1 < lines.length; i++) scan(`${lines[i]} ${lines[i + 1]}`);
  return found;
}

/** Refrigerant is sold by the kilo; every other part by the unit. */
export function isKgPart(part) {
  return Boolean(part) && (part.famille === "FLUID" || /\(kg\)/i.test(String(part.libelle ?? "")));
}

/** Quantity for a part: kilos to the hundredth, whole units otherwise. null when not a usable quantity. */
export function partQty(part, raw) {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim().replace(",", "."));
  if (!Number.isFinite(n) || n <= 0 || n > 999) return null;
  if (isKgPart(part)) {
    const kg = Math.round(n * 100) / 100;
    return kg > 0 ? kg : null;
  }
  return Math.max(1, Math.round(n));
}

/**
 * What the billing engine receives: every part, matched or not. A part without a
 * catalogue reference is reported in the draft's unresolvedParts, never dropped.
 */
export function billingParts(parts) {
  return (Array.isArray(parts) ? parts : []).filter(Boolean).map((p) => ({
    ref: p.ref || null,
    qty: Number(p.qty) > 0 ? Number(p.qty) : 1,
    description: p.description || p.libelle || null,
  }));
}

const idNumber = (id) => {
  const m = /^P(\d+)$/.exec(String(id ?? ""));
  return m ? Number(m[1]) : 0;
};

/** Gives every part a stable id (P1, P2, ...) so an edit always names the part it is about. */
export function assignPartIds(parts) {
  const list = (Array.isArray(parts) ? parts : []).filter(Boolean);
  const used = new Set(list.map((p) => p.id).filter(Boolean));
  let next = Math.max(0, ...list.map((p) => idNumber(p.id))) + 1;
  return list.map((p) => {
    if (p.id) return p;
    while (used.has(`P${next}`)) next++;
    const id = `P${next++}`;
    used.add(id);
    return { id, ...p };
  });
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Applies an office or technician edit to the parts of a submission.
 * `payload` lists the matched parts to keep, each { ref, qty } plus, optionally:
 *   id       the matched part it updates (as the office sends it back);
 *   settles  the id of a part still to confirm that this pick settles.
 * A matched part left out of the payload is removed: the person took it out.
 * A part still to confirm stays on the record until a payload entry settles it by id
 * or its id is listed in `dismiss`. An entry without id or settles is a new line
 * (a part added from the catalogue search) and never takes the place of a part to confirm.
 */
export function mergePatchedParts(previous, payload, catalogue, dismiss = []) {
  const byRef = byRefMap(catalogue);
  const prev = assignPartIds(previous);
  const byId = new Map(prev.map((p) => [p.id, p]));
  const replaced = new Map(); // id of a previous part -> its new version
  const added = [];
  const used = new Set(prev.map((p) => p.id));
  let next = Math.max(0, ...prev.map((p) => idNumber(p.id))) + 1;
  const newId = () => {
    while (used.has(`P${next}`)) next++;
    const id = `P${next++}`;
    used.add(id);
    return id;
  };

  for (const entry of Array.isArray(payload) ? payload : []) {
    const part = byRef.get(String(entry?.ref ?? "").trim().toUpperCase());
    if (!part) throw badRequest(`Référence inconnue : ${entry?.ref}`);
    const qty = partQty(part, entry.qty ?? 1);
    if (qty === null) throw badRequest(`Quantité invalide pour ${part.ref}.`);

    let base = null;
    const settles = entry.settles != null ? String(entry.settles) : null;
    const id = entry.id != null ? String(entry.id) : null;
    if (settles !== null || (id !== null && byId.has(id) && !byId.get(id).ref)) {
      // A pick for a part still to confirm. Sent again after an earlier save already settled it,
      // it updates that same part; twice in one payload, it counts once. Never a second line,
      // never a lost part.
      const target = byId.get(settles ?? id);
      if (!target) {
        // The part was removed meanwhile (an earlier save): say so, never drop the pick silently.
        const err = new Error("Cette pièce n'est plus sur le dossier : rechargez la page.");
        err.status = 409;
        throw err;
      }
      if (replaced.has(target.id)) continue;
      base = target;
    } else if (id !== null) {
      const same = byId.get(id);
      if (same && replaced.has(same.id)) continue; // already updated by an earlier entry
      if (same && same.ref) base = same;
    } else {
      // Older clients send only { ref, qty }: carry over the matched part with that ref.
      base = prev.find((p) => p.ref === part.ref && !replaced.has(p.id)) || null;
    }

    const updated = {
      id: base ? base.id : newId(),
      description: (base && base.description) || part.libelle,
      qty,
      ref: part.ref,
      libelle: part.libelle,
      prixVenteHt: part.prixVenteHt,
      toConfirm: false,
      candidates: [],
    };
    if (base) replaced.set(base.id, updated);
    else added.push(updated);
  }

  const dismissed = new Set();
  for (const d of Array.isArray(dismiss) ? dismiss.map(String) : []) {
    const pending = prev.filter((p) => !p.ref && !replaced.has(p.id) && !dismissed.has(p.id));
    // By id; a description is accepted from older clients, for one part only.
    const hit = pending.find((p) => p.id === d) || pending.find((p) => String(p.description) === d);
    if (hit) dismissed.add(hit.id);
  }

  const out = [];
  for (const p of prev) {
    if (replaced.has(p.id)) out.push(replaced.get(p.id));
    else if (!p.ref && !dismissed.has(p.id)) out.push(p);
  }
  return [...out, ...added];
}
