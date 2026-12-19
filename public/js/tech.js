// Technician screen: job list -> job page (voice, text, photo) -> analysis -> send to the office.
// Plain ES module, no dependency. Every URL is relative so the page runs unchanged on the real server.

const app = document.getElementById("app");
const FILTER_KEY = "tech.filters.v1";
const MSG_NO_DICTATION = "Dictée indisponible sur ce navigateur : écrivez la note ci-dessous.";

const TYPE_LABEL = {
  depannage: "Dépannage", preventive: "Préventif", revisite: "Revisite",
  installation: "Installation", visite: "Visite", controle_fluide: "Contrôle fluide",
};
const RESULT_LABEL = {
  resolu: "Résolu", piece_a_commander: "Pièce à commander", non_resolu: "Non résolu", devis_a_faire: "Devis à faire",
};
const UNCERTAIN_LABEL = {
  parts: "Pièces", durationMin: "Durée", resultat: "Résultat", remarks: "Remarques",
  quoteNeeded: "Devis", leakCheck: "Contrôle d'étanchéité", returnNeeded: "Retour à prévoir",
};
const MIC_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2.5" width="6" height="12" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3.5"/></svg>';

let viewToken = 0;          // bumped on every navigation, async continuations check it
let teardown = null;        // cleanup of the current view (mic, audio)
let jobsData = null;        // last GET /api/jobs answer
let demoAudioPromise = null;

/* ---------- helpers ---------- */

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v; // static markup only (icons)
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : String(kid));
  }
  return el;
}

// replaceChildren that skips false / null / undefined (so "cond && node" is safe).
function put(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
}

