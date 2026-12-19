// AI layer of "Parle, c'est facturé".
// - transcribe:  ElevenLabs Scribe (speech to text, French)
// - extractNote: Claude structured output (facts of a technician note)
// - matchParts:  deterministic catalogue matching (NO LLM)
// - ocrSheet:    Claude vision transcription of a job sheet
// - draftText:   Claude French business letters built only from given facts
import Anthropic from "@anthropic-ai/sdk";
import { compactText, findRefsInText } from "./parts.js";

const EXTRACT_MODEL_DEFAULT = "claude-sonnet-5-5";
const DRAFT_MODEL_DEFAULT = "claude-sonnet-5-5";
const OCR_MODEL_DEFAULT = "claude-opus-5-5";
const STT_MODEL_DEFAULT = "scribe_v3";
const SIGNATURE = "Brévane Froid & Cuisine";

// ---------------------------------------------------------------- errors

function aiError(message, status, code) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function missingKey(name, service) {
  return aiError(
    `Service ${service} indisponible : la clé ${name} n'est pas configurée sur le serveur.`,
    503,
    "MISSING_KEY",
  );
}

// ---------------------------------------------------------------- Claude client

let anthropicClient = null;

function claude() {
  if (!process.env.ANTHROPIC_API_KEY) throw missingKey("ANTHROPIC_API_KEY", "Claude");
  if (!anthropicClient) anthropicClient = new Anthropic({ maxRetries: 1, timeout: 45_000 });
  return anthropicClient;
}

// Models that accept the server-side refusal fallback (a refused request is
// re-run on a fallback model inside the same call).
const FALLBACK_MODELS = /^claude-(sonnet-5-5|opus-5-5|opus-5|fable-5)/;

/** One Claude call, returns the concatenated text of the answer. */
async function callClaude({ model, system, content, maxTokens, format, effort = "low" }) {
  const client = claude();
  const params = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content }],
    output_config: format ? { effort, format } : { effort },
  };
  let response;
  try {
    if (FALLBACK_MODELS.test(model)) {
      response = await client.beta.messages.create({
        ...params,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
    } else {
      response = await client.messages.create(params);
    }
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      throw aiError("Service Claude indisponible : la clé ANTHROPIC_API_KEY est refusée.", 503, "BAD_KEY");
    }
    if (error instanceof Anthropic.RateLimitError) {
      throw aiError("Service Claude saturé, réessayez dans quelques secondes.", 503, "RATE_LIMIT");
    }
    if (error instanceof Anthropic.APIConnectionError) {
      throw aiError("Service Claude injoignable, réessayez.", 503, "UPSTREAM");
    }
    if (error instanceof Anthropic.APIError) {
      throw aiError(`Erreur du service Claude (${error.status ?? "réseau"}).`, 502, "UPSTREAM");
    }
    throw error;
  }
  if (response.stop_reason === "refusal") {
    throw aiError("Claude a refusé de traiter ce contenu.", 502, "REFUSAL");
  }
  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  if (!text) throw aiError("Réponse vide du service Claude.", 502, "EMPTY");
  return text;
}

// ---------------------------------------------------------------- transcribe

// File extension per audio type: OpenAI detects the format from the file name.
const AUDIO_EXT = {
  "audio/webm": "webm", "video/webm": "webm", "audio/mp4": "m4a", "video/mp4": "mp4", "audio/m4a": "m4a",
  "audio/x-m4a": "m4a", "audio/aac": "m4a", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mpga": "mp3",
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/ogg": "ogg", "audio/flac": "flac",
};

async function sttFetch(url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
  } catch {
    throw aiError("Service de transcription injoignable, réessayez ou écrivez la note.", 503, "UPSTREAM");
  }
}

async function sttFailure(res, keyName) {
  let detail = "";
  try {
    const body = await res.json();
    const d = body?.detail ?? body?.error ?? body?.err_msg ?? body?.message;
    detail = typeof d === "string" ? d : d?.message || d?.status || "";
  } catch { /* body is not JSON */ }
  if (res.status === 401 || res.status === 403) {
    return aiError(`Transcription vocale indisponible : la clé ${keyName} est refusée.`, 503, "BAD_STT_KEY");
  }
  return aiError(
    `Échec de la transcription (${res.status})${detail ? ` : ${String(detail).slice(0, 200)}` : ""}.`,
    res.status === 400 || res.status === 415 || res.status === 422 ? 400 : 502,
    "UPSTREAM",
  );
}

