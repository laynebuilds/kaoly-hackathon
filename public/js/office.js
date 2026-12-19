// Office screen: validation queue, invoice draft editor, lazy tabs.
// Plain ES module, no framework. All fetch URLs are relative.

const POLL_MS = 4000;
const SAVE_DEBOUNCE_MS = 400;
const SEARCH_DEBOUNCE_MS = 250;
const DEMO_REPLAY_ID = "LY26-5271";

const TAB_MODULES = {
  valider: null,
  renouvellements: "/js/tab-renewals.js",
  devis: "/js/tab-quotes.js",
  impayes: "/js/tab-payments.js",
  envois: "/js/tab-outbox.js",
  preuve: "/js/tab-score.js",
};

const state = {
  tab: "valider",
  queue: [],
  queueSig: "",
  counter: null,
  shownRecovered: 0,
  loaded: false,
  selectedId: null,
  current: null,
  currentSig: "",
  edit: null, // { durationMin: number|null, leakCheck: boolean, parts: [{ ref, qty, label, unitHt }] }
  dirty: { durationMin: false, parts: false, leakCheck: false },
  editVersion: 0,
  saveTimer: null,
  saveSeq: 0,
  appliedSeq: 0,
  inflight: 0,
  saveError: null,
  durationInvalid: false,
  approving: false,
  approveError: null,
  lastWriteAt: 0,
  search: { q: "", seq: 0, timer: null, results: null, error: null, loading: false },
};

const savedDuration = new Map(); // sid -> last duration the server accepted
const dismissed = new Set(); // "sid|part id" of parts to confirm the office chose to leave out
const partKey = (sid, p) => `${sid}|${p.id || p.description}`;
const isKgPart = (p) => /\(kg\)/i.test(String(p?.label || p?.libelle || "")) || /^FLUID-/.test(String(p?.ref || ""));
const dismissedFor = (sid) => [...dismissed].filter((k) => k.startsWith(`${sid}|`)).map((k) => k.slice(sid.length + 1));
const tabState = {}; // tab -> "loading" | "mounted" | "failed"

/* ---------- small helpers ---------- */

const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k in el && k !== "list") el[k] = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : String(kid));
  }
  return el;
}

const nf2 = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nfQty = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 });
const num = (n) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
const euro = (n) => `${nf2.format(num(n))} €`;
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

function frDate(iso) {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso);
}

function frTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

const JOB_TYPES = {
  depannage: "Dépannage",
  preventive: "Maintenance préventive",
  revisite: "Revisite",
  installation: "Installation",
  visite: "Visite",
  controle_fluide: "Contrôle fluide",
};
const SOURCES = { voice: "Note vocale", text: "Note écrite", photo: "Photo de la fiche" };
const UNCERTAIN = {
  durationMin: "durée",
  parts: "pièces",
  resultat: "résultat",
  quoteNeeded: "devis",
  leakCheck: "contrôle d'étanchéité",
  returnNeeded: "retour nécessaire",
  remarks: "remarques",
};

async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Connexion au serveur impossible. Vérifiez le réseau puis réessayez.");
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error((data && data.error) || `Le serveur a répondu par une erreur (${res.status}). Réessayez.`);
  if (data == null) throw new Error("Réponse du serveur illisible. Réessayez.");
  return data;
}

const subUrl = (sid, suffix = "") => `/api/submissions/${encodeURIComponent(sid)}${suffix}`;

/* ---------- submission accessors ---------- */

const clientName = (s) => s?.context?.client?.nom || s?.context?.job?.clientNom || "Client inconnu";
const isApproved = (s) => s?.status === "approved";
const sigOf = (s) => JSON.stringify([s.status, s.approvedAt, s.text, s.draft, s.extraction, s.offers, s.sms]);

function machineLabel(m) {
  if (!m) return null;
  return [m.type, m.marque, m.modele].filter(Boolean).join(" ");
}

function partsFromSubmission(s) {
  // The matched parts on the record, each with its id so an edit names the exact part.
  const matched = (s?.extraction?.parts || []).filter((p) => p && p.ref);
  if (matched.length || !(s?.draft?.lines || []).some((l) => l.kind === "part")) {
    return matched.map((p) => ({ id: p.id || null, ref: p.ref, qty: num(p.qty) || 1, label: p.libelle || p.description || p.ref, unitHt: p.prixVenteHt ?? null }));
  }
  return (s?.draft?.lines || [])
    .filter((l) => l.kind === "part" && l.ref)
    .map((l) => ({ id: null, ref: l.ref, qty: num(l.qty) || 1, label: l.label || l.ref, unitHt: l.unitHt }));
}

function initialDuration(s) {
  if (savedDuration.has(s.id)) return savedDuration.get(s.id);
  const d = s?.extraction?.durationMin ?? s?.context?.job?.recorded?.durationMin;
  return typeof d === "number" ? d : null;
}

function initEdit(s) {
  state.edit = {
    durationMin: initialDuration(s),
    leakCheck: Boolean(s?.extraction?.leakCheck) || (s?.draft?.lines || []).some((l) => l.kind === "leak_check"),
    parts: partsFromSubmission(s),
  };
  state.dirty = { durationMin: false, parts: false, leakCheck: false };
  state.durationInvalid = false;
  state.saveError = null;
}

const anyDirty = () => state.dirty.durationMin || state.dirty.parts || state.dirty.leakCheck;
const busy = () => anyDirty() || state.saveTimer != null || state.inflight > 0 || state.approving;

function blockedKeys(s) {
  const keys = new Set();
  for (const l of s?.draft?.audit?.blockedLines || []) keys.add(`${l.kind}|${l.ref || ""}`);
  return keys;
}

/* ---------- header counter ---------- */

function animateEuro(el, from, to) {
  if (el._raf) cancelAnimationFrame(el._raf);
  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce || from === to) {
    el.textContent = euro(to);
    return;
  }
  const start = performance.now();
  const dur = 900;
  el.classList.add("counting");
  const step = (now) => {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = euro(from + (to - from) * eased);
    if (t < 1) el._raf = requestAnimationFrame(step);
    else {
      el.textContent = euro(to);
      el.classList.remove("counting");
    }
  };
  el._raf = requestAnimationFrame(step);
}

