// Offline tests of matchParts against the real parts catalogue (no network, no key).
import test from "node:test";
import assert from "node:assert/strict";
import { loadCsv, frNumber } from "../src/csv.js";
import { matchParts, extractNote, draftText, ocrSheet, transcribe, sttProvider } from "../src/ai.js";

const catalogue = new Map(
  loadCsv("stock/catalogue_pieces.csv").map((row) => [
    row.ref,
    {
      ref: row.ref,
      libelle: row.libelle,
      famille: row.famille,
      marque: row.marque || null,
      prixAchatHt: frNumber(row.prix_achat_ht),
      prixVenteHt: frNumber(row.prix_vente_ht),
    },
  ]),
);

const glaceo = { type: "Machine à glaçons", marque: "Glacéo", modele: "GLA-MG123" };
// Candidates of the given brand must form the head of the list.
function assertBrandFirst(candidates, brand) {
  const flags = candidates.map((c) => c.marque === brand);
  assert.equal(flags[0], true, `le premier candidat doit être ${brand}`);
  const firstOther = flags.indexOf(false);
  if (firstOther >= 0) assert.ok(!flags.slice(firstOther).includes(true), "même marque d'abord");
}
const match = (description, opts = {}) =>
  matchParts([{ description, qty: 1 }], { machine: glaceo, pieceAttendue: null, catalogue, ...opts })[0];

test("la pièce attendue gagne quand elle est de la bonne famille", () => {
  const r = match("pompe", { pieceAttendue: "POMPE-GLA-107" });
  assert.equal(r.ref, "POMPE-GLA-107");
  assert.equal(r.toConfirm, false);
  assert.equal(r.libelle, "Pompe de vidange Glacéo 107");
  assert.equal(r.prixVenteHt, 134.48);
  assert.equal(r.qty, 1);
});

test("la pièce attendue est ignorée quand la famille ne correspond pas", () => {
  const r = match("compresseur", { pieceAttendue: "POMPE-GLA-107" });
  assert.equal(r.ref, null);
  assert.equal(r.toConfirm, true);
  assert.ok(r.candidates.every((c) => c.ref.startsWith("COMP-")));
});

test("compresseur sans pièce attendue : à confirmer, candidats de la marque de la machine", () => {
  const r = match("compresseur");
  assert.equal(r.ref, null);
  assert.equal(r.libelle, null);
  assert.equal(r.prixVenteHt, null);
  assert.equal(r.toConfirm, true);
  assert.ok(r.candidates.length > 1);
  const glaceoComps = [...catalogue.values()].filter((p) => p.famille === "COMP" && p.marque === "Glacéo").map((p) => p.ref).sort();
  assert.deepEqual(r.candidates.slice(0, glaceoComps.length).map((c) => c.ref), glaceoComps);
  assertBrandFirst(r.candidates, "Glacéo");
  assert.ok(r.candidates.every((c) => c.ref.startsWith("COMP-")));
  assert.ok(r.candidates.every((c) => typeof c.prixVenteHt === "number" && c.libelle));
  assert.ok(r.candidates.length <= 20);
});

test("insensible aux accents et à la casse", () => {
  const a = match("Électrovanne d'arrivée d'eau");
  const b = match("ELECTROVANNE");
  assert.ok(a.candidates.length > 1);
  assert.deepEqual(a.candidates.map((c) => c.ref), b.candidates.map((c) => c.ref));
  assert.ok(a.candidates.every((c) => c.ref.startsWith("ELECV-")));
  assertBrandFirst(a.candidates, "Glacéo");
  const m = matchParts([{ description: "POMPE", qty: 2 }], {
    machine: { type: "Machine à glaçons", marque: "glaceo", modele: "" }, pieceAttendue: "pompe-gla-107", catalogue,
  })[0];
  assert.equal(m.ref, "POMPE-GLA-107");
  assert.equal(m.qty, 2);
});

test("joint de porte : famille universelle, à confirmer parmi les joints", () => {
  const r = match("joint de porte");
  assert.equal(r.ref, null);
  assert.equal(r.toConfirm, true);
  assert.ok(r.candidates.length > 1);
  assert.ok(r.candidates.every((c) => c.ref.startsWith("JOINT-UNI-")));
  const withExpected = match("joint de porte changé", { pieceAttendue: "JOINT-UNI-114" });
  assert.equal(withExpected.ref, "JOINT-UNI-114");
});

