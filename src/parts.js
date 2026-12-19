// Part references and quantities, shared by the note matching (ai.js), the
// billing input and the office edits (server.js). Plain code, no AI.

// Catalogue references look like FAMILY-BRD-NNN: POMPE-GLA-107, FLUID-UNI-100.
// Typing, dictation and photo reading vary the separators ("FLUID UNI 100",
// "FLUID–UNI–100") and sometimes read a zero as the letter O.
const SEP = "[\\s\\-\\u2010-\\u2015_]{1,3}";
const REF_RE = new RegExp(`(?<![A-Z0-9])([A-Z]{3,6})${SEP}([A-Z]{3})${SEP}([0-9OIL]{3})(?![0-9])`, "g");
const REF_RE_ANY_CASE = new RegExp(REF_RE.source, "gi");
const refOf = (family, brand, digits) =>
  `${family}-${brand}-${digits.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1")}`.toUpperCase();

// A reference on a line that talks about ordering is a part still to come, not a part fitted.
// ("carte de commande" is a part name, so the noun "commande" alone does not count.)
const TO_ORDER_RE = /\b(a |en )?commander\b|\bcommandees?\b|\ben commande\b|\bprevoir\b|\bdevis\b|\ba recevoir\b|\bmanquante?s?\b|\bpas dans le camion\b|\ben attente\b/;

const fold = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function byRefMap(catalogue) {
  if (catalogue instanceof Map) {
    const upper = new Map();
    for (const [key, part] of catalogue) upper.set(String(part?.ref ?? key).toUpperCase(), part);
    return upper;
  }
  return new Map((Array.isArray(catalogue) ? catalogue : []).map((p) => [String(p.ref).toUpperCase(), p]));
}

/**
 * Catalogue references written in a text, in reading order, each once.
 * @returns {{ ref: string, part: object, line: string, toOrder: boolean }[]}
 */
export function findRefsInText(text, catalogue) {
  const byRef = byRefMap(catalogue);
  const found = [];
  const seen = new Set();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    for (const m of line.toUpperCase().matchAll(REF_RE)) {
      const ref = refOf(m[1], m[2], m[3]);
      const part = byRef.get(ref);
      if (!part || seen.has(ref)) continue;
      seen.add(ref);
      found.push({ ref, part, line: line.trim(), toOrder: TO_ORDER_RE.test(fold(line)) });
    }
  }
  return found;
}

/** The text without the references for which `shouldRemove(ref)` is true (any reference-shaped code). */
export function removeRefs(text, shouldRemove) {
  return String(text ?? "").replace(REF_RE_ANY_CASE, (whole, family, brand, digits) => (shouldRemove(refOf(family, brand, digits)) ? " " : whole));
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

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Applies an office or technician edit to the parts of a submission.
 * `payload` lists the matched parts to keep, as { ref, qty }; each ref must exist in the catalogue.
 * Parts still to confirm (no ref) stay on the submission unless the edit settles them:
 * a newly added ref that is one of their candidates (the person picked it), or their
 * description listed in `dismiss` (the person chose to leave it out).
 */
export function mergePatchedParts(previous, payload, catalogue, dismiss = []) {
  const byRef = byRefMap(catalogue);
  const prev = (Array.isArray(previous) ? previous : []).filter(Boolean);
  const prevRefs = new Set(prev.filter((p) => p.ref).map((p) => p.ref));
  const pending = prev.filter((p) => !p.ref);
  const settledBy = new Map(); // index in pending -> ref that settled it
  const dismissed = new Set((Array.isArray(dismiss) ? dismiss : []).map((d) => String(d)));
  const out = [];

  for (const entry of Array.isArray(payload) ? payload : []) {
    const part = byRef.get(String(entry?.ref ?? "").trim().toUpperCase());
    if (!part) throw badRequest(`Référence inconnue : ${entry?.ref}`);
    const qty = partQty(part, entry.qty ?? 1);
    if (qty === null) throw badRequest(`Quantité invalide pour ${part.ref}.`);
    let description = prev.find((x) => x.ref === part.ref)?.description || null;
    if (!prevRefs.has(part.ref)) {
      const k = pending.findIndex((p, i) => !settledBy.has(i) && (p.candidates || []).some((c) => c.ref === part.ref));
      if (k >= 0) {
        settledBy.set(k, part.ref);
        description = description || pending[k].description;
      }
    }
    out.push({
      description: description || part.libelle,
      qty,
      ref: part.ref,
      libelle: part.libelle,
      prixVenteHt: part.prixVenteHt,
      toConfirm: false,
      candidates: [],
    });
  }

  pending.forEach((p, i) => {
    if (!settledBy.has(i) && !dismissed.has(String(p.description))) out.push(p);
  });
  return out;
}