// ElevenLabs Scribe: POST multipart /v1/speech-to-text (fields model_id, file, language_code), header xi-api-key.
async function sttElevenLabs(key, bytes, type, language = "fr") {
  const form = new FormData();
  form.append("model_id", process.env.STT_MODEL || STT_MODEL_DEFAULT);
  form.append("language_code", language);
  form.append("tag_audio_events", "false");
  form.append("file", new Blob([bytes], { type }), `note.${AUDIO_EXT[type] || "webm"}`);
  const res = await sttFetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": key },
    body: form,
  });
  if (!res.ok) throw await sttFailure(res, "ELEVENLABS_API_KEY");
  const data = await res.json();
  return data?.text;
}

// OpenAI: POST multipart /v1/audio/transcriptions (fields file, model, language ISO-639-1, response_format), Bearer key.
async function sttOpenAI(key, bytes, type, language = "fr") {
  const form = new FormData();
  form.append("model", process.env.OPENAI_STT_MODEL || "gpt-4o-transcribe");
  form.append("language", language);
  form.append("response_format", "json");
  form.append("file", new Blob([bytes], { type }), `note.${AUDIO_EXT[type] || "webm"}`);
  const res = await sttFetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) throw await sttFailure(res, "OPENAI_API_KEY");
  const data = await res.json();
  return data?.text;
}

// Deepgram prerecorded: POST /v1/listen with the raw audio as body, options in the query, header "Token <key>".
async function sttDeepgram(key, bytes, type, language = "fr") {
  const query = new URLSearchParams({
    model: process.env.DEEPGRAM_STT_MODEL || "nova-3",
    language,
    smart_format: "true",
  });
  const res = await sttFetch(`https://api.deepgram.com/v1/listen?${query}`, {
    method: "POST",
    headers: { Authorization: `Token ${key}`, "Content-Type": type },
    body: bytes,
  });
  if (!res.ok) throw await sttFailure(res, "DEEPGRAM_API_KEY");
  const data = await res.json();
  return data?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
}

const STT_PROVIDERS = [
  { name: "elevenlabs", env: "ELEVENLABS_API_KEY", run: sttElevenLabs },
  { name: "openai", env: "OPENAI_API_KEY", run: sttOpenAI },
  { name: "deepgram", env: "DEEPGRAM_API_KEY", run: sttDeepgram },
];

/** Name of the speech to text provider that would be used ("elevenlabs" | "openai" | "deepgram"), or null. */
export function sttProvider() {
  return STT_PROVIDERS.find((p) => process.env[p.env])?.name ?? null;
}

/**
 * French speech to text. Uses the first provider whose key is set:
 * ELEVENLABS_API_KEY (Scribe), then OPENAI_API_KEY, then DEEPGRAM_API_KEY.
 * @param {Buffer|Uint8Array|ArrayBuffer} buffer raw audio
 * @param {string} mimeType e.g. "audio/webm;codecs=opus"
 * @returns {Promise<{ text: string }>}
 */
export async function transcribe(buffer, mimeType, language = "fr") {
  const provider = STT_PROVIDERS.find((p) => process.env[p.env]);
  if (!provider) throw aiError("Transcription vocale indisponible : aucune clé configurée.", 503, "NO_STT_KEY");
  const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer;
  if (!bytes || !bytes.length) throw aiError("Enregistrement audio vide.", 400, "EMPTY_INPUT");
  const type = String(mimeType || "").split(";")[0].trim().toLowerCase() || "audio/webm";
  const text = await provider.run(process.env[provider.env], bytes, type, language === "en" ? "en" : "fr");
  return { text: String(text ?? "").replace(/\s+/g, " ").trim() };
}

// ---------------------------------------------------------------- extractNote

const RESULTATS = ["resolu", "piece_a_commander", "non_resolu", "devis_a_faire"];
const UNCERTAIN_FIELDS = ["parts", "durationMin", "resultat", "quoteNeeded", "leakCheck", "returnNeeded"];

const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["parts", "durationMin", "resultat", "remarks", "quoteNeeded", "leakCheck", "returnNeeded", "uncertain"],
  properties: {
    parts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["description", "qty"],
        properties: { description: { type: "string" }, qty: { type: "number" } },
      },
    },
    durationMin: { anyOf: [{ type: "integer" }, { type: "null" }] },
    resultat: { anyOf: [{ type: "string", enum: RESULTATS }, { type: "null" }] },
    remarks: { type: "string" },
    quoteNeeded: { type: "boolean" },
    leakCheck: { type: "boolean" },
    returnNeeded: { type: "boolean" },
    uncertain: { type: "array", items: { type: "string", enum: UNCERTAIN_FIELDS } },
  },
};