function renderCounter() {
  const c = state.counter;
  if (!c) return;
  const pending = num(c.pendingCount);
  $("#stat-pending").textContent = String(pending);
  $("#stat-pending-ht").textContent = `${euro(c.pendingHt)} HT`;
  $("#stat-warranty").textContent = euro(c.warrantyHt);
  $("#stat-approved").textContent = `HT · ${plural(num(c.approvedCount), "facture approuvée", "factures approuvées")}`;
  const tabCount = $("#tab-count-valider");
  tabCount.hidden = pending === 0;
  tabCount.textContent = String(pending);
  const to = num(c.recoveredHt);
  if (to !== state.shownRecovered) {
    animateEuro($("#stat-recovered"), state.shownRecovered, to);
    state.shownRecovered = to;
  } else if (!$("#stat-recovered")._raf) {
    $("#stat-recovered").textContent = euro(to);
  }
}

/* ---------- queue ---------- */

function sortQueue(list) {
  return list
    .map((s, i) => ({ s, i }))
    .sort((a, b) => {
      const ta = Date.parse(a.s.createdAt) || 0;
      const tb = Date.parse(b.s.createdAt) || 0;
      return tb - ta || a.i - b.i;
    })
    .map((x) => x.s);
}

function upsertQueue(sub) {
  if (!sub || !sub.id) return;
  const i = state.queue.findIndex((s) => s.id === sub.id);
  if (i >= 0) state.queue[i] = sub;
  else state.queue = sortQueue([sub, ...state.queue]);
}

function showQueueError(msg) {
  const el = $("#queue-error");
  el.hidden = !msg;
  el.textContent = msg || "";
}

function statusBadge(s) {
  return isApproved(s) ? h("span", { class: "badge badge-ok" }, "Approuvé") : h("span", { class: "badge" }, "À valider");
}

