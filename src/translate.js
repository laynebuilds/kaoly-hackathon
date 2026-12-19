// English view of the French screens. Texts arrive with their numbers
// replaced by {{n}} placeholders, so one translation serves every amount.
import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const MODEL = process.env.TRANSLATE_MODEL || "claude-haiku-5-5";
const cache = new Map();
let client = null;

// Translation memory kept between restarts: texts already translated once.
const MEMORY_FILE = fileURLToPath(new URL("./i18n-memory.json", import.meta.url));
try {
  for (const [fr, en] of Object.entries(JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8")))) cache.set(fr, en);
} catch { /* no memory yet */ }
function saveMemory() {
  if (process.env.I18N_MEMORY_WRITE !== "1") return;
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(Object.fromEntries([...cache].sort((a, b) => a[0].localeCompare(b[0]))), null, 1));
}

const SYSTEM = `You translate the interface of a French field-service billing app (refrigeration and commercial kitchen repair company) into clear, concise English.
Each item is a button, a label, a status, or a sentence explaining an invoicing rule.
Rules:
- Keep every {{n}} placeholder exactly as written (they stand for numbers).
- Keep proper names, customer names, city names, brand names, part references and codes unchanged.
- If an item is already English, or is only a name or a code, return it unchanged.
- The product name "Parle, c'est facturé" becomes "Say it, it's invoiced". "récupérés" (money) = recovered.
- Vocabulary: devis = quote; facture = invoice; main-d'œuvre = labour; déplacement = travel (call-out); hors contrat = out of contract; sous contrat = under contract; contrôle d'étanchéité = leak check; relance = payment reminder; recouvrement = debt collection; impayés = unpaid invoices; reconduction expresse = express renewal; reconduction tacite = tacit renewal; échu = expired; HT = excl. VAT; TTC = incl. VAT; TVA = VAT; intervention = job; revisite or retour = return visit; dépannage = repair call; bureau = office; à valider = to approve; envois = outbox; pièce = part; fluide = refrigerant; règle tarifaire = rate-card rule; formule = plan.
- Keep the same tone and length. Never use the em dash character.
Answer with a JSON object {"translations": [...]} holding exactly one string per input item, in the same order.`;

const SCHEMA = {
  type: "object",
  properties: { translations: { type: "array", items: { type: "string" } } },
  required: ["translations"],
  additionalProperties: false,
};

async function askModel(items) {
  if (!process.env.ANTHROPIC_API_KEY) {
    const err = new Error("Traduction indisponible : clé non configurée.");
    err.status = 503;
    throw err;
  }
  client ||= new Anthropic({ maxRetries: 1, timeout: 40_000 });
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 8000,
    system: SYSTEM,
    messages: [{ role: "user", content: JSON.stringify(items) }],
    output_config: { format: { type: "json_schema", schema: SCHEMA } },
  });
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed.translations) || parsed.translations.length !== items.length) throw new Error("Traduction incomplète.");
  return parsed.translations;
}

const placeholders = (s) => (s.match(/\{\{\d+\}\}/g) || []).sort().join();

/** Translates French interface texts to English. Unknown or failed items come back unchanged. */
export async function translateTexts(texts) {
  const missing = [...new Set(texts.filter((t) => t && !cache.has(t)))];
  const batches = [];
  for (let i = 0; i < missing.length; i += 10) batches.push(missing.slice(i, i + 10));
  await Promise.all(batches.map(async (batch) => {
    try {
      const out = await askModel(batch);
      batch.forEach((fr, k) => {
        const en = String(out[k] || "").replace(/\u2014/g, ", ");
        // A translation that lost a number placeholder is not trusted.
        if (en && placeholders(en) === placeholders(fr)) cache.set(fr, en);
      });
    } catch (err) {
      console.error(`[translate] ${err.message}`);
    }
  }));
  if (missing.length) saveMemory();
  return texts.map((t) => cache.get(t) ?? t);
}

/** The whole translation memory, sent to the browser so English shows without waiting. */
export function memoryObject() {
  return Object.fromEntries(cache);
}
export const memorySize = () => cache.size;