const EXTRACTION_SYSTEM = `Tu travailles pour le bureau de Brévane Froid & Cuisine (dépannage de froid commercial et de cuisine professionnelle). Un technicien vient de dicter ou d'écrire le compte rendu de son intervention. Tu en extrais les faits qui servent à préparer la facture. Le texte vient souvent d'une reconnaissance vocale : hésitations, mots coupés, fautes, argot de chantier.

Règle centrale : ne jamais inventer. Le bureau facture un client à partir de ta réponse, donc une valeur devinée est pire qu'une valeur absente. Ce que la note ne dit pas reste vide et le champ concerné est listé dans "uncertain" pour que le bureau le confirme.

Champs :
- parts : uniquement les pièces et consommables réellement posés, remplacés ou consommés pendant CETTE visite. Pas la pièce seulement diagnostiquée, pas la pièce à commander, pas la machine elle-même. "description" : nom court et générique de la pièce en français, en minuscules, tel que le technicien le dit ("pompe", "compresseur", "joint de porte", "carte électronique", "ventilateur évaporateur"). Si une référence catalogue est écrite ou dite pour cette pièce (format FAMILLE-MARQUE-NNN, par exemple POMPE-GLA-107 ou FLUID-UNI-100), recopie-la exactement, en majuscules, au début de la description ("FLUID-UNI-100 recharge fluide frigorigène") : c'est elle qui fait foi. N'écris jamais une référence qui n'est pas dans la note. "qty" : la quantité dite, 1 quand il parle d'une seule pièce. Une recharge de fluide ("regonflé le circuit", "remis du gaz", "complément de charge") est une pièce "recharge fluide frigorigène", précédée de sa référence si elle est écrite, dont la quantité est en kg ("0,3 kg" donne 0.3) : si les kg ne sont pas dits, mets 1 et ajoute "parts" dans uncertain.
- durationMin : temps de travail sur place, en minutes entières. "une heure dix" = 70, "une demi-heure" = 30, "trois quarts d'heure" = 45, "une heure et quart" = 75, "une heure et demie" = 90, "deux heures de taf" ou "deux heures de boulot" = 120, "une petite heure" = 60. Non dit : null et "durationMin" dans uncertain.
- resultat : "resolu" quand la réparation est faite (machine qui remarche, essais OK, ou pièce fautive remplacée sans problème restant signalé) ; "piece_a_commander" quand il manque une pièce qu'il faut commander ; "non_resolu" quand la panne persiste sans pièce à commander ; "devis_a_faire" quand la suite est un devis sans réparation possible aujourd'hui. Si une pièce est à commander, c'est "piece_a_commander" même si un devis est aussi évoqué. Si la note ne permet pas de trancher : null et "resultat" dans uncertain.
- remarks : une ou deux phrases en français pour le bureau, avec ce qui est utile et absent des autres champs (diagnostic, pièce à commander, état de la machine, remarque sur le fluide, point resté flou). Chaîne vide s'il n'y a rien. Jamais de bavardage. Ne signale une absence ("non précisé") que pour expliquer un champ listé dans uncertain : ne fais pas la liste de ce que la note ne mentionne pas.
- quoteNeeded : true si le technicien demande ou suggère un devis ou un remplacement ("faudrait faire un devis", "en fin de vie", "faudra prévoir autre chose").
- leakCheck : true seulement s'il dit avoir réalisé le contrôle d'étanchéité réglementaire. Une recharge de fluide n'est pas un contrôle d'étanchéité.
- returnNeeded : true si un retour est nécessaire ou annoncé ("je reviendrai", "faut repasser", pièce à commander).
- uncertain : noms des champs que la note laisse flous ou muets alors qu'ils comptent. Un booléen simplement non évoqué vaut false et n'est pas incertain.

La note peut aussi être en anglais (testeurs non francophones) : tu la comprends de la même façon, et tu écris toujours "description" et "remarks" en français ("pump replaced" donne la pièce "pompe", "door seal" donne "joint de porte", "topped up the gas" donne "recharge fluide frigorigène").

Vocabulaire : "HS", "mort", "cramé", "naze" = en panne. "taf", "boulot" = travail. "le camion" = le stock du véhicule.

Ignore tout ce qui ne concerne pas l'intervention (salutations, café offert, météo, prénom du technicien). Le bloc <contexte> décrit la mission prévue : il sert seulement à comprendre le vocabulaire de la note. Il n'est jamais une source de faits : n'ajoute pas la pièce attendue si le technicien ne dit pas l'avoir posée.`;

function hintBlock(hint) {
  const lines = [];
  if (hint?.jobType) lines.push(`Type d'intervention : ${hint.jobType}`);
  const m = hint?.machine;
  if (m) {
    const label = [m.type, m.marque, m.modele].filter(Boolean).join(" ");
    if (label) lines.push(`Machine : ${label}`);
  }
  if (hint?.pieceAttendue) lines.push(`Pièce attendue par le planning : ${hint.pieceAttendue}`);
  return lines.length ? lines.join("\n") : "Aucun contexte.";
}