test("charabia : aucune référence, aucun candidat", () => {
  const r = match("zblorg quantique du flux");
  assert.equal(r.ref, null);
  assert.equal(r.toConfirm, true);
  assert.deepEqual(r.candidates, []);
});

test("référence dictée telle quelle et numéro de modèle", () => {
  assert.equal(match("pompe POMPE-GLA-121").ref, "POMPE-GLA-121");
  assert.equal(match("la pompe 114").ref, "POMPE-GLA-114");
});

test("carte électronique, recharge de fluide, mots partagés", () => {
  const four = { type: "Four mixte", marque: "Vulcane", modele: "" };
  const carte = match("carte électronique", { machine: four });
  assert.ok(carte.candidates.length > 0 && carte.candidates.every((c) => c.ref.startsWith("REGUL-")));
  assertBrandFirst(carte.candidates, "Vulcane");
  const fluide = match("recharge fluide frigorigène");
  assert.ok(fluide.candidates.every((c) => c.ref.startsWith("FLUID-UNI-")));
  assert.ok(match("regonflé le circuit en R404A").candidates.every((c) => c.ref.startsWith("FLUID-")));
  const resFour = match("résistance", { machine: four });
  assert.ok(resFour.candidates.every((c) => c.ref.startsWith("GENVA-")));
  assertBrandFirst(resFour.candidates, "Vulcane");
  const resFroid = match("résistance", { machine: { type: "Chambre froide négative", marque: "Polarys", modele: "" } });
  assert.ok(resFroid.candidates.every((c) => c.ref.startsWith("RESIS-")));
  assertBrandFirst(resFroid.candidates, "Polarys");
  const ventilo = match("ventilateur", { machine: { type: "Armoire réfrigérée", marque: "Kalda", modele: "" } });
  const fams = new Set(ventilo.candidates.filter((c) => c.marque === "Kalda").map((c) => c.ref.split("-")[0]));
  assert.deepEqual([...fams].sort(), ["VCOND", "VEVAP"]);
  assert.equal(ventilo.ref, null);
  assertBrandFirst(ventilo.candidates, "Kalda");
  assert.ok(match("ventilateur condenseur", { machine: four }).candidates.every((c) => c.ref.startsWith("VCOND-")));
  assert.ok(match("détendeur thermostatique").candidates.every((c) => c.ref.startsWith("DETEN-")));
  assert.ok(match("thermostat").candidates.every((c) => c.ref.startsWith("THERM-UNI-")));
  assert.ok(match("condensateur de démarrage").candidates.every((c) => c.ref.startsWith("CONDO-UNI-")));
});

test("marque inconnue : toute la famille, jamais de choix silencieux", () => {
  const r = match("compresseur", { machine: null });
  assert.equal(r.ref, null);
  assert.equal(r.toConfirm, true);
  assert.ok(r.candidates.length > 5 && r.candidates.length <= 20);
});

test("la pièce attendue ne sert qu'une fois, plusieurs pièces dans la note", () => {
  const out = matchParts(
    [{ description: "pompe", qty: 1 }, { description: "pompe", qty: 1 }, { description: "joint", qty: 3 }],
    { machine: glaceo, pieceAttendue: "POMPE-GLA-107", catalogue },
  );
  assert.equal(out.length, 3);
  assert.equal(out[0].ref, "POMPE-GLA-107");
  assert.equal(out[1].ref, null);
  assert.equal(out[2].qty, 3);
  assert.deepEqual(matchParts([], { machine: glaceo, pieceAttendue: null, catalogue }), []);
});

test("toutes les familles du catalogue sont reconnues par leur libellé", () => {
  const seen = new Map();
  for (const p of catalogue.values()) if (!seen.has(p.famille)) seen.set(p.famille, p);
  for (const [famille, part] of seen) {
    const label = part.libelle.replace(part.marque || "\u0000", "").replace(/\d+$/, "");
    const r = matchParts([{ description: label, qty: 1 }], { machine: { type: "", marque: part.marque, modele: "" }, pieceAttendue: null, catalogue })[0];
    assert.ok(r.candidates.length > 0, `aucun candidat pour ${famille}`);
    assert.ok(r.candidates.some((c) => c.ref.startsWith(`${famille}-`)), `${famille} absent des candidats pour "${label}"`);
  }
});

// ---- clés absentes et fournisseurs de transcription (fetch simulé, aucun appel réseau)

const KEYS = ["ANTHROPIC_API_KEY", "ELEVENLABS_API_KEY", "OPENAI_API_KEY", "DEEPGRAM_API_KEY"];
async function withEnv(values, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const realFetch = globalThis.fetch;
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
function fakeFetch(body, status = 200) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return calls;
}
const audio = Buffer.from([1, 2, 3, 4]);