function renderQueue(force = false) {
  const list = $("#queue-list");
  const sig = JSON.stringify([
    state.loaded,
    state.selectedId,
    state.queue.map((s) => [s.id, s.status, s.draft?.totalHt, s.replay, clientName(s)]),
  ]);
  if (!force && sig === state.queueSig) return;
  state.queueSig = sig;

  if (!state.loaded) return;
  if (state.queue.length === 0) {
    const techUrl = `${location.origin}/tech.html`;
    list.replaceChildren(
      h(
        "div",
        { class: "empty" },
        h("h3", null, "Aucune intervention à valider"),
        h(
          "p",
          null,
          "Dès qu'un technicien dicte ou écrit son compte rendu, la facture calculée apparaît ici, prête à approuver.",
        ),
        h("p", null, "Pour essayer : ouvrez l'écran technicien sur un téléphone."),
        h("a", { class: "btn btn-primary", href: "/tech.html" }, "Ouvrir l'écran technicien"),
        h("p", { class: "muted small mono" }, techUrl),
        h("p", { class: "muted small" }, "Ou rejouez un cas réel avec le bouton ci-dessus."),
      ),
    );
    return;
  }

  const hadFocus = list.contains(document.activeElement) ? document.activeElement.dataset.sid : null;
  const items = state.queue.map((s) => {
    const job = s.context?.job || {};
    const meta = [s.jobId || job.id, job.technicien ? `Tech. ${job.technicien}` : null, frTime(s.createdAt)].filter(Boolean);
    return h(
      "button",
      {
        type: "button",
        class: `queue-item${s.id === state.selectedId ? " selected" : ""}`,
        dataset: { sid: s.id },
        "aria-current": s.id === state.selectedId ? "true" : null,
        onclick: () => select(s.id),
      },
      h(
        "span",
        { class: "qi-top" },
        h("span", { class: "qi-client" }, clientName(s)),
        h("span", { class: "qi-total" }, euro(s.draft?.totalHt)),
      ),
      h("span", { class: "qi-meta" }, meta.join(" · ")),
      h(
        "span",
        { class: "qi-badges" },
        statusBadge(s),
        s.replay ? h("span", { class: "badge badge-ghost" }, "Rejeu") : null,
        s.draft?.audit && num(s.draft.audit.overBilledHt) > 0 ? h("span", { class: "badge badge-blocked" }, "Sur-facturation bloquée") : null,
      ),
    );
  });
  list.replaceChildren(...items);
  if (hadFocus) {
    const again = list.querySelector(`[data-sid="${CSS.escape(hadFocus)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
}

/* ---------- polling ---------- */

let pollTimer = null;
let pollInFlight = false;

async function poll() {
  if (pollInFlight) return;
  pollInFlight = true;
  const startedAt = performance.now();
  try {
    const data = await api("/api/queue");
    if (startedAt < state.lastWriteAt) return; // answer older than our last write, wait for the next one
    state.queue = sortQueue(Array.isArray(data.submissions) ? data.submissions : []);
    state.counter = data.counter || state.counter;
    const first = !state.loaded;
    state.loaded = true;
    showQueueError(null);
    renderCounter();

    if (state.selectedId && !state.queue.some((s) => s.id === state.selectedId) && !busy()) {
      clearSelection();
    }
    if (!state.selectedId && state.queue.length) {
      const wanted = first ? parseHash().sid : null;
      const pick =
        state.queue.find((s) => s.id === wanted) || state.queue.find((s) => !isApproved(s)) || state.queue[0];
      select(pick.id, { keepHashTab: true });
    } else if (state.selectedId && !busy()) {
      const fresh = state.queue.find((s) => s.id === state.selectedId);
      if (fresh && sigOf(fresh) !== state.currentSig) {
        state.current = fresh;
        state.currentSig = sigOf(fresh);
        const wasApproved = !$("#d-editor .editor-body");
        if (!editorHasFocus() || isApproved(fresh) !== wasApproved) {
          initEdit(fresh);
          renderEditor();
        }
        renderStatic();
      }
    }
    renderQueue();
  } catch {
    showQueueError("Mise à jour de la file impossible pour le moment. Nouvelle tentative automatique dans quelques secondes.");
    if (!state.loaded) $("#queue-list").replaceChildren(h("p", { class: "muted pad" }, "File indisponible pour le moment."));
  } finally {
    pollInFlight = false;
  }
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!document.hidden) poll();
  }, POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) poll();
  });
  poll();
}

/* ---------- selection ---------- */

function clearSelection() {
  state.selectedId = null;
  state.current = null;
  state.currentSig = "";
  state.edit = null;
  $("#detail").replaceChildren(h("div", { class: "detail-empty muted" }, "Sélectionnez une intervention dans la file."));
  syncHash();
}

function select(sid, { keepHashTab = false } = {}) {
  if (sid === state.selectedId) return;
  const sub = state.queue.find((s) => s.id === sid);
  if (!sub) return;
  // Send any pending edit of the previous submission before leaving it.
  if (state.saveTimer != null || anyDirty()) save();
  state.selectedId = sid;
  state.current = sub;
  state.currentSig = sigOf(sub);
  state.approveError = null;
  state.search = { q: "", seq: state.search.seq + 1, timer: null, results: null, error: null, loading: false };
  initEdit(sub);
  buildDetail();
  renderQueue();
  if (!keepHashTab || state.tab === "valider") syncHash();
}

/* ---------- detail: skeleton ---------- */

function buildDetail() {
  const detail = $("#detail");
  detail.replaceChildren(
    h(
      "div",
      { class: "detail-scroll" },
      h("div", { id: "d-head" }),
      h("div", { id: "d-context" }),
      h("div", { id: "d-audit" }),
      h(
        "div",
        { class: "detail-grid" },
        h("div", { class: "detail-main" }, h("div", { id: "d-table" }), h("div", { id: "d-editor" })),
        h("div", { class: "detail-side" }, h("div", { id: "d-warranty" }), h("div", { id: "d-flags" }), h("div", { id: "d-sms" })),
      ),
    ),
    h("footer", { class: "approve-bar", id: "d-bar" }),
  );
  renderEditor();
  renderStatic();
  $(".detail-scroll", detail).scrollTop = 0;
}

/* ---------- detail: display sections (safe to re-render at any time) ---------- */

function renderStatic() {
  const s = state.current;
  if (!s || !$("#d-head")) return;
  renderHead(s);
  renderContext(s);
  renderAudit(s);
  renderTable(s);
  renderWarranty(s);
  renderFlags(s);
  renderSms(s);
  renderBar(s);
  renderDurationHint();
}

function renderHead(s) {
  const job = s.context?.job || {};
  const meta = [
    s.jobId || job.id,
    JOB_TYPES[job.type] || job.type,
    job.isReturn && job.type !== "revisite" ? "Retour" : null,
    job.date ? frDate(job.date) : null,
    job.technicien ? `Technicien ${job.technicien}` : null,
    job.agence,
  ].filter(Boolean);
  $("#d-head").replaceChildren(
    h(
      "div",
      { class: "detail-head" },
      h("div", null, h("h2", null, clientName(s)), h("p", { class: "muted" }, meta.join(" · "))),
      h(
        "div",
        { class: "head-badges" },
        s.replay ? h("span", { class: "badge badge-ghost" }, "Rejeu d'un cas réel") : null,
        statusBadge(s),
      ),
    ),
  );
}

function ctxCard(title, ...kids) {
  return h("div", { class: "ctx-card" }, h("div", { class: "ctx-title" }, title), ...kids);
}

function renderContext(s) {
  const ctx = s.context || {};
  const { client, machine, coverage, job } = ctx;
  const clientLines = [
    h("div", { class: "ctx-main" }, clientName(s)),
    h("div", { class: "muted small" }, [client?.ref || job?.clientRef, [client?.codePostal, client?.ville].filter(Boolean).join(" "), client?.segment].filter(Boolean).join(" · ")),
  ];
  const machineLines = machine
    ? [
        h("div", { class: "ctx-main" }, machineLabel(machine) || machine.id),
        h(
          "div",
          { class: "muted small" },
          [
            machine.id,
            machine.numeroSerie ? `n° de série ${machine.numeroSerie}` : null,
            machine.dateMiseEnService ? `mise en service le ${frDate(machine.dateMiseEnService)}` : null,
            machine.fluide ? `fluide ${machine.fluide}${machine.chargeKg != null ? `, ${nfQty.format(machine.chargeKg)} kg` : ""}` : null,
            machine.localisation,
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      ]
    : [h("div", { class: "muted" }, "Aucun équipement rattaché à cette intervention")];
  const coverLines = [
    h("div", { class: "ctx-main" }, coverage?.active ? `Sous contrat${coverage.formule ? ` ${coverage.formule}` : ""}` : "Hors contrat"),
    h("div", { class: "small" }, coverage?.reason || "Couverture inconnue"),
  ];
  const uncertain = (s.extraction?.uncertain || []).map((f) => UNCERTAIN[f] || f);
  const noteTitle = s.replay ? "Compte rendu d'origine" : `Note du technicien · ${SOURCES[s.source] || "Note"}`;
  $("#d-context").replaceChildren(
    h(
      "div",
      { class: "ctx-strip" },
      ctxCard("Client", ...clientLines),
      ctxCard("Machine", ...machineLines),
      ctxCard("Contrat", ...coverLines),
    ),
    h(
      "div",
      { class: "ctx-note" },
      h("div", { class: "ctx-title" }, noteTitle),
      h("blockquote", { class: "note-text" }, s.text ? `« ${s.text} »` : "Aucun texte transmis."),
      uncertain.length ? h("div", { class: "small muted" }, `À vérifier, la note ne le précise pas clairement : ${uncertain.join(", ")}.`) : null,
    ),
  );
}

function renderAudit(s) {
  const a = s.draft?.audit;
  const box = $("#d-audit");
  if (!a) {
    box.replaceChildren();
    return;
  }
  const inv = (s.context?.invoices || [])[0];
  const over = num(a.overBilledHt);
  box.replaceChildren(
    h(
      "div",
      { class: `audit${over > 0 ? " audit-over" : ""}` },
      h(
        "div",
        { class: "audit-title" },
        "Contrôle de la facture d'origine",
        inv?.numero ? h("span", { class: "muted" }, ` · ${inv.numero}${inv.date ? ` du ${frDate(inv.date)}` : ""}`) : null,
      ),
      h(
        "div",
        { class: "audit-figures" },
        h("div", { class: "audit-fig" }, h("span", { class: "audit-label" }, "Facturé à l'époque"), h("span", { class: "audit-value" }, euro(a.invoicedHt))),
        h("div", { class: "audit-fig" }, h("span", { class: "audit-label" }, "Dû selon les règles"), h("span", { class: "audit-value" }, euro(a.dueHt))),
        h(
          "div",
          { class: `audit-fig${over > 0 ? " audit-blocked" : ""}` },
          h("span", { class: "audit-label" }, "Sur-facturation bloquée"),
          h("span", { class: "audit-value" }, euro(over)),
        ),
      ),
      h(
        "p",
        { class: "small" },
        over > 0
          ? "Avec ce contrôle, la ligne en trop aurait été bloquée avant l'envoi : cela protège le client et Brévane."
          : "La facture d'origine correspond aux règles : rien à bloquer.",
      ),
      (a.complaints || []).length
        ? h(
            "div",
            { class: "audit-mails" },
            h("p", { class: "audit-label" }, "Ce que le client a écrit à l'époque (boîte compta)"),
            a.complaints.map((m) =>
              h(
                "div",
                { class: `audit-mail${m.fromCustomer ? "" : " audit-mail-reply"}` },
                h("p", { class: "small muted" }, `${m.id} · ${frDate(m.date)} · ${m.fromCustomer ? "Client" : "Brévane"} · ${String(m.subject || "").replace(/\s*\u2014\s*/g, " : ")}`),
                h("p", { class: "audit-mail-body" }, `« ${m.body} »`),
              ),
            ),
          )
        : null,
    ),
  );
}

function qtyLabel(l) {
  const q = nfQty.format(num(l.qty));
  if (l.unit === "h") return `${q} h`;
  if (l.unit === "forfait") return `${q} forfait`;
  return q;
}

let lastTotalShown = null;

function renderTable(s) {
  const d = s.draft || {};
  const lines = d.lines || [];
  const auditKeys = blockedKeys(s);
  const rows = lines.map((l) => {
    const blocked = l.blocked === true || auditKeys.has(`${l.kind}|${l.ref || ""}`);
    const notBilled = !l.billed || num(l.totalHt) === 0;
    return h(
      "tr",
      { class: `${blocked ? "line-blocked" : ""}${notBilled && !blocked ? " line-free" : ""}` },
      h(
        "td",
        { class: "col-label" },
        h(
          "div",
          { class: "line-label" },
          l.label || l.ref || "Ligne",
          l.kind === "part" && l.ref && !(l.label || "").includes(l.ref) ? h("span", { class: "muted mono small" }, ` ${l.ref}`) : null,
          blocked ? h("span", { class: "badge badge-blocked" }, "Bloqué") : null,
        ),
        h("div", { class: "line-rule" }, l.rule || ""),
        blocked ? h("div", { class: "line-reason" }, "Ligne bloquée : cela protège le client et Brévane.") : null,
      ),
      h("td", { class: "col-num" }, qtyLabel(l)),
      h("td", { class: "col-num" }, euro(l.unitHt)),
      h(
        "td",
        { class: "col-num col-amount" },
        h("div", null, euro(notBilled ? 0 : l.totalHt)),
        notBilled && num(l.fullHt) > 0 ? h("div", { class: "line-full" }, `au lieu de ${euro(l.fullHt)}`) : null,
      ),
    );
  });
  const unresolved = (d.unresolvedParts || []).map(
    (u) => `${u.description || u.ref || "pièce sans nom"}${u.qty && u.qty !== 1 ? ` (${nfQty.format(u.qty)})` : ""}`,
  );
  const changed = lastTotalShown != null && lastTotalShown.sid === s.id && lastTotalShown.total !== d.totalHt;
  lastTotalShown = { sid: s.id, total: d.totalHt };
  $("#d-table").replaceChildren(
    h(
      "section",
      { class: "card" },
      h("h3", null, "Projet de facture"),
      h(
        "table",
        { class: "lines" },
        h(
          "thead",
          null,
          h("tr", null, h("th", null, "Désignation et règle appliquée"), h("th", { class: "col-num" }, "Qté"), h("th", { class: "col-num" }, "PU HT"), h("th", { class: "col-num" }, "Montant HT")),
        ),
        h("tbody", null, rows.length ? rows : h("tr", null, h("td", { colspan: "4", class: "muted" }, "Aucune ligne calculée."))),
        h(
          "tfoot",
          null,
          h("tr", { class: `total-ht${changed ? " flash" : ""}` }, h("td", { colspan: "3" }, "Total HT"), h("td", { class: "col-num" }, euro(d.totalHt))),
          h("tr", null, h("td", { colspan: "3" }, "TVA 20 %"), h("td", { class: "col-num" }, euro(d.tva))),
          h("tr", { class: "total-ttc" }, h("td", { colspan: "3" }, "Total TTC"), h("td", { class: "col-num" }, euro(d.totalTtc))),
        ),
      ),
      unresolved.length
        ? h(
            "p",
            { class: "small strong unresolved-note" },
            isApproved(s)
              ? `Non facturé, pièce non confirmée : ${unresolved.join(", ")}.`
              : `À confirmer ci-dessous, non compté dans le total : ${unresolved.join(", ")}.`,
          )
        : null,
    ),
  );
}

function renderWarranty(s) {
  const list = s.draft?.warranty || [];
  $("#d-warranty").replaceChildren(
    ...list.map((w) =>
      h(
        "section",
        { class: "card warranty" },
        h("div", { class: "card-head" }, h("h3", null, "Garantie fabricant"), h("span", { class: "badge badge-solid" }, "Demande de garantie prête")),
        h("div", { class: "ctx-main" }, w.libelle || w.partRef),
        h("div", { class: "muted small" }, [w.partRef, w.marque].filter(Boolean).join(" · ")),
        h(
          "dl",
          { class: "kv" },
          h("dt", null, "Montant à réclamer"),
          h("dd", { class: "strong" }, euro(w.claimHt)),
          h("dt", null, "À déposer avant le"),
          h("dd", { class: "strong" }, frDate(w.claimDeadline)),
          w.fittedOn ? [h("dt", null, "Pièce posée le"), h("dd", null, frDate(w.fittedOn))] : null,
          w.warrantyEnds ? [h("dt", null, "Garantie jusqu'au"), h("dd", null, frDate(w.warrantyEnds))] : null,
        ),
        w.text ? h("blockquote", { class: "quote" }, w.text) : null,
      ),
    ),
  );
}

function renderFlags(s) {
  const flags = s.draft?.flags || [];
  const offers = s.offers || [];
  $("#d-flags").replaceChildren(
    ...flags.map((f) => {
      const offer = offers.find((o) => o.code === f.code);
      const blocked = f.code === "over_billing";
      return h(
        "section",
        { class: `card flag${blocked ? " flag-blocked" : ""}` },
        h(
          "div",
          { class: "card-head" },
          h("h3", null, f.label || f.code),
          f.amountHt != null ? h("span", { class: "flag-amount" }, `${euro(f.amountHt)} HT`) : null,
        ),
        f.detail ? h("p", { class: "small" }, f.detail) : null,
        offer
          ? h(
              "div",
              { class: "offer" },
              h("div", { class: "ctx-title" }, offer.title || "Proposition rédigée"),
              h("blockquote", { class: "quote" }, offer.text || ""),
            )
          : null,
      );
    }),
  );
}

function renderSms(s) {
  $("#d-sms").replaceChildren(
    s.sms
      ? h(
          "section",
          { class: "card sms-card" },
          h("div", { class: "card-head" }, h("h3", null, "SMS au client"), h("span", { class: "badge badge-ghost" }, "Aperçu, non envoyé")),
          h("div", { class: "phone" }, h("div", { class: "phone-from" }, "Brévane Froid & Cuisine"), h("div", { class: "bubble" }, s.sms)),
        )
      : "",
  );
}

function renderBar(s) {
  const bar = $("#d-bar");
  if (!bar) return;
  const pendingConfirm = !isApproved(s) && partsToConfirm(s).length > 0;
  bar.replaceChildren(
    h(
      "div",
      { class: "bar-total" },
      h("span", { class: "bar-label" }, "Total HT"),
      h("span", { class: `bar-value${isApproved(s) ? " recovered" : ""}` }, euro(s.draft?.totalHt)),
    ),
    h(
      "div",
      { class: "bar-msg small", role: "status" },
      state.approveError
        ? h("span", { class: "strong" }, state.approveError)
        : isApproved(s)
          ? s.replay
            ? "Contrôle classé. Un rejeu vérifie une facture passée : rien n'est ajouté à l'export ni au compteur."
            : `Approuvé${s.approvedAt ? ` le ${frDate(s.approvedAt)} à ${frTime(s.approvedAt)}` : ""}. Facture ajoutée à l'export Sage/EBP, lecture seule.`
          : s.replay
            ? "Rejeu d'un cas réel : classer ce contrôle n'ajoute rien à l'export ni au compteur."
          : pendingConfirm
            ? "Une pièce reste à confirmer : elle ne sera pas facturée si vous approuvez maintenant."
            : "Un clic : la facture part dans l'export comptable.",
    ),
    isApproved(s)
      ? h("span", { class: "badge badge-ok badge-big" }, "Approuvé")
      : h(
          "button",
          { type: "button", class: "btn btn-primary btn-big", id: "approve-btn", disabled: state.approving, onclick: approve },
          state.approving ? "Validation…" : s.replay ? "Classer le contrôle" : "Approuver",
        ),
  );
}