async function api(path, opts = {}, timeoutMs = 90000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, { ...opts, signal: ctrl.signal });
  } catch (e) {
    const err = new Error(e && e.name === "AbortError"
      ? "Le serveur met trop de temps à répondre. Réessayez."
      : "Connexion impossible. Vérifiez le réseau et réessayez.");
    err.status = 0;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Erreur du serveur (${res.status}). Réessayez.`);
    err.status = res.status;
    throw err;
  }
  return data || {};
}

const postJson = (path, body, method = "POST") =>
  api(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const nf2 = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 });
const euro = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? "" : `${nf2.format(Number(n))} €`);
function frDate(iso) {
  if (!iso) return "";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}
function weekday(iso) {
  try { return new Date(`${iso}T12:00:00`).toLocaleDateString("fr-FR", { weekday: "short" }).replace(".", ""); } catch { return ""; }
}
function fmtDuration(min) {
  if (min === null || min === undefined) return null;
  const hrs = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (!hrs) return `${m} min`;
  return m ? `${hrs} h ${String(m).padStart(2, "0")}` : `${hrs} h`;
}
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const joinText = (a, b) => [a, b].map((s) => String(s || "").trim()).filter(Boolean).join("\n");
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function spinnerLine(text) {
  return h("div", { class: "status", role: "status" }, h("span", { class: "spinner" }), text);
}
function errorBox(message, onRetry, retryLabel = "Réessayer") {
  return h("div", { class: "msg", role: "alert" },
    h("div", null, h("strong", null, "Un problème est survenu"), message),
    onRetry && h("button", { class: "btn", type: "button", onclick: onRetry }, retryLabel));
}
function typeBadge(type) {
  const cls = type === "depannage" ? "badge badge-fill" : type === "preventive" ? "badge badge-soft" : "badge";
  return h("span", { class: cls }, TYPE_LABEL[type] || type || "Intervention");
}
const confirmBadge = () => h("span", { class: "badge badge-confirm" }, "à confirmer");

/* ---------- routing ---------- */

const currentJobId = () => new URLSearchParams(location.search).get("job");

function go(jobId) {
  history.pushState({}, "", jobId ? `${location.pathname}?job=${encodeURIComponent(jobId)}` : location.pathname);
  route();
}
function route() {
  if (teardown) { try { teardown(); } catch { /* ignore */ } teardown = null; }
  viewToken++;
  const id = currentJobId();
  if (id) showJob(id); else showList();
  window.scrollTo(0, 0);
}
window.addEventListener("popstate", route);

/* ---------- list view ---------- */

function loadFilters() {
  try { return JSON.parse(sessionStorage.getItem(FILTER_KEY)) || {}; } catch { return {}; }
}
function saveFilters(f) {
  try { sessionStorage.setItem(FILTER_KEY, JSON.stringify(f)); } catch { /* private mode */ }
}

async function showList() {
  const token = viewToken;
  const filters = { date: null, tech: "", q: "", ...loadFilters() };
  const listEl = h("div", { class: "jobs" });
  const countEl = h("p", { class: "count" });
  const chipsEl = h("div", { class: "chips", role: "group", "aria-label": "Date" });
  const techSel = h("select", { class: "field", "aria-label": "Technicien", onchange: () => { filters.tech = techSel.value; saveFilters(filters); paint(); } });
  const search = h("input", {
    class: "field", type: "search", placeholder: "Client ou numéro (ex. 0073)", "aria-label": "Rechercher une intervention",
    autocomplete: "off", autocapitalize: "off", spellcheck: "false", enterkeyhint: "search",
    oninput: () => { filters.q = search.value; saveFilters(filters); paint(); },
  });
  search.value = filters.q || "";

  app.replaceChildren(
    h("h1", null, "Mes interventions"),
    h("div", { class: "filters" }, search, chipsEl, techSel),
    countEl,
    listEl,
  );

  function paintFilters() {
    const { dates = [], techs = [] } = jobsData;
    if (filters.date !== "all" && !dates.includes(filters.date)) filters.date = dates.includes(todayIso()) ? todayIso() : (dates[0] || "all");
    if (filters.tech && !techs.includes(filters.tech)) filters.tech = "";
    const chip = (value, top, bottom) => h("button", {
      class: "chip", type: "button", "aria-pressed": String(filters.date === value),
      onclick: () => { filters.date = value; saveFilters(filters); paintFilters(); paint(); },
    }, h("small", null, top), bottom);
    chipsEl.replaceChildren(
      ...dates.map((d) => chip(d, weekday(d), frDate(d).slice(0, 5))),
      chip("all", "dates", "Toutes"),
    );
    techSel.replaceChildren(
      h("option", { value: "" }, "Tous les techniciens"),
      ...techs.map((t) => h("option", { value: t }, `Technicien ${t}`)),
    );
    techSel.value = filters.tech || "";
  }

  function paint() {
    if (!jobsData) return;
    const q = norm(filters.q).trim();
    let jobs = jobsData.jobs || [];
    if (q) {
      // A search looks through every date and technician so a job is found in two taps.
      jobs = jobs.filter((j) => norm(`${j.id} ${j.clientNom} ${j.machineLabel || ""} ${j.technicien || ""}`).includes(q));
    } else {
      if (filters.date && filters.date !== "all") jobs = jobs.filter((j) => j.date === filters.date);
      if (filters.tech) jobs = jobs.filter((j) => j.technicien === filters.tech);
    }
    jobs = [...jobs].sort((a, b) => `${a.date} ${a.creneau || ""} ${a.id}`.localeCompare(`${b.date} ${b.creneau || ""} ${b.id}`));
    const n = jobs.length;
    countEl.textContent = n === 0 ? "" : `${n} intervention${n > 1 ? "s" : ""}${q ? " trouvée" + (n > 1 ? "s" : "") + " (toutes dates)" : ""}`;
    if (!n) {
      listEl.replaceChildren(h("p", { class: "note" }, q ? "Aucune intervention ne correspond à cette recherche." : "Aucune intervention pour ce filtre."));
      return;
    }
    const showDate = q || filters.date === "all";
    listEl.replaceChildren(...jobs.map((j) => h("button", { class: `jobcard${j.submitted ? " sent" : ""}`, type: "button", onclick: () => go(j.id) },
      h("div", { class: "jobcard-top" },
        h("span", { class: "slot" }, showDate ? `${frDate(j.date).slice(0, 5)} · ${j.creneau || ""}` : (j.creneau || "Sans créneau")),
        j.submitted && h("span", { class: "badge badge-fill" }, "Envoyé"),
        typeBadge(j.type),
        j.priorite && h("span", { class: "badge badge-soft" }, j.priorite)),
      h("div", { class: "jobcard-client" }, j.clientNom || "Client inconnu"),
      h("div", { class: "jobcard-machine" }, j.machineLabel || "Machine non renseignée"),
      h("div", { class: "jobcard-foot" },
        h("span", null, j.id),
        j.technicien && h("span", null, `Tech ${j.technicien}`),
        j.pieceAttendue && h("span", null, `Pièce attendue : ${j.pieceAttendue}`)))));
  }

  async function load() {
    if (jobsData) { paintFilters(); paint(); } else listEl.replaceChildren(spinnerLine("Chargement des interventions..."));
    try {
      const data = await api("/api/jobs");
      if (token !== viewToken) return;
      jobsData = data;
      paintFilters();
      paint();
    } catch (e) {
      if (token !== viewToken) return;
      if (!jobsData) { countEl.textContent = ""; listEl.replaceChildren(errorBox(e.message, load)); }
    }
  }
  load();
}

/* ---------- audio helpers ---------- */

let audioCtx = null;
function getAudioCtx() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch { return null; }
}
function beep(ac) {
  return new Promise((resolve) => {
    if (!ac) return resolve();
    try {
      const t = ac.currentTime;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = "sine";
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      osc.connect(gain).connect(ac.destination);
      osc.start(t);
      osc.stop(t + 0.22);
      osc.onended = () => resolve();
      setTimeout(resolve, 450);
    } catch { resolve(); }
  });
}
function pickRecorderMime() {
  if (!window.MediaRecorder) return null;
  const wanted = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const m of wanted) {
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch { /* ignore */ }
  }
  return "";
}
// "live" recordings follow the screen language; recorded demo notes are always French.
const transcribe = (blob, type, live = false) =>
  api(live && document.documentElement.lang === "en" ? "/api/transcribe?lang=en" : "/api/transcribe", { method: "POST", headers: { "Content-Type": type || "audio/webm" }, body: blob }, 60000);

// Looks for a recorded demo voice note tied to this job. Resolves to { url, type } or null.
function findDemoAudio(jobId) {
  if (!demoAudioPromise) {
    demoAudioPromise = fetch("/api/demo-notes").then((res) => (res.ok ? res.json() : { notes: [] })).then((d) => d.notes || []).catch(() => []);
  }
  return demoAudioPromise.then((notes) => {
    const note = notes.find((n) => n.jobId === jobId);
    return note ? { url: note.audioUrl, type: note.audioType || "audio/mp4" } : null;
  });
}

// Downscale a photo to max 1600px on its long side, JPEG.
async function downscalePhoto(file, maxSide = 1600) {
  let source = null;
  let w = 0;
  let hgt = 0;
  let cleanup = () => {};
  try {
    source = await createImageBitmap(file, { imageOrientation: "from-image" });
    w = source.width; hgt = source.height;
    cleanup = () => source.close && source.close();
  } catch {
    const url = URL.createObjectURL(file);
    cleanup = () => URL.revokeObjectURL(url);
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("decode"));
      img.src = url;
    });
    w = source.naturalWidth; hgt = source.naturalHeight;
  }
  try {
    const scale = Math.min(1, maxSide / Math.max(w, hgt));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(hgt * scale));
    const c2d = canvas.getContext("2d");
    c2d.fillStyle = "#fff";
    c2d.fillRect(0, 0, canvas.width, canvas.height);
    c2d.drawImage(source, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob) throw new Error("encode");
    return blob;
  } finally {
    cleanup();
  }
}

/* ---------- job view ---------- */

async function showJob(jobId) {
  const token = viewToken;
  const back = h("button", { class: "back", type: "button", onclick: () => go(null) }, "Interventions");
  app.replaceChildren(back, spinnerLine("Chargement de l'intervention..."));
  let ctx;
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (token !== viewToken) return;
    ctx = data.context;
    if (!ctx || !ctx.job) throw new Error("Intervention introuvable.");
  } catch (e) {
    if (token !== viewToken) return;
    app.replaceChildren(back, errorBox(e.message, () => { if (token === viewToken) showJob(jobId); }));
    return;
  }
  renderJob(ctx, token);
}

function renderJob(ctx, token) {
  const { job, machine, coverage } = ctx;
  const alive = () => token === viewToken;
  const alreadySent = !!(jobsData && (jobsData.jobs || []).find((j) => j.id === job.id && j.submitted));

  let source = "text";      // "voice" | "text" | "photo"
  let busy = false;         // a transcription / OCR / analysis is running
  let preview = null;       // last { extraction, draft }
  let choices = new Map();  // part index -> chosen candidate
  let mic = null;           // live recording session
  let micState = "idle";    // idle | starting | recording | processing

  /* --- static job info --- */
  const machineCard = machine
    ? h("div", { class: "card" }, h("h2", null, "Machine"),
      h("dl", { class: "kv" },
        h("dt", null, "Type"), h("dd", null, machine.type || "Non renseigné"),
        h("dt", null, "Marque"), h("dd", null, machine.marque || "Non renseignée"),
        h("dt", null, "Modèle"), h("dd", null, machine.modele || "Non renseigné"),
        h("dt", null, "N° de série"), h("dd", null, machine.numeroSerie || "Non renseigné"),
        h("dt", null, "Gaz"), h("dd", null, machine.fluide ? `${machine.fluide}${machine.chargeKg ? ` (${nf.format(machine.chargeKg)} kg)` : ""}` : "Non renseigné"),
        machine.localisation && [h("dt", null, "Emplacement"), h("dd", null, machine.localisation)]))
    : h("div", { class: "card" }, h("h2", null, "Machine"), h("p", { class: "muted" }, "Aucune machine rattachée à cette intervention."));

  /* --- inputs --- */
  const ta = h("textarea", {
    class: "field", id: "note", rows: "6", placeholder: ctx.noteExample || "Ex. : Pompe remplacée, une heure dix, essais OK",
    oninput: () => { if (!ta.value.trim()) source = "text"; onTextChanged(); },
  });
  const micBtn = h("button", { class: "mic", type: "button", "aria-label": "Dicter le compte rendu", html: MIC_SVG, onclick: onMicTap });
  const micLabel = h("div", { class: "mic-label" }, "Parlez après le bip");
  const micSub = h("div", { class: "mic-sub" }, "Touchez le micro, parlez, touchez pour arrêter");
  const inputMsg = h("div", null);   // messages about mic / photo / demo
  const photoInput = h("input", { type: "file", accept: "image/*", capture: "environment", hidden: true, onchange: onPhoto });
  const photoBtn = h("button", { class: "btn", type: "button", onclick: () => photoInput.click() }, "Photo de la fiche papier");
  const demoBox = h("div", { class: "demo", hidden: true });
  const analyseBtn = h("button", { class: "btn btn-primary btn-big", type: "button", disabled: true, onclick: analyse }, "Analyser");
  const resultEl = h("div", { id: "resultat" });

  put(app,
    h("button", { class: "back", type: "button", onclick: () => go(null) }, "Interventions"),
    h("div", { class: "jobhead" },
      h("div", { class: "jobhead-meta" },
        typeBadge(job.type),
        job.priorite && h("span", { class: "badge badge-soft" }, job.priorite),
        h("span", { class: "muted" }, [frDate(job.date), job.creneau].filter(Boolean).join(" · "))),
      h("h1", null, job.clientNom || (ctx.client && ctx.client.nom) || "Client inconnu"),
      h("p", { class: "muted small" }, [job.id, ctx.client && ctx.client.ville, job.technicien && `Tech ${job.technicien}`].filter(Boolean).join(" · "))),
    alreadySent && h("p", { class: "note", style: "margin-bottom:12px" }, "Cette intervention a déjà été envoyée au bureau. Un nouvel envoi crée une nouvelle fiche."),
    machineCard,
    h("div", { class: "card coverage" }, h("h2", null, "Contrat"), h("p", null, (coverage && coverage.reason) || "Contrat non renseigné")),
    (job.notes || job.pieceAttendue) && h("div", { class: "card" }, h("h2", null, "Note du bureau"),
      job.notes && h("p", null, job.notes),
      job.pieceAttendue && h("p", { class: "small muted", style: "margin-top:6px" }, `Pièce attendue : ${job.pieceAttendue}`)),
    h("section", { class: "section" },
      h("h2", null, "Votre compte rendu"),
      h("div", { class: "micwrap" }, micBtn, micLabel, micSub),
      h("div", { class: "inputs" },
        inputMsg,
        h("div", null, h("label", { class: "label", for: "note" }, "ou écrivez ici"), ta),
        photoBtn, photoInput,
        demoBox,
        analyseBtn)),
    h("section", { class: "section" }, resultEl),
  );

  teardown = () => { killMic(); demoBox.querySelectorAll("audio").forEach((a) => a.pause()); };

  function refresh() {
    const rec = micState === "recording" || micState === "starting";
    analyseBtn.disabled = busy || rec || micState === "processing" || !ta.value.trim();
    photoBtn.disabled = busy || micState !== "idle";
    micBtn.disabled = micState === "starting" || micState === "processing" || busy;
    ta.readOnly = rec;
    demoBox.querySelectorAll("button").forEach((b) => { b.disabled = busy || micState !== "idle"; });
  }
  function setText(text, src) {
    ta.value = text;
    if (src) source = src;
    onTextChanged();
  }
  function onTextChanged() {
    // The note changed: the previous analysis no longer matches it.
    if (preview) { preview = null; choices = new Map(); resultEl.replaceChildren(); }
    refresh();
  }
  function say(node) { inputMsg.replaceChildren(...(node ? [node] : [])); }
  function fallbackToText(message) {
    say(h("div", { class: "msg", role: "alert" }, message));
    ta.focus();
    ta.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  /* --- microphone: browser dictation + recording sent to the server --- */
  function micIdleUi() {
    micBtn.classList.remove("rec");
    micBtn.innerHTML = MIC_SVG;
    micBtn.setAttribute("aria-label", "Dicter le compte rendu");
    micLabel.className = "mic-label";
    micLabel.textContent = "Parlez après le bip";
    micSub.textContent = "Touchez le micro, parlez, touchez pour arrêter";
  }
  function killMic() {
    if (!mic) return;
    const s = mic;
    mic = null;
    s.active = false;
    clearInterval(s.timer);
    try { if (s.recog) s.recog.abort(); } catch { /* ignore */ }
    try { if (s.recorder && s.recorder.state !== "inactive") s.recorder.stop(); } catch { /* ignore */ }
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
  }
  function onMicTap() {
    if (micState === "idle") startMic();
    else if (micState === "recording") stopMic();
  }

  async function startMic() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const canRecord = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
    if (!SR && !canRecord) return fallbackToText(MSG_NO_DICTATION);
    say(null);
    micState = "starting";
    micSub.textContent = "Autorisez le micro si le téléphone le demande";
    refresh();
    const ac = getAudioCtx(); // created inside the tap so the beep is allowed to play
    let stream = null;
    if (canRecord) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e) {
        if (!alive()) return;
        if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) {
          micState = "idle"; micIdleUi(); refresh();
          return fallbackToText("Micro refusé. Autorisez le micro dans les réglages du navigateur, ou écrivez votre compte rendu ci-dessous.");
        }
        if (!SR) {
          micState = "idle"; micIdleUi(); refresh();
          return fallbackToText("Aucun micro détecté sur cet appareil. Écrivez votre compte rendu ci-dessous.");
        }
      }
    }
    if (!alive()) { if (stream) stream.getTracks().forEach((t) => t.stop()); return; }
    await beep(ac);
    if (!alive()) { if (stream) stream.getTracks().forEach((t) => t.stop()); return; }

    const s = {
      active: true, stream, recorder: null, chunks: [], mime: "", recog: null,
      prefix: ta.value.trim(), doneFinal: "", curFinal: "", interim: "",
      srDead: !SR, srEnded: !SR, onSrEnd: null, restarts: 0, startedAt: Date.now(), timer: null,
    };
    mic = s;

    if (stream) {
      try {
        const mime = pickRecorderMime();
        s.recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
        s.recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size) s.chunks.push(ev.data); };
        s.recorder.start();
        s.mime = (s.recorder.mimeType || mime || "audio/webm").split(";")[0];
      } catch { s.recorder = null; }
    }

    if (SR) {
      try {
        const recog = new SR();
        recog.lang = document.documentElement.lang === "en" ? "en-US" : "fr-FR";
        recog.continuous = true;
        recog.interimResults = true;
        recog.onresult = (ev) => {
          let fin = "";
          let interim = "";
          for (let i = 0; i < ev.results.length; i++) {
            const txt = ev.results[i][0].transcript;
            if (!ev.results[i].isFinal) { interim += txt; continue; }
            // Some Android browsers repeat the whole sentence in each final result: keep the longest.
            if (fin.trim() && norm(txt).trim().startsWith(norm(fin).trim())) fin = txt; else fin += txt;
          }
          s.curFinal = fin;
          s.interim = interim;
          if (mic === s && s.active) paintDictation();
        };
        recog.onerror = (ev) => {
          if (["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported", "network"].includes(ev.error)) s.srDead = true;
        };
        recog.onend = () => {
          s.doneFinal = [s.doneFinal, s.curFinal || s.interim].map((x) => x.trim()).filter(Boolean).join(" ");
          s.curFinal = ""; s.interim = "";
          if (s.active && !s.srDead && s.restarts < 30) {
            s.restarts++;
            try { recog.start(); return; } catch { /* fall through */ }
          }
          s.srEnded = true;
          if (s.onSrEnd) s.onSrEnd();
        };
        recog.start();
        s.recog = recog;
      } catch { s.srDead = true; s.srEnded = true; }
    }

    if (!s.recorder && !s.recog) {
      killMic(); micState = "idle"; micIdleUi(); refresh();
      return fallbackToText(MSG_NO_DICTATION);
    }

    micState = "recording";
    micBtn.classList.add("rec");
    micBtn.innerHTML = '<span class="stop"></span>';
    micBtn.setAttribute("aria-label", "Arrêter l'enregistrement");
    micLabel.className = "timer";
    micSub.textContent = "Enregistrement en cours. Touchez pour arrêter";
    const tick = () => {
      const sec = Math.floor((Date.now() - s.startedAt) / 1000);
      micLabel.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
      if (sec >= 180 && mic === s) stopMic();
    };
    tick();
    s.timer = setInterval(tick, 250);
    // Keep the timer and the text box (live dictation) on screen while the technician talks.
    micBtn.closest("section").scrollIntoView({ block: "start", behavior: "smooth" });
    refresh();
  }

  function dictated(s) {
    return [s.doneFinal, s.curFinal, s.interim].map((x) => x.trim()).filter(Boolean).join(" ");
  }
  function paintDictation() {
    ta.value = joinText(mic.prefix, dictated(mic));
    ta.scrollTop = ta.scrollHeight;
  }

  async function stopMic() {
    const s = mic;
    if (!s || !s.active) return;
    s.active = false;
    clearInterval(s.timer);
    micState = "processing";
    micIdleUi();
    micSub.textContent = "";
    refresh();
    say(spinnerLine("Transcription en cours..."));

    const blobP = new Promise((resolve) => {
      if (!s.recorder || s.recorder.state === "inactive") return resolve(null);
      s.recorder.onstop = () => resolve(s.chunks.length ? new Blob(s.chunks, { type: s.mime }) : null);
      try { s.recorder.stop(); } catch { resolve(null); }
      setTimeout(() => resolve(s.chunks.length ? new Blob(s.chunks, { type: s.mime }) : null), 3000);
    });
    const srP = new Promise((resolve) => {
      if (!s.recog || s.srEnded) return resolve();
      s.onSrEnd = resolve;
      try { s.recog.stop(); } catch { resolve(); }
      setTimeout(resolve, 1800);
    });
    const [blob] = await Promise.all([blobP, srP]);
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
    if (mic === s) mic = null;
    if (!alive()) return;

    const spoken = dictated(s);
    if (spoken) setText(joinText(s.prefix, spoken), "voice");
    const snapshot = ta.value;
    micState = "idle";
    busy = true;
    refresh();

    const finish = (node) => { busy = false; say(node || null); refresh(); };
    const send = async () => {
      say(spinnerLine(spoken ? "Vérification de la transcription..." : "Transcription en cours..."));
      try {
        const data = await transcribe(blob, s.mime, true);
        if (!alive()) return;
        const text = String((data && data.text) || "").trim();
        // The server transcript is better: it replaces the browser dictation, unless the note was edited meanwhile
        // or the server heard far less than the browser did (muted recording on some phones).
        if (text && ta.value === snapshot && (!spoken || text.length >= spoken.length * 0.5)) setText(joinText(s.prefix, text), "voice");
        if (!text && !spoken) return finish(h("div", { class: "msg", role: "alert" }, "Rien entendu. Réessayez ou écrivez votre compte rendu ci-dessous."));
        finish();
      } catch (e) {
        if (!alive()) return;
        if (spoken) return finish();                        // keep the browser dictation, silently
        if (e.status === 503) { finish(); return fallbackToText(MSG_NO_DICTATION); }
        finish(errorBox(e.message, () => { busy = true; refresh(); send(); }));
      }
    };
    if (blob && blob.size > 0) return send();
    busy = false;
    if (spoken) { say(null); refresh(); return; }
    refresh();
    if (s.srDead) return fallbackToText(MSG_NO_DICTATION);
    say(h("div", { class: "msg", role: "alert" }, "Rien entendu. Réessayez ou écrivez votre compte rendu ci-dessous."));
  }

  /* --- photo of the paper sheet --- */
  async function onPhoto() {
    const file = photoInput.files && photoInput.files[0];
    photoInput.value = "";
    if (!file) return;
    let blob;
    busy = true; refresh();
    say(spinnerLine("Préparation de la photo..."));
    try {
      blob = await downscalePhoto(file);
    } catch {
      if (["image/jpeg", "image/png", "image/webp"].includes(file.type)) blob = file;
    }
    if (!alive()) return;
    if (!blob) {
      busy = false; refresh();
      return say(h("div", { class: "msg", role: "alert" }, "Cette photo ne peut pas être lue. Reprenez la photo ou écrivez votre compte rendu."));
    }
    const send = async () => {
      busy = true; refresh();
      say(spinnerLine("Lecture de la fiche en cours..."));
      try {
        const data = await api("/api/ocr", { method: "POST", headers: { "Content-Type": blob.type || "image/jpeg" }, body: blob }, 90000);
        if (!alive()) return;
        busy = false;
        const text = String((data && data.text) || "").trim();
        if (!text) { refresh(); return say(h("div", { class: "msg", role: "alert" }, "Aucun texte lisible sur la photo. Reprenez la photo ou écrivez votre compte rendu.")); }
        say(null);
        setText(joinText(ta.value, text), "photo");
        ta.scrollIntoView({ block: "center", behavior: "smooth" });
      } catch (e) {
        if (!alive()) return;
        busy = false; refresh();
        say(errorBox(e.message, send));
      }
    };
    send();
  }

  /* --- demo voice note (only when the audio file exists on the server) --- */
  findDemoAudio(job.id).then((demo) => {
    if (!demo || !alive()) return;
    // Playback uses a plain PCM WAV copy loaded into memory before any click (Safari stalled at 00:00
    // streaming the m4a); transcription keeps the original m4a, so the text does not change.
    const wavUrl = demo.url.replace(/\.m4a$/i, ".wav");
    const player = h("audio", { controls: true, preload: "auto", src: wavUrl, hidden: true });
    let memUrl = null;
    fetch(wavUrl).then((r) => (r.ok ? r.blob() : null)).then((b) => {
      if (!alive()) return;
      if (!b) { if (player.paused) player.src = demo.url; return; }
      memUrl = URL.createObjectURL(b);
      if (player.paused) player.src = memUrl;
    }).catch(() => {});
    const blobReady = fetch(demo.url).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
    const link = h("button", { class: "linkbtn", type: "button", onclick: runDemo }, "Note de démo");
    demoBox.replaceChildren(link, player);
    demoBox.hidden = false;
    refresh();
    async function runDemo() {
      if (busy || micState !== "idle") return;
      busy = true; refresh();
      player.hidden = false;
      if (memUrl && player.src !== memUrl) player.src = memUrl;
      else if (player.readyState > 0) { try { player.currentTime = 0; } catch { /* not seekable yet */ } }
      player.play().catch(() => {});
      say(spinnerLine("Transcription de la note de démo..."));
      try {
        let blob = await blobReady;
        if (!blob) {
          const res = await fetch(demo.url);
          if (!res.ok) throw new Error("La note de démo est introuvable.");
          blob = await res.blob();
        }
        const data = await transcribe(blob, demo.type);
        if (!alive()) return;
        busy = false;
        const text = String((data && data.text) || "").trim();
        if (!text) { refresh(); return say(h("div", { class: "msg", role: "alert" }, "La transcription est vide. Réessayez.")); }
        say(null);
        setText(text, "voice");
      } catch (e) {
        if (!alive()) return;
        busy = false; refresh();
        say(errorBox(e.message || "La note de démo n'a pas pu être transcrite.", runDemo));
      }
    }
  });

  /* --- analysis --- */
  async function analyse() {
    const text = ta.value.trim();
    if (!text || busy) return;
    busy = true; refresh();
    analyseBtn.replaceChildren(h("span", { class: "spinner" }), "Analyse en cours...");
    resultEl.replaceChildren();
    try {
      const data = await postJson(`/api/jobs/${encodeURIComponent(job.id)}/preview`, { text });
      if (!alive()) return;
      busy = false;
      analyseBtn.textContent = "Analyser";
      if (ta.value.trim() !== text) { refresh(); return; }
      preview = data;
      choices = new Map();
      renderResult();
      refresh();
      resultEl.scrollIntoView({ block: "start", behavior: "smooth" });
    } catch (e) {
      if (!alive()) return;
      busy = false;
      analyseBtn.textContent = "Analyser";
      refresh();
      resultEl.replaceChildren(errorBox(e.message, analyse));
    }
  }

  function renderResult() {
    const ex = preview.extraction || {};
    const draft = preview.draft || {};
    const uncertain = new Set(Array.isArray(ex.uncertain) ? ex.uncertain : []);
    const parts = Array.isArray(ex.parts) ? ex.parts : [];
    const row = (key, title, value, sub) => {
      const unknown = value === null || value === undefined || value === "";
      return h("div", { class: "row" },
        h("div", { class: "row-head" }, title, (unknown || uncertain.has(key)) && confirmBadge()),
        !unknown && h("div", { class: "row-val" }, value),
        sub && h("div", { class: "row-sub" }, sub));
    };

    const partNodes = parts.map((p, i) => {
      const chosen = choices.get(i);
      const cands = Array.isArray(p.candidates) ? p.candidates : [];
      const title = `${p.qty && p.qty !== 1 ? `${nf.format(p.qty)} x ` : ""}${p.description || p.libelle || "Pièce"}`;
      if (p.ref) {
        return h("div", { class: "part" },
          h("div", { class: "row-val" }, title, " ", p.toConfirm && confirmBadge()),
          h("div", { class: "row-sub" }, [p.ref, p.libelle, p.prixVenteHt !== null && p.prixVenteHt !== undefined ? euro(p.prixVenteHt) : null].filter(Boolean).join(" · ")));
      }
      return h("div", { class: "part" },
        h("div", { class: "row-val" }, title, " ", confirmBadge()),
        h("div", { class: "row-sub" }, cands.length
          ? (chosen ? `Référence choisie : ${chosen.ref}. Le montant sera ajouté à la facture à l'envoi, selon les règles du contrat.` : "Plusieurs références possibles. Touchez la bonne :")
          : "Référence introuvable au catalogue : le bureau la complétera."),
        cands.length > 0 && h("div", { class: "cands" }, cands.map((c) => h("button", {
          class: "cand", type: "button", "aria-pressed": String(!!chosen && chosen.ref === c.ref),
          onclick: () => { if (chosen && chosen.ref === c.ref) choices.delete(i); else choices.set(i, { ...c, qty: p.qty || 1, forDescription: p.description || "", rank: parts.slice(0, i).filter((q) => !q.ref && q.description === p.description).length }); renderResult(); },
        }, h("span", null, h("b", null, c.ref), c.libelle || ""), h("span", { class: "price" }, euro(c.prixVenteHt))))));
    });

    const extras = [ex.leakCheck && "Contrôle d'étanchéité réalisé", ex.returnNeeded && "Retour à prévoir", ex.quoteNeeded && "Devis à faire"].filter(Boolean);
    const otherUncertain = [...uncertain].filter((k) => !["parts", "durationMin", "resultat", "remarks"].includes(k));

    const understood = h("div", { class: "card" },
      h("h2", null, "Ce que j'ai compris"),
      h("div", { class: "rows" },
        h("div", { class: "row" },
          h("div", { class: "row-head" }, "Pièces", uncertain.has("parts") && confirmBadge()),
          partNodes.length ? partNodes : h("div", { class: "row-sub" }, "Aucune pièce posée")),
        row("durationMin", "Durée sur place", fmtDuration(ex.durationMin), ex.durationMin ? `${ex.durationMin} min` : "Durée non comprise : le bureau la confirmera."),
        row("resultat", "Résultat", ex.resultat ? (RESULT_LABEL[ex.resultat] || ex.resultat) : null),
        (ex.remarks || uncertain.has("remarks")) && row("remarks", "Remarques", ex.remarks || null),
        extras.length > 0 && h("div", { class: "row" }, h("div", { class: "row-head" }, "À noter"), extras.map((t) => h("div", { class: "row-val" }, t))),
        otherUncertain.length > 0 && h("div", { class: "row" },
          h("div", { class: "row-head" }, "Points flous", confirmBadge()),
          h("div", { class: "row-sub" }, otherUncertain.map((k) => UNCERTAIN_LABEL[k] || k).join(", ")))));

    const lines = Array.isArray(draft.lines) ? draft.lines : [];
    const qtyText = (l) => {
      if (l.unit === "h") return `${nf.format(l.qty)} h x ${euro(l.unitHt)}`;
      if (l.unit === "forfait") return l.qty === 1 ? "Forfait" : `${nf.format(l.qty)} forfaits`;
      return `${nf.format(l.qty)} x ${euro(l.unitHt)}`;
    };
    const invoice = h("div", { class: "card" },
      h("h2", null, "Facture (brouillon)"),
      lines.length
        ? h("div", { class: "lines" }, lines.map((l) => h("div", { class: `line${l.billed ? "" : " free"}${l.blocked ? " blocked" : ""}` },
          h("div", { class: "line-main" },
            h("div", null, h("div", { class: "line-label" }, l.label), h("div", { class: "line-qty" }, [qtyText(l), l.ref].filter(Boolean).join(" · "))),
            h("div", { class: "line-amt" }, euro(l.billed ? l.totalHt : 0))),
          h("div", { class: "line-rule" }, l.rule || ""))))
        : h("p", { class: "muted" }, "Aucune ligne de facture."),
      h("div", { class: "totals" },
        h("div", { class: "ht" }, h("span", null, "Total HT"), h("span", null, euro(draft.totalHt))),
        h("div", { class: "muted" }, h("span", null, "TVA (20 %)"), h("span", null, euro(draft.tva))),
        h("div", { class: "ttc" }, h("span", null, "Total TTC"), h("span", null, euro(draft.totalTtc)))));

    const unresolved = (Array.isArray(draft.unresolvedParts) ? draft.unresolvedParts : [])
      .map((u) => (typeof u === "string" ? u : (u && (u.description || u.libelle || u.ref)) || "")).filter(Boolean);
    const pending = [...choices.values()];

    const warranty = (Array.isArray(draft.warranty) ? draft.warranty : []).map((w) => h("div", { class: "card warranty" },
      h("h2", null, "Garantie constructeur"),
      h("div", { class: "amount" }, `${euro(w.claimHt)} à réclamer`),
      h("p", { class: "small", style: "margin-top:4px" }, [w.libelle, w.marque].filter(Boolean).join(" · ")),
      w.claimDeadline && h("p", { class: "small muted" }, `Demande à déposer avant le ${frDate(w.claimDeadline)}`),
      w.text && h("p", { class: "small", style: "margin-top:8px" }, w.text)));

    const flags = Array.isArray(draft.flags) ? draft.flags : [];
    const flagCard = flags.length > 0 && h("div", { class: "card" },
      h("h2", null, "À signaler au bureau"),
      h("div", { class: "flags" }, flags.map((f) => h("div", { class: "flag" },
        h("span", { class: "badge" }, f.label || f.code, f.amountHt !== null && f.amountHt !== undefined ? ` · ${euro(f.amountHt)}` : ""),
        f.detail && h("p", null, f.detail)))));

    const sendBtn = h("button", { class: "btn btn-primary btn-big", type: "button", onclick: () => submit(sendBtn, sendMsg) }, "Envoyer au bureau");
    const sendMsg = h("div", null);

    put(resultEl,
      understood,
      invoice,
      (unresolved.length > 0 || pending.length > 0) && h("p", { class: "note", style: "margin-bottom:12px" },
        pending.length > 0
          ? `Pièce choisie : ${pending.map((c) => `${c.ref} (${euro(c.prixVenteHt)} au catalogue)`).join(", ")}. Le total sera recalculé à l'envoi.`
          : `Pièce à confirmer, non comptée dans ce total : ${unresolved.join(", ")}.`),
      ...warranty,
      flagCard,
      h("div", { class: "actions" },
        sendMsg,
        sendBtn,
        h("button", { class: "btn", type: "button", onclick: () => { ta.focus(); ta.scrollIntoView({ block: "center", behavior: "smooth" }); } }, "Modifier le compte rendu")),
    );
  }

  /* --- send to the office --- */
  async function submit(sendBtn, sendMsg) {
    const text = ta.value.trim();
    if (!text || busy) return;
    busy = true; refresh();
    sendBtn.disabled = true;
    sendBtn.replaceChildren(h("span", { class: "spinner" }), "Envoi en cours...");
    sendMsg.replaceChildren();
    try {
      const data = await postJson(`/api/jobs/${encodeURIComponent(job.id)}/submit`, { text, source });
      let submission = data.submission;
      let patchFailed = false;
      // Parts the technician picked among the candidates: applied through the contract's PATCH so the rules recompute the invoice.
      const picked = [...choices.values()];
      if (picked.length && submission && submission.id) {
        const subParts = (submission.extraction && submission.extraction.parts) || [];
        const have = subParts.filter((p) => p.ref).map((p) => ({ id: p.id, ref: p.ref, qty: p.qty || 1 }));
        // The office record is read again from the same note: each pick settles the part still to
        // confirm that has the same wording. A pick that matches none is left for the office.
        const used = new Set();
        const extra = [];
        for (const c of picked) {
          // Same wording, then the same kilos or count, else the same position among parts worded alike.
          const same = subParts.filter((p) => !p.ref && p.description === c.forDescription);
          const byQty = same.filter((p) => !used.has(p.id) && Number(p.qty || 1) === Number(c.qty || 1));
          const atRank = same[c.rank] && !used.has(same[c.rank].id) && Number(same[c.rank].qty || 1) === Number(c.qty || 1) ? same[c.rank] : null;
          const target = byQty.length === 1 ? byQty[0] : atRank;
          if (!target) { patchFailed = true; continue; }
          used.add(target.id);
          extra.push({ ref: c.ref, qty: target.qty || c.qty || 1, settles: target.id });
        }
        if (extra.length) {
          try {
            const patched = await postJson(`/api/submissions/${encodeURIComponent(submission.id)}`, { parts: [...have, ...extra] }, "PATCH");
            if (patched && patched.submission) submission = patched.submission;
          } catch { patchFailed = true; }
        }
      }
      if (jobsData) { const j = (jobsData.jobs || []).find((x) => x.id === job.id); if (j) j.submitted = true; }
      if (!alive()) return;
      busy = false;
      showSent(ctx, submission, patchFailed);
    } catch (e) {
      if (!alive()) return;
      busy = false; refresh();
      sendBtn.disabled = false;
      sendBtn.textContent = "Envoyer au bureau";
      sendMsg.replaceChildren(errorBox(e.message, () => submit(sendBtn, sendMsg)));
    }
  }

  refresh();
}

/* ---------- confirmation ---------- */

function showSent(ctx, submission, patchFailed) {
  if (teardown) { try { teardown(); } catch { /* ignore */ } teardown = null; }
  viewToken++;
  const draft = (submission && submission.draft) || {};
  app.replaceChildren(h("div", { class: "sent-view" },
    h("div", { class: "tick", "aria-hidden": "true" }),
    h("h1", null, "Envoyé au bureau"),
    h("p", { class: "muted" }, [ctx.job.clientNom, ctx.job.id].filter(Boolean).join(" · ")),
    h("div", { class: "sent-total" }, euro(draft.totalHt)),
    h("p", { class: "muted" }, `Total HT · ${euro(draft.totalTtc)} TTC`),
    h("p", { class: "small muted", style: "margin-top:8px" }, patchFailed
      ? "La pièce choisie n'a pas pu être ajoutée : le bureau la confirmera."
      : "Le bureau valide la facture. Rien d'autre à faire."),
    h("button", { class: "btn btn-primary btn-big", type: "button", onclick: () => go(null) }, "Intervention suivante")));
  window.scrollTo(0, 0);
}

route();
