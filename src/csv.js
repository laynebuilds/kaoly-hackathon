// Shared low-level readers for the Brévane exports.
// Paris files: comma separated, ISO dates. Lyon files: semicolon separated,
// UTF-8 BOM, French decimals ("1 140,00"), dates DD/MM/YY or DD/MM/YYYY.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data");

function splitLine(line, delimiter) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

// Splits a whole file into records, keeping line breaks that sit inside quotes.
function splitRecords(text) {
  const records = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (cur.length) records.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.length) records.push(cur);
  return records;
}

/** Load a CSV (path relative to data/) as an array of objects keyed by the raw header names. */
export function loadCsv(relPath) {
  let text = fs.readFileSync(path.join(DATA_DIR, relPath), "utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const records = splitRecords(text);
  if (!records.length) return [];
  const header = records[0];
  const delimiter = (header.match(/;/g) || []).length > (header.match(/,/g) || []).length ? ";" : ",";
  const keys = splitLine(header, delimiter).map((k) => k.trim());
  const rows = [];
  for (let r = 1; r < records.length; r++) {
    const cells = splitLine(records[r], delimiter);
    const row = {};
    for (let c = 0; c < keys.length; c++) row[keys[c]] = (cells[c] ?? "").trim();
    rows.push(row);
  }
  return rows;
}

/** "1 140,00" -> 1140, "12.34" -> 12.34, "" -> null */
export function frNumber(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[  \s]/g, "").replace(",", ".");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** Any export date ("2026-12-03", "2026-12-03 08:19", "03/12/26", "03/12/2026 08:43") -> "YYYY-MM-DD" or null */
export function isoDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d)/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  }
  return null;
}

/** "1h16" -> 76, "0h34" -> 34, "45" -> 45, "" -> null */
export function durationMin(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const s = String(raw).trim().toLowerCase();
  const m = s.match(/^(\d+)\s*h\s*(\d{0,2})$/);
  if (m) return Number(m[1]) * 60 + (m[2] ? Number(m[2]) : 0);
  const n = frNumber(s);
  return n === null ? null : Math.round(n);
}

/** Whole days from ISO date a to ISO date b (b - a). */
export function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** Add calendar months to an ISO date. */
export function addMonths(iso, months) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

export function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 1234.5 -> "1 234,50 €" */
export function euro(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return "";
  return `${Number(n).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
}

/** "2026-12-03" -> "03/12/2026" */
export function frDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

export const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
