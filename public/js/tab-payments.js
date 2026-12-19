// Onglet "Impayés" : factures échues par ancienneté, relance rédigée, transmission au recouvrement (simulée).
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
const todayParam = () => new URLSearchParams(location.search).get("today");

const PAGE = 100;
const HANDOFF_MIN_DAYS = 90;
const STATUS = { todo: "À relancer", reminded: "Relancé", handed_off: "Au recouvrement" };
const REGION = { IDF: "Gennevilliers (IDF)", LYON: "Vénissieux (Lyon)" };
const plural = (n, one, many) => (Number(n) > 1 ? many : one);
const numFmt = new Intl.NumberFormat("fr-FR");
const num = (v) => numFmt.format(Number(v) || 0);

function statusBadge(status) {
  const cls = status === "handed_off" ? "xt-badge xt-badge-fill" : status === "reminded" ? "xt-badge" : "xt-badge xt-badge-soft";
  return h("span", { class: cls }, STATUS[status] || status || "");
}

export function mount(el) {
  ensureCss();
  const state = { data: null, bucket: null, limit: PAGE, seq: 0, panel: null };

  const summary = h("div");
  const tiles = h("div");
  const body = h("div");
  const drawer = h("aside", { class: "xt-drawer", hidden: true, "aria-label": "Relance ou recouvrement" });
  const root = h("div", { class: "xt-root" },
    h("div", { class: "xt-head" },
      h("div", null,
        h("h2", { class: "xt-title" }, "Impayés"),
        h("p", { class: "xt-note" }, "Factures échues et non réglées, Île-de-France et Lyon réunis. Relances et recouvrement simulés : rien n'est envoyé."))),
    summary, tiles, body, drawer);
  put(el, root);

  async function load({ quiet = false } = {}) {
    const seq = ++state.seq;
    if (!quiet) put(body, loadingBox("Chargement des factures impayées…"));
    try {
      const qs = new URLSearchParams({ limit: String(state.limit) });
      if (state.bucket) qs.set("bucket", state.bucket);
      if (todayParam()) qs.set("today", todayParam());
      const data = await api(`/api/payments?${qs}`);
      if (seq !== state.seq) return;
      state.data = data;
      renderSummary();
      renderTiles();
      renderTable();
    } catch (err) {
      if (seq !== state.seq || quiet) return;
      put(body, errorBox(`Impossible de charger les impayés. ${err.message}`, () => load()));
    }
  }

  function renderSummary() {
    const d = state.data;
    const count = d.count ?? (d.buckets || []).reduce((s, b) => s + (Number(b.count) || 0), 0);
    put(summary, h("div", { class: "xt-banner" },
      h("div", null,
        h("p", { class: "xt-figure" }, euro(d.totalUnpaidHt)),
        h("p", { class: "xt-figure-label" },
          `Total impayé HT${d.totalUnpaidTtc != null ? ` (${euro(d.totalUnpaidTtc)} TTC)` : ""}, ${num(count)} ${plural(count, "facture échue", "factures échues")} au ${frDate(d.today)}`)),
      h("div", { class: "xt-banner-side xt-muted" }, "Cliquez sur une tranche d'ancienneté pour filtrer la liste.")));
  }

  function renderTiles() {
    const buckets = state.data.buckets || [];
    put(tiles, h("div", { class: "xt-tiles" }, buckets.map((b) =>
      h("button", { class: "xt-tile", type: "button", "aria-pressed": String(state.bucket === b.key),
        onclick: () => { state.bucket = state.bucket === b.key ? null : b.key; state.limit = PAGE; renderTiles(); load(); } },
        h("div", { class: "xt-tile-label" }, b.label || `${b.key} jours`),
        h("div", { class: "xt-tile-total" }, euro(b.totalHt)),
        h("div", { class: "xt-tile-count" }, `${num(b.count)} ${plural(b.count, "facture", "factures")}`)))));
  }

  function expectedTotal() {
    const buckets = state.data.buckets || [];
    if (state.bucket) {
      const b = buckets.find((x) => x.key === state.bucket);
      return b ? Number(b.count) || 0 : 0;
    }
    return buckets.reduce((s, b) => s + (Number(b.count) || 0), 0);
  }

  function renderTable() {
    const list = state.data.invoices || [];
    const bucket = (state.data.buckets || []).find((b) => b.key === state.bucket);
    const filterLine = bucket
      ? h("div", { class: "xt-more", style: "margin:0 0 12px" },
          h("span", null, "Filtre : ", h("span", { class: "xt-strong" }, bucket.label || bucket.key)),
          h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: () => { state.bucket = null; state.limit = PAGE; renderTiles(); load(); } }, "Tout afficher"))
      : null;
    if (!list.length) {
      put(body, filterLine, h("div", { class: "xt-state" }, "Aucune facture impayée dans cette tranche."));
      return;
    }
    const rows = list.map((inv) =>
      h("tr", { class: state.panel && state.panel.inv.numero === inv.numero ? "xt-selected" : "" },
        h("td", { class: "xt-nowrap xt-strong" }, inv.numero),
        h("td", null, inv.clientNom || inv.clientRef || ""),
        h("td", { class: "xt-nowrap" }, REGION[inv.region] || inv.region || ""),
        h("td", { class: "xt-nowrap" }, frDate(inv.echeance)),
        h("td", { class: "xt-num" }, inv.daysLate == null ? "" : `${inv.daysLate} j`),
        h("td", { class: "xt-num" }, euro(inv.montantHt)),
        h("td", { class: "xt-num" }, inv.relances ?? 0),
        h("td", null, statusBadge(inv.status)),
        h("td", null, h("div", { class: "xt-actions" },
          h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: () => act(inv, "reminder") }, "Relance"),
          Number(inv.daysLate) > HANDOFF_MIN_DAYS
            ? h("button", { class: "xt-btn xt-btn-sm", type: "button", disabled: inv.status === "handed_off", onclick: () => act(inv, "handoff") },
                inv.status === "handed_off" ? "Transmis" : "Transmettre au recouvrement")
            : null))));
    const table = h("div", { class: "xt-tablewrap" }, h("table", { class: "xt-table" },
      h("thead", null, h("tr", null,
        h("th", null, "Facture"), h("th", null, "Client"), h("th", null, "Agence"), h("th", null, "Échéance"),
        h("th", { class: "xt-num" }, "Retard"), h("th", { class: "xt-num" }, "Montant HT"),
        h("th", { class: "xt-num" }, "Relances"), h("th", null, "Statut"), h("th", null, "Actions"))),
      h("tbody", null, rows)));
    const total = expectedTotal();
    const more = total > list.length && list.length >= state.limit
      ? h("div", { class: "xt-more" },
          h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => { state.limit += PAGE; load({ quiet: true }); } }, "Voir plus"),
          h("span", { class: "xt-muted" }, `${num(list.length)} factures affichées sur ${num(total)}`))
      : h("div", { class: "xt-more xt-muted" }, `${list.length} ${plural(list.length, "facture affichée", "factures affichées")}`);
    put(body, filterLine, table, more);
  }

  function closeDrawer() {
    state.panel = null;
    drawer.hidden = true;
    put(drawer);
    if (state.data) renderTable();
  }

  async function act(inv, kind) {
    const panel = { inv, kind, busy: true, error: null, result: null };
    state.panel = panel;
    renderDrawer();
    renderTable();
    try {
      panel.result = await api(`/api/payments/${encodeURIComponent(inv.numero)}/${kind}`, { method: "POST" });
      if (kind === "handoff") inv.status = "handed_off";
      else {
        if (inv.status !== "handed_off") inv.status = "reminded";
        inv.relances = (Number(inv.relances) || 0) + 1;
      }
      outboxChanged();
    } catch (err) {
      panel.error = err.message;
    }
    panel.busy = false;
    if (state.panel === panel) renderDrawer();
    renderTable();
    if (!panel.error) load({ quiet: true });
  }

  function renderDrawer() {
    const p = state.panel;
    if (!p) return;
    const { inv, kind } = p;
    const isHandoff = kind === "handoff";
    let content;
    if (p.busy) {
      content = h("div", { class: "xt-busy" }, h("span", { class: "xt-spinner" }),
        isHandoff ? "Préparation du dossier de recouvrement, quelques secondes…" : "Rédaction de la relance en cours, quelques secondes…");
    } else if (p.error) {
      content = inlineErr(`${isHandoff ? "La transmission a échoué." : "La relance n'a pas pu être rédigée."} ${p.error}`, () => act(inv, kind));
    } else if (isHandoff) {
      content = [
        h("p", null, h("span", { class: "xt-badge xt-badge-fill" }, "Transmis au recouvrement")),
        h("pre", { class: "xt-pre" }, p.result.letter || ""),
        h("p", { style: "margin:16px 0 0" },
          h("a", { class: "xt-link", href: "/api/payments/handoff.csv", download: "recouvrement.csv" }, "Télécharger le fichier recouvrement (CSV)")),
        h("p", { class: "xt-sim" }, "Simulation : aucun dossier n'est transmis. La lettre est consignée dans l'onglet Envois et le fichier CSV regroupe toutes les factures transmises."),
      ];
    } else {
      content = [
        h("pre", { class: "xt-pre" }, p.result.text || ""),
        h("p", { class: "xt-sim" }, "Relance consignée dans l'onglet Envois. Simulation : rien n'est envoyé au client."),
      ];
    }
    put(drawer, 
      h("div", { class: "xt-drawer-head" },
        h("div", null,
          h("h3", { class: "xt-drawer-title" }, isHandoff ? "Transmission au recouvrement" : "Relance de paiement"),
          h("div", { class: "xt-muted" }, [inv.numero, inv.clientNom || inv.clientRef].filter(Boolean).join(" · "))),
        h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: closeDrawer }, "Fermer")),
      h("dl", { class: "xt-facts" },
        h("div", null, h("dt", null, "Montant HT"), h("dd", null, euro(inv.montantHt))),
        h("div", null, h("dt", null, "Montant TTC"), h("dd", null, euro(inv.montantTtc))),
        h("div", null, h("dt", null, "Échéance"), h("dd", null, frDate(inv.echeance))),
        h("div", null, h("dt", null, "Retard"), h("dd", null, `${inv.daysLate} jours`))),
      h("h4", null, isHandoff ? "Lettre à l'agence de recouvrement" : "Texte de la relance"),
      content);
    drawer.hidden = false;
  }

  load();
}