/* ---------- detail: editor ---------- */

const editorHasFocus = () => {
  const ed = $("#d-editor");
  return Boolean(ed && ed.contains(document.activeElement) && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName));
};

function partsToConfirm(s) {
  // Every part still to confirm, unless the office left it out or picked its reference in this edit.
  const picking = new Set((state.edit?.parts || []).map((p) => p.settles).filter(Boolean));
  return (s?.extraction?.parts || []).filter((p) => {
    if (dismissed.has(partKey(s.id, p))) return false;
    if (!p.ref) return !picking.has(p.id);
    return p.toConfirm === true;
  });
}

function renderDurationHint() {
  const el = $("#dur-hint");
  if (!el) return;
  const labour = (state.current?.draft?.lines || []).find((l) => l.kind === "labour");
  if (state.durationInvalid) el.textContent = "Indiquez une durée en minutes, par exemple 70.";
  else if (labour) el.textContent = `Compté ${qtyLabel(labour)} : toute demi-heure commencée est due, une heure minimum.`;
  else el.textContent = "Toute demi-heure commencée est due, une heure minimum.";
}

function renderSaveStatus() {
  const el = $("#save-status");
  if (!el) return;
  if (state.saveError) {
    el.className = "save-status save-error";
    el.replaceChildren(
      h("span", null, `Modification non enregistrée : ${state.saveError} Vos saisies sont conservées.`),
      h("button", { type: "button", class: "btn btn-small", onclick: () => save() }, "Réessayer"),
    );
  } else if (state.inflight > 0 || state.saveTimer != null) {
    el.className = "save-status";
    el.textContent = "Recalcul en cours…";
  } else if (el.dataset.saved === "1") {
    el.className = "save-status";
    el.textContent = "Facture recalculée selon les règles.";
  } else {
    el.className = "save-status";
    el.textContent = "Chaque modification recalcule la facture.";
  }
}

