// Onglet "Devis" : devis jamais envoyés (envoi en lot simulé) et devis de remplacement à rédiger.
// Module autonome : export mount(el). Aucune dépendance.

function ensureCss() {
  if (document.querySelector('link[href$="/css/tabs.css"]')) return;
  const l = document.createElement("link");
  l.rel = "stylesheet";
  l.href = "/css/tabs.css";
  document.head.appendChild(l);
}
function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
}
// replaceChildren natif écrit "null" pour un enfant nul : on filtre et on aplatit.
function put(node, ...kids) {
  node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
}
const eurFmt = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const euro = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? "" : eurFmt.format(Number(v)));
const frDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso || "";
};
async function api(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, opts.method === "POST"
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(opts.body || {}) }
      : undefined);
  } catch {
    throw new Error("Connexion au serveur impossible.");
  }
  let data = null;
  try { data = await res.json(); } catch { /* corps non JSON */ }
  if (!res.ok) throw new Error((data && data.error) || `Erreur du serveur (${res.status}).`);
  if (data == null) throw new Error("Réponse du serveur illisible.");
  return data;
}
const loadingBox = (text) => h("div", { class: "xt-state" }, h("span", { class: "xt-spinner" }), text);
const errorBox = (msg, retry) =>
  h("div", { class: "xt-state xt-state-err" }, h("span", null, msg),
    h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: retry }, "Réessayer"));
const inlineErr = (msg, retry) =>
  h("div", { class: "xt-inline-err" }, h("span", null, msg),
    h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: retry }, "Réessayer"));
const outboxChanged = () => window.dispatchEvent(new CustomEvent("brevane:outbox"));

const PAGE = 100;
const plural = (n, one, many) => (Number(n) > 1 ? many : one);
const machineLabel = (m) => (m ? [m.type, m.marque, m.modele].filter(Boolean).join(" ") : "");