test("aucune clé : erreurs 503 claires en français", async () => {
  await withEnv({}, async () => {
    assert.equal(sttProvider(), null);
    await assert.rejects(() => transcribe(audio, "audio/webm"), (err) =>
      err.status === 503 && err.code === "NO_STT_KEY" && err.message === "Transcription vocale indisponible : aucune clé configurée.");
    await assert.rejects(() => extractNote("pompe changée", null), (err) => err.status === 503 && err.code === "MISSING_KEY" && /ANTHROPIC_API_KEY/.test(err.message));
    await assert.rejects(() => draftText({ kind: "contract_offer", facts: {} }), (err) => err.status === 503);
    await assert.rejects(() => ocrSheet(Buffer.from([1]), "image/png"), (err) => err.status === 503);
  });
  await withEnv({ ELEVENLABS_API_KEY: "" }, async () => {
    await assert.rejects(() => transcribe(audio, "audio/webm"), (err) => err.code === "NO_STT_KEY");
  });
});

test("transcription ElevenLabs Scribe : requête multipart conforme", async () => {
  await withEnv({ ELEVENLABS_API_KEY: "k-el", OPENAI_API_KEY: "k-oa", DEEPGRAM_API_KEY: "k-dg" }, async () => {
    assert.equal(sttProvider(), "elevenlabs");
    const calls = fakeFetch({ language_code: "fra", text: "  J'ai remplacé   la pompe. " });
    const out = await transcribe(audio, "audio/webm;codecs=opus");
    assert.deepEqual(out, { text: "J'ai remplacé la pompe." });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/speech-to-text");
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.headers["xi-api-key"], "k-el");
    const form = calls[0].init.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get("model_id"), "scribe_v3");
    assert.equal(form.get("language_code"), "fr");
    const file = form.get("file");
    assert.equal(file.type, "audio/webm");
    assert.equal(file.name, "note.webm");
    assert.equal(file.size, 4);
  });
});

test("transcription OpenAI : requête multipart conforme", async () => {
  await withEnv({ OPENAI_API_KEY: "k-oa", DEEPGRAM_API_KEY: "k-dg" }, async () => {
    assert.equal(sttProvider(), "openai");
    const calls = fakeFetch({ text: "Joint de porte changé." });
    const out = await transcribe(audio, "audio/mp4");
    assert.deepEqual(out, { text: "Joint de porte changé." });
    assert.equal(calls[0].url, "https://api.openai.com/v1/audio/transcriptions");
    assert.equal(calls[0].init.headers.Authorization, "Bearer k-oa");
    const form = calls[0].init.body;
    assert.equal(form.get("model"), "gpt-4o-transcribe");
    assert.equal(form.get("language"), "fr");
    assert.equal(form.get("response_format"), "json");
    assert.equal(form.get("file").name, "note.m4a");
  });
});

test("transcription Deepgram : audio brut et options dans l'URL", async () => {
  await withEnv({ DEEPGRAM_API_KEY: "k-dg" }, async () => {
    assert.equal(sttProvider(), "deepgram");
    const calls = fakeFetch({ results: { channels: [{ alternatives: [{ transcript: "Compresseur neuf posé.", confidence: 0.98 }] }] } });
    const out = await transcribe(audio, "audio/mpeg");
    assert.deepEqual(out, { text: "Compresseur neuf posé." });
    const url = new URL(calls[0].url);
    assert.equal(url.origin + url.pathname, "https://api.deepgram.com/v1/listen");
    assert.equal(url.searchParams.get("language"), "fr");
    assert.equal(url.searchParams.get("model"), "nova-3");
    assert.equal(calls[0].init.headers.Authorization, "Token k-dg");
    assert.equal(calls[0].init.headers["Content-Type"], "audio/mpeg");
    assert.equal(calls[0].init.body, audio);
  });
});

test("transcription : clé refusée et audio vide", async () => {
  await withEnv({ ELEVENLABS_API_KEY: "bad" }, async () => {
    fakeFetch({ detail: { status: "invalid_api_key", message: "Invalid API key" } }, 401);
    await assert.rejects(() => transcribe(audio, "audio/webm"), (err) => err.status === 503 && err.code === "BAD_STT_KEY" && !err.message.includes("bad"));
    await assert.rejects(() => transcribe(Buffer.alloc(0), "audio/webm"), (err) => err.status === 400);
  });
});