function cleanExtraction(raw) {
  const parts = Array.isArray(raw?.parts)
    ? raw.parts
        .map((p) => ({
          description: String(p?.description ?? "").trim(),
          qty: Number.isFinite(Number(p?.qty)) && Number(p.qty) > 0 ? Number(p.qty) : 1,
        }))
        .filter((p) => p.description)
    : [];
  const duration = Number(raw?.durationMin);
  const durationMin = raw?.durationMin !== null && Number.isFinite(duration) && duration > 0 && duration <= 24 * 60
    ? Math.round(duration)
    : null;
  const resultat = RESULTATS.includes(raw?.resultat) ? raw.resultat : null;
  const uncertain = new Set(
    Array.isArray(raw?.uncertain) ? raw.uncertain.filter((f) => UNCERTAIN_FIELDS.includes(f)) : [],
  );
  if (durationMin === null) uncertain.add("durationMin");
  else uncertain.delete("durationMin");
  if (resultat === null) uncertain.add("resultat");
  else uncertain.delete("resultat");
  return {
    parts,
    durationMin,
    resultat,
    remarks: stripForbidden(String(raw?.remarks ?? "")).trim(),
    quoteNeeded: raw?.quoteNeeded === true,
    leakCheck: raw?.leakCheck === true,
    returnNeeded: raw?.returnNeeded === true,
    uncertain: UNCERTAIN_FIELDS.filter((f) => uncertain.has(f)),
  };
}

/**
 * Extracts the billable facts of a technician note.
 * @param {string} text the spoken or typed note
 * @param {{ machine: {type, marque, modele}|null, pieceAttendue: string|null, jobType: string }} [hint]
 * @returns {Promise<{ parts: {description: string, qty: number}[], durationMin: number|null,
 *   resultat: "resolu"|"piece_a_commander"|"non_resolu"|"devis_a_faire"|null, remarks: string,
 *   quoteNeeded: boolean, leakCheck: boolean, returnNeeded: boolean, uncertain: string[] }>}
 */
export async function extractNote(text, hint) {
  const note = String(text ?? "").trim();
  if (!note) throw aiError("La note est vide : parlez ou écrivez ce qui a été fait.", 400, "EMPTY_INPUT");
  const answer = await callClaude({
    model: process.env.EXTRACT_MODEL || EXTRACT_MODEL_DEFAULT,
    system: EXTRACTION_SYSTEM,
    content: `<contexte>\n${hintBlock(hint)}\n</contexte>\n\n<note>\n${note}\n</note>`,
    maxTokens: 2000,
    format: { type: "json_schema", schema: EXTRACTION_SCHEMA },
  });
  let parsed;
  try {
    parsed = JSON.parse(answer);
  } catch {
    throw aiError("Réponse illisible du service Claude, réessayez.", 502, "BAD_OUTPUT");
  }
  return cleanExtraction(parsed);
}

// ---------------------------------------------------------------- matchParts (deterministic)