export function mount(el) {
  ensureCss();
  const state = { data: null, shown: PAGE, batch: null /* null | "busy" | { count, totalHt } | { error } */ };

  const top = h("div");
  const tableZone = h("div");
  const neededZone = h("div");
  const root = h("div", { class: "xt-root" },
    h("div", { class: "xt-head" },
      h("div", null,
        h("h2", { class: "xt-title" }, "Devis"),
        h("p", { class: "xt-note" }, "Devis demandés par les clients et jamais partis, puis devis de remplacement à rédiger après intervention."))),
    top, tableZone, neededZone);
  put(el, root);

  async function load() {
    put(top);
    put(neededZone);
    put(tableZone, loadingBox("Chargement des devis…"));
    try {
      state.data = await api("/api/quotes");
      state.shown = PAGE;
      state.batch = null;
      render();
    } catch (err) {
      put(tableZone, errorBox(`Impossible de charger les devis. ${err.message}`, load));
    }
  }

  function render() {
    renderTop();
    renderTable();
    renderNeeded();
  }

  // Le serveur ne compte dans count/totalHt que les devis encore à envoyer ; ceux du lot passent dans sentCount/sentTotalHt.
  function totals() {
    const u = state.data.unsent || {};
    const items = u.items || [];
    const sentItems = items.filter((q) => q.sent);
    const sum = (arr) => arr.reduce((s, q) => s + (Number(q.montantHt) || 0), 0);
    const sentCount = u.sentCount ?? sentItems.length;
    const sentTotal = u.sentTotalHt ?? sum(sentItems);
    const pending = items.filter((q) => !q.sent);
    return { items, pendingCount: pending.length, sentCount, sentTotal,
      unsentCount: u.count ?? pending.length, unsentTotal: u.totalHt ?? sum(pending) };
  }

  function renderTop() {
    const t = totals();
    const allSent = t.items.length > 0 && t.pendingCount === 0;
    const busy = state.batch === "busy";
    const failed = state.batch && state.batch.error ? state.batch.error : null;
    const figure = allSent ? t.sentTotal : t.unsentTotal;
    const label = allSent
      ? `${t.sentCount} ${plural(t.sentCount, "devis placé", "devis placés")} dans les envois, montant total HT`
      : `${t.unsentCount} ${plural(t.unsentCount, "devis demandé et jamais envoyé", "devis demandés et jamais envoyés")}, montant total HT`;
    put(top,
      h("div", { class: "xt-banner" },
        h("div", null,
          h("p", { class: "xt-figure" }, euro(figure)),
          h("p", { class: "xt-figure-label" }, label)),
        h("div", { class: "xt-banner-side" },
          h("button", { class: "xt-btn", type: "button", disabled: busy || allSent || !t.items.length, onclick: sendBatch },
            busy ? "Mise dans les envois…" : allSent ? "Lot placé dans les envois" : "Envoyer le lot"),
          h("p", { class: "xt-sim" }, "Simulation : rien n'est envoyé. Le lot est consigné dans l'onglet Envois."))),
      t.sentCount > 0 ? h("div", { class: "xt-notice" },
        h("span", { class: "xt-strong" }, `${t.sentCount} devis (${euro(t.sentTotal)} HT) ${plural(t.sentCount, "placé", "placés")} dans les envois. `),
        "Simulation : rien n'est envoyé aux clients.") : null,
      failed ? inlineErr(`Le lot n'a pas pu être consigné. ${failed}`, sendBatch) : null);
  }

  function renderTable() {
    const items = (state.data.unsent && state.data.unsent.items) || [];
    if (!items.length) {
      put(tableZone, h("div", { class: "xt-state" }, "Aucun devis en attente d'envoi."));
      return;
    }
    const rows = items.slice(0, state.shown).map((q) =>
      h("tr", null,
        h("td", { class: "xt-nowrap xt-strong" }, q.devisId),
        h("td", null, q.agence || ""),
        h("td", null, q.clientNom || q.clientRef || ""),
        h("td", { class: "xt-nowrap" }, frDate(q.dateDemande)),
        h("td", { class: "xt-num" }, q.ageDays == null ? "" : `${q.ageDays} j`),
        h("td", null, q.objet || ""),
        h("td", { class: "xt-num" }, euro(q.montantHt)),
        h("td", null, q.sent
          ? h("span", { class: "xt-badge xt-badge-fill" }, "Dans les envois")
          : h("span", { class: "xt-badge xt-badge-soft" }, "À envoyer"))));
    const table = h("div", { class: "xt-tablewrap" }, h("table", { class: "xt-table" },
      h("thead", null, h("tr", null,
        h("th", null, "Devis"), h("th", null, "Agence"), h("th", null, "Client"), h("th", null, "Demandé le"),
        h("th", { class: "xt-num" }, "Ancienneté"), h("th", null, "Objet"),
        h("th", { class: "xt-num" }, "Montant HT"), h("th", null, "État"))),
      h("tbody", null, rows)));
    const more = items.length > state.shown
      ? h("div", { class: "xt-more" },
          h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => { state.shown += PAGE; renderTable(); } }, "Voir plus"),
          h("span", { class: "xt-muted" }, `${state.shown} devis affichés sur ${items.length}`))
      : null;
    put(tableZone, table, more);
  }

  async function sendBatch() {
    if (state.batch === "busy") return;
    state.batch = "busy";
    renderTop();
    try {
      const res = await api("/api/quotes/send-batch", { method: "POST", body: {} });
      const u = state.data.unsent;
      const before = totals();
      for (const q of u.items || []) q.sent = true;
      u.sentCount = before.sentCount + (Number(res.count) || 0);
      u.sentTotalHt = Math.round((before.sentTotal + (Number(res.totalHt) || 0)) * 100) / 100;
      u.count = 0;
      u.totalHt = 0;
      state.batch = null;
      outboxChanged();
    } catch (err) {
      state.batch = { error: err.message };
    }
    renderTop();
    renderTable();
  }

  function renderNeeded() {
    const needed = state.data.needed || [];
    put(neededZone, 
      h("h3", { class: "xt-h3" }, `Devis à rédiger (${needed.length})`),
      needed.length
        ? h("div", { class: "xt-cards" }, needed.map(neededCard))
        : h("div", { class: "xt-state xt-muted" },
            "Aucun devis à rédiger. Quand un technicien signale un remplacement à chiffrer, la demande apparaît ici."));
  }

  function neededCard(n) {
    const zone = h("div");
    const card = h("div", { class: "xt-card" },
      h("div", { class: "xt-card-top" },
        h("div", null,
          h("div", { class: "xt-card-title" }, n.clientNom || "Client"),
          h("div", { class: "xt-muted" }, [machineLabel(n.machine), n.jobId].filter(Boolean).join(" · ")),
          n.remarks ? h("p", { style: "margin:10px 0 0" }, `Remarque du technicien : ${n.remarks}`) : null)),
      zone);
    const paint = () => {
      if (n._busy) {
        put(zone, h("div", { class: "xt-busy" }, h("span", { class: "xt-spinner" }), "Rédaction du devis en cours, quelques secondes…"));
        return;
      }
      const err = n._error ? inlineErr(`Le devis n'a pas pu être rédigé. ${n._error}`, run) : null;
      if (!n.draft) {
        put(zone, err,
          h("div", { style: "margin-top:14px" },
            h("button", { class: "xt-btn", type: "button", onclick: run }, "Rédiger le devis de remplacement")));
        return;
      }
      const ta = h("textarea", { class: "xt-textarea", "aria-label": "Devis de remplacement", oninput: () => { n.draft = ta.value; } }, n.draft);
      put(zone, err, ta,
        h("div", { class: "xt-actions", style: "margin-top:12px" },
          h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: run }, "Rédiger à nouveau"),
          h("span", { class: "xt-sim", style: "margin:0" }, "Texte modifiable. Simulation : rien n'est envoyé au client.")));
    };
    async function run() {
      n._busy = true;
      n._error = null;
      paint();
      try {
        const res = await api("/api/quotes/draft", { method: "POST", body: { submissionId: n.submissionId } });
        n.draft = res.draft || "";
      } catch (err) {
        n._error = err.message;
      }
      n._busy = false;
      paint();
    }
    paint();
    return card;
  }

  load();
}
