// Customer emails that dispute an invoice ("Facture X : erreur"), indexed by
// invoice number. Used to show the complaint next to the replayed invoice.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./csv.js";

const INVOICE = /(FA20\d{2}-\d{6}|LY-F20\d{2}-\d{5})/;
const byInvoice = new Map();
let total = 0;

try {
  const lines = fs.readFileSync(path.join(DATA_DIR, "messagerie", "courriels_factures_erreur.jsonl"), "utf8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let mail;
    try { mail = JSON.parse(line); } catch { continue; }
    const numero = String(mail.objet || "").match(INVOICE)?.[1];
    if (!numero) continue;
    const fromCustomer = !/@brevane-fc\.fr$/i.test(String(mail.de || ""));
    if (fromCustomer) total += 1;
    if (!byInvoice.has(numero)) byInvoice.set(numero, []);
    byInvoice.get(numero).push({ id: mail.id, date: String(mail.date || "").slice(0, 10), from: mail.de, to: mail.a, subject: mail.objet, body: mail.corps, fromCustomer });
  }
  for (const list of byInvoice.values()) list.sort((a, b) => (a.date < b.date ? -1 : 1));
} catch (err) {
  console.error(`[disputes] ${err.message}`);
}

/** Emails about one invoice, oldest first. */
export const disputesFor = (numero) => byInvoice.get(numero) || [];
export const disputedInvoices = () => [...byInvoice.keys()];
export const customerDisputeCount = () => total;