function renderEditor() {
  const box = $("#d-editor");
  const s = state.current;
  if (!box || !s) return;
  if (isApproved(s)) {
    box.replaceChildren();
    return;
  }
  const edit = state.edit;

  // Keep the caret where it was if an input of the editor is being used.
  const active = box.contains(document.activeElement) ? document.activeElement : null;
  const activeKey = active?.dataset?.key || null;

  const partRows = edit.parts.map((p, i) => {
    const rowKey = p.id || `new-${p.ref}-${i}`;
    // Refrigerant in kilos with a French decimal comma ("0,3"): a text field, because a number
    // field drops the comma in browsers set to English and would bill 3 kg.
    const kg = isKgPart(p);
    return h(
      "div",
      { class: "part-row" },
      h("div", { class: "part-name" }, h("div", null, p.label), h("div", { class: "muted small mono" }, p.ref)),
      h("div", { class: "part-price muted small" }, p.unitHt != null ? `${euro(p.unitHt)} ${kg ? "le kg" : "l'unité"}` : ""),
      h("label", { class: "sr-only", for: `qty-${rowKey}` }, `Quantité pour ${p.label}${kg ? " (kg)" : ""}`),
      h("input", {
        class: "input input-qty",
        id: `qty-${rowKey}`,
        type: kg ? "text" : "number",
        min: kg ? null : "1",
        step: kg ? null : "1",
        inputMode: kg ? "decimal" : "numeric",
        autocomplete: "off",
        value: kg ? nfQty.format(p.qty) : String(p.qty),
        dataset: { key: `qty:${rowKey}` },
        oninput: (e) => {
          const n = Number(String(e.target.value).trim().replace(",", "."));
          const q = kg ? Math.round(n * 100) / 100 : n;
          if (kg ? !(q > 0 && q <= 999) : !Number.isInteger(n) || n < 1 || n > 999) return;
          p.qty = q;
          markDirty("parts");
        },
        onblur: (e) => {
          e.target.value = kg ? nfQty.format(p.qty) : String(p.qty);
        },
      }),
      h(
        "button",
        {
          type: "button",
          class: "btn btn-small",
          "aria-label": `Retirer ${p.label}`,
          onclick: (e) => {
            if (e.detail > 1) return; // second click of a double click: the next row is now under the pointer
            edit.parts = edit.parts.filter((x) => x !== p);
            markDirty("parts", true);
            renderEditor();
          },
        },
        "Retirer",
      ),
    );
  });

  const confirmBlocks = partsToConfirm(s).map((p) => {
    const cands = p.candidates || [];
    const key = partKey(s.id, p);
    return h(
      "div",
      { class: "confirm-block" },
      h(
        "div",
        { class: "confirm-head" },
        h("span", { class: "badge badge-solid" }, "À confirmer"),
        h("span", null, `« ${p.description} »${p.qty && p.qty !== 1 ? `, quantité ${nfQty.format(p.qty)}` : ""}`),
      ),
      h(
        "p",
        { class: "small muted" },
        cands.length
          ? "Plusieurs pièces du catalogue correspondent. Choisissez la bonne en un clic :"
          : "Aucune pièce du catalogue ne correspond. Cherchez-la ci-dessous ou ignorez-la.",
      ),
      h(
        "div",
        { class: "cand-list" },
        cands.map((c) =>
          h(
            "button",
            {
              type: "button",
              class: `cand${c.ref === p.ref ? " cand-current" : ""}`,
              onclick: (e) => {
                if (e.detail > 1) return;
                if (p.ref) {
                  // A matched part flagged to check: switch its reference.
                  const row = edit.parts.find((x) => (p.id && x.id === p.id) || x.ref === p.ref);
                  if (row) Object.assign(row, { ref: c.ref, label: c.libelle || c.ref, unitHt: c.prixVenteHt });
                } else {
                  // This pick settles exactly this part, with the quantity the technician gave,
                  // as its own line even if the same reference is already on the invoice.
                  edit.parts.push({ ref: c.ref, qty: p.qty || 1, label: c.libelle || c.ref, unitHt: c.prixVenteHt, settles: p.id || null });
                }
                markDirty("parts", true);
                renderEditor();
                renderBar(state.current);
              },
            },
            h("span", { class: "cand-name" }, c.libelle || c.ref),
            h("span", { class: "muted small mono" }, c.ref),
            h("span", { class: "cand-price" }, euro(c.prixVenteHt)),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            class: "btn btn-small",
            onclick: (e) => {
              if (e.detail > 1) return;
              dismissed.add(key);
              markDirty("parts", true);
              renderEditor();
              renderBar(state.current);
            },
          },
          "Ignorer",
        ),
        !cands.length
          ? h(
              "button",
              {
                type: "button",
                class: "btn btn-small",
                onclick: () => {
                  const input = $("#part-search");
                  input.value = p.description;
                  input.focus();
                  onSearchInput(p.description);
                },
              },
              "Chercher dans le catalogue",
            )
          : null,
      ),
    );
  });

  box.replaceChildren(
    h(
      "section",
      { class: "card editor" },
      h("h3", null, "Corriger avant validation"),
      h(
        "div",
        { class: "editor-body" },
        h(
          "div",
          { class: "field" },
          h("label", { for: "dur-input" }, "Durée sur site"),
          h(
            "div",
            { class: "field-inline" },
            h("input", {
              class: "input input-dur",
              id: "dur-input",
              type: "number",
              min: "0",
              max: "1440",
              step: "5",
              inputMode: "numeric",
              value: edit.durationMin == null ? "" : String(edit.durationMin),
              dataset: { key: "duration" },
              oninput: (e) => {
                const raw = e.target.value.trim();
                const n = Number(raw);
                const ok = raw !== "" && Number.isFinite(n) && n >= 0 && n <= 1440;
                state.durationInvalid = !ok;
                renderDurationHint();
                if (!ok) return;
                edit.durationMin = Math.round(n);
                markDirty("durationMin");
              },
            }),
            h("span", null, "min"),
            h("span", { class: "muted small", id: "dur-hint" }),
          ),
        ),
        h(
          "label",
          { class: "check" },
          h("input", {
            type: "checkbox",
            checked: edit.leakCheck,
            dataset: { key: "leak" },
            onchange: (e) => {
              edit.leakCheck = e.target.checked;
              markDirty("leakCheck", true);
            },
          }),
          h("span", null, "Contrôle d'étanchéité réalisé pendant la visite"),
        ),
        h(
          "div",
          { class: "field" },
          h("div", { class: "field-label" }, "Pièces posées"),
          partRows.length ? h("div", { class: "part-list" }, partRows) : h("p", { class: "muted small" }, "Aucune pièce sur cette intervention."),
          confirmBlocks,
        ),
        h(
          "div",
          { class: "field add-part" },
          h("label", { for: "part-search" }, "Ajouter une pièce"),
          h("input", {
            class: "input",
            id: "part-search",
            type: "search",
            placeholder: "Chercher dans le catalogue : pompe, compresseur, référence…",
            autocomplete: "off",
            spellcheck: false,
            value: state.search.q,
            dataset: { key: "search" },
            oninput: (e) => onSearchInput(e.target.value),
          }),
          h("div", { id: "cat-results", class: "cat-results" }),
        ),
        h("div", { id: "save-status", class: "save-status", role: "status" }),
      ),
    ),
  );

  renderSearchResults();
  renderSaveStatus();
  renderDurationHint();
  if (activeKey) {
    const again = box.querySelector(`[data-key="${CSS.escape(activeKey)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
}

function addPart(part, qty = 1, { replaceQty = false } = {}) {
  const edit = state.edit;
  const existing = edit.parts.find((p) => p.ref === part.ref && !p.settles);
  if (existing) existing.qty = replaceQty ? qty : existing.qty + qty;
  else edit.parts.push({ ref: part.ref, qty, label: part.libelle || part.ref, unitHt: part.prixVenteHt });
  markDirty("parts", true);
}

/* ---------- catalogue search ---------- */

function onSearchInput(value) {
  const sr = state.search;
  sr.q = value;
  clearTimeout(sr.timer);
  const q = value.trim();
  if (q.length < 2) {
    sr.seq++;
    sr.results = null;
    sr.error = null;
    sr.loading = false;
    renderSearchResults();
    return;
  }
  sr.loading = true;
  renderSearchResults();
  sr.timer = setTimeout(async () => {
    const seq = ++sr.seq;
    try {
      const data = await api(`/api/catalogue?q=${encodeURIComponent(q)}`);
      if (seq !== sr.seq) return;
      sr.results = Array.isArray(data.parts) ? data.parts : [];
      sr.error = null;
    } catch (err) {
      if (seq !== sr.seq) return;
      sr.results = null;
      sr.error = `Recherche impossible : ${err.message}`;
    }
    sr.loading = false;
    renderSearchResults();
  }, SEARCH_DEBOUNCE_MS);
}

function renderSearchResults() {
  const box = $("#cat-results");
  if (!box) return;
  const sr = state.search;
  if (sr.error) {
    box.replaceChildren(h("p", { class: "small strong" }, sr.error));
    return;
  }
  if (sr.results == null) {
    box.replaceChildren(sr.loading ? h("p", { class: "small muted" }, "Recherche…") : "");
    return;
  }
  if (sr.results.length === 0) {
    box.replaceChildren(h("p", { class: "small muted" }, "Aucune pièce trouvée dans le catalogue."));
    return;
  }
  const brand = state.current?.context?.machine?.marque;
  const sorted = [...sr.results].sort((a, b) => Number(b.marque === brand) - Number(a.marque === brand));
  box.replaceChildren(
    ...sorted.map((part) =>
      h(
        "button",
        {
          type: "button",
          class: "cand",
          onclick: () => {
            addPart(part, 1);
            state.search = { q: "", seq: sr.seq + 1, timer: null, results: null, error: null, loading: false };
            renderEditor();
          },
        },
        h("span", { class: "cand-name" }, part.libelle || part.ref),
        h("span", { class: "muted small mono" }, [part.ref, part.marque].filter(Boolean).join(" · ")),
        h("span", { class: "cand-price" }, euro(part.prixVenteHt)),
      ),
    ),
  );
}

/* ---------- saving edits ---------- */

function markDirty(field, immediate = false) {
  state.dirty[field] = true;
  state.editVersion++;
  state.saveError = null;
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(save, immediate ? 0 : SAVE_DEBOUNCE_MS);
  renderSaveStatus();
}

function sameParts(a, b) {
  if (a.length !== b.length) return false;
  const key = (list) => list.map((p) => `${p.id || ""}:${p.ref}x${p.qty}:${p.settles || ""}`).sort().join("|");
  return key(a) === key(b);
}

// PATCH requests leave one at a time, in order, so a later save never overtakes an earlier one.
let patchQueue = Promise.resolve();
function enqueuePatch(send) {
  const run = patchQueue.then(send, send);
  patchQueue = run.catch(() => {});
  return run;
}

async function save() {
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  const sid = state.selectedId;
  const edit = state.edit;
  if (!sid || !edit || isApproved(state.current)) return true;

  const body = {};
  const sent = [];
  if (state.dirty.durationMin && edit.durationMin != null) {
    body.durationMin = edit.durationMin;
    sent.push("durationMin");
  }
  if (state.dirty.parts) {
    body.parts = edit.parts.map(({ id, ref, qty, settles }) => ({ id: id || undefined, ref, qty, settles: settles || undefined }));
    // Parts to confirm the office chose to leave out; the others stay on the record.
    body.dismiss = dismissedFor(sid);
    sent.push("parts");
  }
  if (state.dirty.leakCheck) {
    body.leakCheck = edit.leakCheck;
    sent.push("leakCheck");
  }
  if (sent.length === 0) {
    renderSaveStatus();
    return true;
  }

  const seq = ++state.saveSeq;
  const version = state.editVersion;
  state.inflight++;
  state.saveError = null;
  renderSaveStatus();
  try {
    const data = await enqueuePatch(() => api(subUrl(sid), { method: "PATCH", body }));
    state.lastWriteAt = performance.now();
    const sub = data.submission;
    if (!sub) throw new Error("Réponse du serveur incomplète. Réessayez.");
    if (body.durationMin != null) savedDuration.set(sid, body.durationMin);
    if (seq < state.appliedSeq) return true; // a more recent answer is already on screen
    state.appliedSeq = seq;
    upsertQueue(sub);
    if (state.selectedId !== sid) {
      renderQueue();
      return true;
    }
    state.current = sub;
    state.currentSig = sigOf(sub);
    if (version === state.editVersion) {
      for (const f of sent) state.dirty[f] = false;
      const serverParts = partsFromSubmission(sub);
      const st = $("#save-status");
      if (st) st.dataset.saved = "1";
      if (!sameParts(serverParts, edit.parts) || isApproved(sub)) {
        edit.parts = serverParts;
        renderEditor();
      } else {
        // Same parts: only refresh names and prices in memory, inputs are left untouched.
        for (const p of edit.parts) {
          const sp = serverParts.find((x) => x.ref === p.ref);
          if (sp) Object.assign(p, { label: sp.label, unitHt: sp.unitHt });
        }
      }
    }
    renderStatic();
    renderQueue();
    return true;
  } catch (err) {
    if (state.selectedId === sid && seq >= state.appliedSeq) state.saveError = err.message;
    else if (state.selectedId !== sid) showQueueError(`La dernière modification de ${sid} n'a pas été enregistrée : ${err.message}`);
    return false;
  } finally {
    state.inflight--;
    renderSaveStatus();
  }
}

/* ---------- approve ---------- */

async function approve() {
  const sid = state.selectedId;
  if (!sid || state.approving || isApproved(state.current)) return;
  state.approving = true;
  state.approveError = null;
  renderBar(state.current);
  try {
    if (state.saveTimer != null || anyDirty()) {
      const ok = await save();
      if (!ok || anyDirty()) throw new Error("Enregistrez d'abord vos modifications : la dernière n'est pas passée.");
    }
    const data = await api(subUrl(sid, "/approve"), { method: "POST" });
    state.lastWriteAt = performance.now();
    if (data.submission) {
      upsertQueue(data.submission);
      if (state.selectedId === sid) {
        state.current = data.submission;
        state.currentSig = sigOf(data.submission);
      }
    }
    if (data.counter) state.counter = data.counter;
    state.approving = false;
    renderCounter();
    renderQueue();
    if (state.selectedId === sid) {
      renderEditor();
      renderStatic();
    }
  } catch (err) {
    state.approving = false;
    state.approveError = `Validation impossible : ${err.message}`;
    if (state.selectedId === sid) renderBar(state.current);
  }
}

/* ---------- replay ---------- */

async function replay(id, button) {
  const jobId = String(id || "").trim();
  if (!jobId) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Rejeu en cours…";
  showQueueError(null);
  try {
    const data = await api(`/api/replay/${encodeURIComponent(jobId)}`, { method: "POST" });
    state.lastWriteAt = performance.now();
    if (!data.submission) throw new Error("Réponse du serveur incomplète.");
    state.loaded = true;
    upsertQueue(data.submission);
    select(data.submission.id);
    renderQueue(true);
    const input = $("#replay-id");
    if (input && input.value.trim() === jobId) input.value = "";
    poll();
  } catch (err) {
    showQueueError(`Rejeu de ${jobId} impossible : ${err.message}`);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

/* ---------- recorded voice notes (demo shortcuts, real pipeline) ---------- */

let demoPlayer = null;

async function runDemoNote(note, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Écoute et analyse en cours…";
  showQueueError(null);
  try {
    if (demoPlayer) demoPlayer.pause();
    demoPlayer = new Audio(note.audioUrl);
    demoPlayer.play().catch(() => {});
    const data = await api(`/api/demo-notes/${encodeURIComponent(note.id)}/run`, { method: "POST" });
    state.lastWriteAt = performance.now();
    if (!data.submission) throw new Error("Réponse du serveur incomplète.");
    state.loaded = true;
    upsertQueue(data.submission);
    select(data.submission.id);
    renderQueue(true);
    poll();
  } catch (err) {
    showQueueError(`Note vocale impossible à traiter : ${err.message}`);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function loadDemoNotes() {
  const box = $("#demo-notes");
  if (!box) return;
  try {
    const { notes, planning } = await api("/api/demo-notes");
    if (!notes?.length) return;
    const done = planning?.returnsAlreadyDone || 0;
    box.replaceChildren(...[
      done ? h("p", { class: "demo-notes-title" }, `${done} visites de retour déjà faites, retirées du planning. ${planning.openJobs} interventions ouvertes.`) : null,
      h("p", { class: "demo-notes-title" }, "Notes vocales enregistrées (vrai traitement)"),
      ...notes.map((note) => h("button", { class: "btn btn-small", type: "button", title: `${note.clientNom} · ${note.jobId}`, onclick: (e) => runDemoNote(note, e.currentTarget) }, note.title)),
    ].filter(Boolean));
    box.hidden = false;
  } catch { /* shortcuts are optional */ }
}

/* ---------- tabs and URL hash ---------- */

function parseHash() {
  const raw = decodeURIComponent(location.hash.replace(/^#/, ""));
  const [tab, ...rest] = raw.split("/");
  return { tab: tab in TAB_MODULES ? tab : "valider", sid: rest.join("/") || null };
}

function syncHash() {
  const want = state.tab === "valider" && state.selectedId ? `#valider/${encodeURIComponent(state.selectedId)}` : `#${state.tab}`;
  if (location.hash !== want) history.replaceState(null, "", want);
}

async function mountTab(tab, panel) {
  if (tabState[tab] === "mounted" || tabState[tab] === "loading") return;
  tabState[tab] = "loading";
  panel.replaceChildren(h("p", { class: "muted pad" }, "Chargement…"));
  let mod;
  try {
    mod = await import(TAB_MODULES[tab]);
    if (typeof mod.mount !== "function") throw new Error("mount manquant");
  } catch (err) {
    console.warn(`Onglet ${tab} indisponible`, err);
    tabState[tab] = "failed";
    panel.replaceChildren(h("div", { class: "soon" }, h("h2", null, "Bientôt disponible"), h("p", { class: "muted" }, "Cette section arrive dans quelques instants.")));
    return;
  }
  const el = h("div", { class: "tab-mount" });
  panel.replaceChildren(el);
  tabState[tab] = "mounted";
  try {
    await mod.mount(el);
  } catch (err) {
    console.error(`Onglet ${tab} : erreur à l'affichage`, err);
    if (!el.childNodes.length) el.replaceChildren(h("div", { class: "soon" }, h("h2", null, "Bientôt disponible")));
  }
}

function showTab(tab) {
  state.tab = tab;
  for (const btn of document.querySelectorAll(".tab")) btn.setAttribute("aria-selected", String(btn.dataset.tab === tab));
  for (const panel of document.querySelectorAll(".panel")) {
    const on = panel.dataset.panel === tab;
    panel.hidden = !on;
    if (on && TAB_MODULES[tab]) mountTab(tab, panel);
  }
}

function applyHash() {
  const { tab, sid } = parseHash();
  showTab(tab);
  if (tab === "valider") {
    if (sid && sid !== state.selectedId && state.queue.some((s) => s.id === sid)) select(sid);
    else if (state.loaded) syncHash();
  }
}

/* ---------- start ---------- */

function init() {
  for (const btn of document.querySelectorAll(".tab")) {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (tab === state.tab) return;
      location.hash = tab === "valider" && state.selectedId ? `#valider/${encodeURIComponent(state.selectedId)}` : `#${tab}`;
    });
  }
  window.addEventListener("hashchange", applyHash);
  $("#replay-demo").addEventListener("click", (e) => replay(DEMO_REPLAY_ID, e.currentTarget));
  loadDemoNotes();
  $("#replay-form").addEventListener("submit", (e) => {
    e.preventDefault();
    replay($("#replay-id").value, e.currentTarget.querySelector("button"));
  });
  window.addEventListener("beforeunload", (e) => {
    if (state.saveError && anyDirty()) e.preventDefault();
  });
  showTab(parseHash().tab);
  startPolling();
}

init();