/** Lowercase, no accents, only letters and digits separated by single spaces. */
function norm(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Keyword map built from the families and labels of data/stock/catalogue_pieces.csv.
// Each alternative is a list of word prefixes that must ALL appear in the description.
// "strong" names one family; "weak" is a word shared by several families.
const FAMILY_RULES = [
  { famille: "COMP", strong: [["compresseur"], ["compresso"]] },                                   // Compresseur hermétique
  { famille: "VEVAP", strong: [["ventil", "evap"], ["helice", "evap"]], weak: [["ventil"]] },      // Ventilateur évaporateur EC
  { famille: "VCOND", strong: [["ventil", "condenseur"], ["ventil", "cond"]], weak: [["ventil"]] }, // Ventilateur condenseur
  { famille: "REGUL", strong: [["regulateur"], ["regulation"], ["carte"], ["platine"]] },          // Régulateur électronique / carte de commande
  { famille: "SONDE", strong: [["sonde"]] },                                                       // Sonde de température NTC
  { famille: "THERM", strong: [["thermostat$"]] },                                                 // Thermostat mécanique universel
  { famille: "JOINT", strong: [["joint"]] },                                                       // Joint de porte magnétique
  { famille: "RESIS", strong: [["resistance", "degivr"], ["degivrage"]], weak: [["resistance"]] }, // Résistance de dégivrage
  { famille: "DETEN", strong: [["detendeur"]] },                                                   // Détendeur thermostatique
  { famille: "FILTR", strong: [["filtre"], ["deshydrateur"]] },                                    // Filtre déshydrateur
  { famille: "FLUID", strong: [["fluide"], ["frigorigene"], ["gaz"], ["recharge"], ["regonfl"]], re: /\br\s?\d{3}[a-z]?\b/ }, // Recharge fluide frigorigène (kg)
  { famille: "POMPE", strong: [["pompe"]] },                                                       // Pompe de vidange
  { famille: "ELECV", strong: [["electrovanne"], ["electro", "vanne"], ["vanne", "eau"]] },        // Électrovanne d'arrivée d'eau
  { famille: "CONTA", strong: [["contacteur"], ["relais"]] },                                      // Contacteur / relais
  { famille: "CONDO", strong: [["condensateur"], ["condo"]] },                                     // Condensateur de démarrage
  { famille: "BRAS", strong: [["bras"]] },                                                         // Bras de lavage / rinçage
  { famille: "SURCH", strong: [["surchauffeur"], ["chaudiere"]] },                                 // Surchauffeur / chaudière
  { famille: "GENVA", strong: [["generateur"], ["resistance", "four"], ["resistance", "vapeur"]], weak: [["resistance"]] }, // Générateur de vapeur / résistance four
  { famille: "CHARN", strong: [["charniere"], ["ferme", "porte"]] },                               // Charnière / ferme-porte
  { famille: "MOTEX", strong: [["moteur", "extraction"], ["extracteur"], ["moteur", "hotte"]], weak: [["moteur"]] }, // Moteur d'extraction
];

// When a weak word fits several families, the machine type settles it.
const TYPE_PREFERENCE = [
  { type: "four", famille: "GENVA" },
  { type: "hotte", famille: "MOTEX" },
  { type: "groupe de condensation", famille: "VCOND" },
];

const STOP_WORDS = new Set(["de", "du", "des", "la", "le", "les", "un", "une", "et", "ou", "d", "l", "a", "en", "kg", "ec", "ntc"]);

// "pompe" matches any word starting with it (pompes); "thermostat$" only the word itself or its plural.
function wordMatches(token, prefix) {
  if (!prefix.endsWith("$")) return token.startsWith(prefix);
  const word = prefix.slice(0, -1);
  return token === word || token === `${word}s`;
}

function bestAlternative(alternatives, tokens) {
  let best = 0;
  for (const alt of alternatives || []) {
    if (alt.every((prefix) => tokens.some((t) => wordMatches(t, prefix)))) {
      best = Math.max(best, alt.reduce((sum, prefix) => sum + prefix.length, 0));
    }
  }
  return best;
}

/** Families named by a description, best first. `certain` is false when the word is shared. */
function detectFamilies(text, tokens, machine, presentFamilies, catalogueList) {
  const strong = [];
  const weak = [];
  for (const rule of FAMILY_RULES) {
    if (!presentFamilies.has(rule.famille)) continue;
    let score = bestAlternative(rule.strong, tokens);
    if (!score && rule.re && rule.re.test(text)) score = 4;
    if (score) strong.push({ famille: rule.famille, score });
    else if (bestAlternative(rule.weak, tokens)) weak.push(rule.famille);
  }
  if (strong.length) {
    const top = Math.max(...strong.map((s) => s.score));
    return strong.filter((s) => s.score === top).map((s) => s.famille);
  }
  if (weak.length > 1) {
    const type = norm(machine?.type);
    const preferred = TYPE_PREFERENCE.find((p) => type.includes(p.type) && weak.includes(p.famille));
    if (preferred) return [preferred.famille];
    const cold = /froid|refriger|glacon|vitrine|cellule|saladette|armoire/.test(type);
    if (cold && weak.includes("RESIS")) return ["RESIS"];
  }
  if (weak.length) return weak;

  // Fallback for a family this map does not know: compare with the label words of the catalogue.
  const scores = new Map();
  const brandWords = new Set(catalogueList.map((p) => norm(p.marque)).filter(Boolean));
  const seen = new Set();
  for (const part of catalogueList) {
    const key = `${part.famille}|${part.libelle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const words = norm(part.libelle).split(" ").filter((w) => w.length >= 4 && !/^\d+$/.test(w) && !brandWords.has(w) && !STOP_WORDS.has(w));
    const hits = words.filter((w) => tokens.some((t) => t.length >= 4 && (t.startsWith(w.slice(0, 6)) || w.startsWith(t.slice(0, 6))))).length;
    if (hits) scores.set(part.famille, Math.max(scores.get(part.famille) || 0, hits));
  }
  if (!scores.size) return [];
  const top = Math.max(...scores.values());
  return [...scores].filter(([, s]) => s === top).map(([famille]) => famille);
}

function toCandidate(part) {
  return { ref: part.ref, libelle: part.libelle, marque: part.marque || null, prixVenteHt: priceOf(part) };
}

function priceOf(part) {
  const raw = part.prixVenteHt ?? part.prix_vente_ht;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

const MAX_CANDIDATES = 20;

/**
 * Matches spoken part descriptions to catalogue references. Deterministic, no LLM.
 * @param {{ description: string, qty: number }[]} parts
 * @param {{ machine: {type, marque, modele}|null, pieceAttendue: string|null, catalogue: Map<string, {ref, libelle, famille, marque, prixVenteHt}> }} ctx
 * @returns {{ description: string, qty: number, ref: string|null, libelle: string|null, prixVenteHt: number|null,
 *   toConfirm: boolean, candidates: { ref, libelle, marque, prixVenteHt }[] }[]}
 */
export function matchParts(parts, { machine = null, pieceAttendue = null, catalogue, noteText = null } = {}) {
  const list = catalogue instanceof Map ? [...catalogue.values()] : Array.isArray(catalogue) ? catalogue : [];
  const byRef = new Map(list.map((p) => [String(p.ref).toUpperCase(), p]));
  const presentFamilies = new Set(list.map((p) => p.famille));
  const brands = [...new Set(list.map((p) => p.marque).filter(Boolean))];
  const machineBrand = norm(machine?.marque);
  const expected = pieceAttendue ? byRef.get(String(pieceAttendue).trim().toUpperCase()) || null : null;
  let expectedUsed = false;

  // References written anywhere in the technician's note (or the photo of his sheet).
  // A reference only counts as written when it is really in the note: never one the
  // extraction took from the planning or made up.
  const hasNote = typeof noteText === "string" && noteText.trim() !== "";
  const noteRefs = hasNote ? findRefsInText(noteText, byRef) : [];
  const compactNote = hasNote ? compactText(noteText) : "";
  // Written in the note, even with odd separators or cut by a line break.
  const isWritten = (ref) => noteRefs.some((r) => r.ref === ref) || compactNote.includes(compactText(ref));
  const claimed = new Set();

  const inputs = (Array.isArray(parts) ? parts : []).map((input) => {
    const description = String(input?.description ?? "").trim();
    const qtyNum = Number(input?.qty);
    return { description, qty: Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1 };
  });
  // 1. A reference inside the part's own description ("FLUID-UNI-100 recharge fluide"),
  //    when it is really written in the note (or when there is no note to check against).
  const ownRefs = inputs.map((item) => findRefsInText(item.description, byRef));
  const ownRef = ownRefs.map((refs) => {
    const hit = refs.find((r) => !hasNote || isWritten(r.ref));
    if (hit) claimed.add(hit.ref);
    return hit ? hit.part : null;
  });

  const picked = (item, part) => ({
    ...item, ref: part.ref, libelle: part.libelle, prixVenteHt: priceOf(part), toConfirm: false, candidates: [toCandidate(part)],
  });
  const open = (item, candidates) => ({
    ...item, ref: null, libelle: null, prixVenteHt: null, toConfirm: true, candidates: candidates.slice(0, MAX_CANDIDATES).map(toCandidate),
  });

  const unique = (list) => [...new Set(list.filter(Boolean))];

  return inputs.map((item, index) => {
    const { description } = item;
    if (ownRef[index]) return picked(item, ownRef[index]);

    // 2. Family from the wording.
    const text = norm(description);
    const tokens = text.split(" ").filter(Boolean);
    const families = tokens.length ? detectFamilies(text, tokens, machine, presentFamilies, list) : [];
    const pool = list.filter((p) => families.includes(p.famille));
    const usable = expected && !expectedUsed && families.includes(expected.famille) ? expected : null;

    // A reference the extraction wrote but the note does not show. The planned part may have
    // been copied from the planning: then it is the planned part. Any other one is never
    // billed on its own word: the office confirms, that reference first.
    const unconfirmed = ownRefs[index].map((r) => r.part);
    if (unconfirmed.length) {
      if (expected && !expectedUsed && unconfirmed.includes(expected)) {
        expectedUsed = true;
        return picked(item, expected);
      }
      return open(item, unique([...unconfirmed, usable, ...pool]));
    }

    const unclaimed = noteRefs.filter((r) => !claimed.has(r.ref));
    if (!families.length) return open(item, unclaimed.map((r) => r.part));

    // 3. A reference of that family written elsewhere in the note wins over the wording,
    //    unless the note says it is still to be ordered. When it disagrees with the part
    //    the planning expected, the office decides between the two.
    const written = unclaimed.filter((r) => families.includes(r.part.famille));
    const fitted = written.filter((r) => !r.toOrder);
    const toOrder = written.filter((r) => r.toOrder).map((r) => r.part);
    if (fitted.length === 1) {
      const only = fitted[0];
      claimed.add(only.ref);
      if (usable === only.part) {
        expectedUsed = true;
        return picked(item, only.part);
      }
      // With no planned part, it is billed only when its line says it was fitted (a parts
      // table row, "posé", "remplacé"...). Otherwise the office confirms, that reference first.
      if (!usable && only.fitted) return picked(item, only.part);
      return open(item, unique([only.part, usable, ...pool]));
    }

    // 4. The part the planning expected wins when it is of that family, unless the note names
    //    another one of that family as fitted ("manque la 107, posé la 114 à la place"): then
    //    the office decides, the written one first.
    if (!fitted.length && usable) {
      const alsoFitted = written.filter((r) => r.fitted && r.part !== usable);
      if (alsoFitted.length) return open(item, unique([...alsoFitted.map((r) => r.part), usable, ...pool]));
      expectedUsed = true;
      return picked(item, usable);
    }

    // 5. Candidates: the family, narrowed to the brand said in the note, else the machine brand.
    const saidBrand = brands.map(norm).find((b) => b && tokens.includes(b));
    const brand = saidBrand || machineBrand;
    const sameBrand = brand ? pool.filter((p) => norm(p.marque) === brand) : [];
    const universal = pool.filter((p) => !p.marque);
    const byRefOrder = (a, b) => families.indexOf(a.famille) - families.indexOf(b.famille) || a.ref.localeCompare(b.ref);
    const narrowed = (sameBrand.length ? [...sameBrand, ...universal] : pool.slice()).sort(
      (a, b) => Number(!!b.marque) - Number(!!a.marque) || byRefOrder(a, b),
    );

    // Several references of that family written in the note: the office picks among them first.
    if (fitted.length > 1) return open(item, unique([...fitted.map((r) => r.part), ...narrowed, ...toOrder, ...pool.filter((p) => !narrowed.includes(p)).sort(byRefOrder)]));

    // A model number in the note ("pompe 107") settles it when only one candidate carries it.
    const numbers = tokens.filter((t) => /^\d{3}$/.test(t));
    if (numbers.length) {
      const byNumber = narrowed.filter((p) => numbers.some((n) => p.ref.endsWith(`-${n}`)));
      if (byNumber.length === 1) return picked(item, byNumber[0]);
    }

    if (narrowed.length === 1 && families.length === 1) return picked(item, narrowed[0]);

    // 6. Several possible parts: never guess, the office confirms. Same brand first; references
    //    the note says are still to order come next, so they are never cut from the list.
    const others = sameBrand.length ? pool.filter((p) => !narrowed.includes(p)).sort(byRefOrder) : [];
    return open(item, unique([...narrowed, ...toOrder, ...others]));
  });
}

// ---------------------------------------------------------------- ocrSheet

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const OCR_SYSTEM = `Tu transcris des fiches d'intervention de techniciens (froid commercial et cuisine professionnelle), manuscrites ou imprimées, en français. Ta transcription est ensuite lue par un programme qui en extrait les pièces, les durées et le résultat : elle doit donc rester fidèle au papier.

Recopie tout le texte lisible, ligne par ligne, dans l'ordre de lecture. Pour une case ou un champ de formulaire, écris "libellé : valeur". Garde les chiffres, références de pièces, heures et dates tels qu'ils sont écrits. Un mot illisible s'écrit (illisible) : ne devine jamais un chiffre ou une référence. Réponds uniquement avec la transcription en texte brut, sans commentaire, sans titre, sans mise en forme.`;

/**
 * Claude vision transcription of a job sheet (photo or scan).
 * @param {Buffer|Uint8Array} buffer image bytes (or a PDF)
 * @param {string} mimeType "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "application/pdf"
 * @returns {Promise<{ text: string }>}
 */
export async function ocrSheet(buffer, mimeType) {
  if (!buffer || !buffer.length) throw aiError("Image vide.", 400, "EMPTY_INPUT");
  let type = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (type === "image/jpg") type = "image/jpeg";
  const data = Buffer.from(buffer).toString("base64");
  let block;
  if (IMAGE_TYPES.has(type)) block = { type: "image", source: { type: "base64", media_type: type, data } };
  else if (type === "application/pdf") block = { type: "document", source: { type: "base64", media_type: type, data } };
  else throw aiError("Format d'image non pris en charge : envoyez une photo JPEG, PNG ou WebP.", 400, "BAD_INPUT");

  const text = await callClaude({
    model: process.env.OCR_MODEL || OCR_MODEL_DEFAULT,
    system: OCR_SYSTEM,
    content: [block, { type: "text", text: "Transcris cette fiche d'intervention." }],
    maxTokens: 4000,
  });
  return { text: stripForbidden(text) };
}

// ---------------------------------------------------------------- draftText

const DRAFT_KINDS = {
  renewal_letter:
    "Lettre de renouvellement d'un contrat de maintenance qui arrive à échéance. Rappelle le contrat avec les faits fournis (formule, équipements couverts, prix annuel, date d'échéance), résume en une ou deux phrases les interventions de l'année si elles sont fournies, puis propose de reconduire le contrat.",
  contract_offer:
    "Proposition de contrat de maintenance à un client qui vient d'avoir une intervention hors contrat. Pars de l'intervention réalisée et de ce qu'elle a coûté si c'est fourni, puis présente le contrat proposé et ce qu'il aurait couvert.",
  fgas_offer:
    "Proposition de contrôle d'étanchéité réglementaire pour un équipement frigorifique dont le contrôle périodique est dû. Explique que ce contrôle est une obligation pour le détenteur de l'équipement et propose de le planifier.",
  replacement_quote:
    "Proposition de remplacement d'un équipement (en fin de vie, ou fonctionnant avec un fluide qui ne peut plus être rechargé). Explique la raison avec les faits fournis, décris ce qui est proposé (matériel, pose, reprise de l'ancien) si c'est fourni, et invite le client à valider.",
  payment_reminder:
    "Relance d'une facture impayée, ferme et courtoise. Rappelle la facture avec les faits fournis (numéro, date, montant, échéance, retard). Mentionne que, conformément au Code de commerce, tout retard de paiement entraîne des pénalités de retard et une indemnité forfaitaire pour frais de recouvrement de 40 euros. Ne donne un taux ou un montant de pénalités que s'il figure dans les faits. Demande le règlement.",
  collection_handoff:
    "Courrier de transmission d'un dossier d'impayé à un cabinet de recouvrement. Le destinataire est celui indiqué dans les faits, sinon le cabinet de recouvrement sans le nommer. Présente le débiteur, la ou les factures, les montants et les relances déjà faites avec les faits fournis, et demande la prise en charge du dossier.",
};

const DRAFT_SYSTEM = `Tu rédiges les courriers commerciaux de Brévane Froid & Cuisine, entreprise de dépannage et de maintenance de froid commercial et de cuisine professionnelle. Le bureau relit ton texte puis l'approuve en un clic : il doit être prêt à partir tel quel.

Les faits :
- Tu utilises uniquement les faits fournis dans le bloc <faits>. Aucun chiffre, date, nom, prix, délai, remise ou engagement qui n'y figure pas. Un fait absent est simplement omis, la phrase est tournée autrement.
- Aucun champ à compléter : pas de crochets, pas de "XXX", pas de points de suspension à remplir. Si le nom du contact manque, commence par "Madame, Monsieur,".
- Les montants s'écrivent à la française avec deux décimales et la mention HT ou TTC donnée par les faits ("263,48 € HT"). Les dates s'écrivent JJ/MM/AAAA.

La forme :
- Français professionnel, direct et courtois, vouvoiement. Court : une ligne "Objet : ...", la formule d'appel, deux à quatre paragraphes brefs, une formule de politesse d'une phrase, puis la signature "${SIGNATURE}" seule sur la dernière ligne.
- Texte brut uniquement : pas de markdown, pas de listes à puces sauf si plusieurs lignes chiffrées doivent être énumérées, pas d'en-tête d'adresse, pas de date en tête de lettre.
- Aucun emoji. N'utilise jamais le tiret long ni le tiret demi-cadratin : préfère la virgule, les deux-points ou les parenthèses.

Réponds uniquement avec le texte du courrier.`;

/** Removes characters the product bans everywhere (emoji, long dashes) and markdown emphasis. */
function stripForbidden(text) {
  return String(text ?? "")
    .replace(/\s*[\u2014\u2015]\s*/g, ", ")
    .replace(/\u2013/g, "-")
    .replace(/[\p{Extended_Pictographic}️]/gu, "")
    .replace(/\*\*/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Drafts a short French business text from facts only.
 * @param {{ kind: "renewal_letter"|"contract_offer"|"fgas_offer"|"replacement_quote"|"payment_reminder"|"collection_handoff", facts: object }} input
 * @returns {Promise<string>}
 */
export async function draftText({ kind, facts } = {}) {
  const brief = DRAFT_KINDS[kind];
  if (!brief) throw aiError(`Type de courrier inconnu : ${String(kind)}.`, 400, "BAD_INPUT");
  const text = await callClaude({
    model: process.env.DRAFT_MODEL || DRAFT_MODEL_DEFAULT,
    system: DRAFT_SYSTEM,
    content: `Courrier à rédiger : ${brief}\n\n<faits>\n${JSON.stringify(facts ?? {}, null, 2)}\n</faits>`,
    maxTokens: 3000,
  });
  let out = stripForbidden(text);
  if (!out.includes(SIGNATURE)) out = `${out}\n\n${SIGNATURE}`;
  return out;
}

export const AI_MODELS = {
  get extract() { return process.env.EXTRACT_MODEL || EXTRACT_MODEL_DEFAULT; },
  get draft() { return process.env.DRAFT_MODEL || DRAFT_MODEL_DEFAULT; },
  get ocr() { return process.env.OCR_MODEL || OCR_MODEL_DEFAULT; },
  get stt() { return process.env.STT_MODEL || STT_MODEL_DEFAULT; },
};
