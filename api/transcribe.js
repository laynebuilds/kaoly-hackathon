// Speech to text endpoint for the Vercel front door. The speech key lives in
// this host's environment; every other path is forwarded to the app server.
import { transcribe } from "../src/ai.js";

const MAX_BYTES = 4 * 1024 * 1024;
const DAILY_LIMIT = 300;
const hits = new Map();

function allowed(ip) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${ip}`;
  const n = (hits.get(key) || 0) + 1;
  hits.set(key, n);
  if (hits.size > 5000) hits.clear();
  return n <= DAILY_LIMIT;
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

export async function POST(request) {
  const ip = (request.headers.get("x-forwarded-for") || "inconnu").split(",")[0].trim();
  if (!allowed(ip)) return json(429, { error: "Limite quotidienne atteinte pour la dictée. Écrivez la note, ou réessayez demain." });
  const buffer = Buffer.from(await request.arrayBuffer());
  if (!buffer.length) return json(400, { error: "Aucun enregistrement reçu." });
  if (buffer.length > MAX_BYTES) return json(413, { error: "Enregistrement trop long. Gardez la note sous une minute." });
  const mime = (request.headers.get("content-type") || "audio/webm").split(";")[0];
  try {
    const language = new URL(request.url).searchParams.get("lang") === "en" ? "en" : "fr";
    const { text } = await transcribe(buffer, mime, language);
    return json(200, { text });
  } catch (err) {
    return json(err.status || 502, { error: err.message || "Transcription impossible pour le moment." });
  }
}
