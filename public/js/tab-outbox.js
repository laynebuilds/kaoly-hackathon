// Onglet "Envois" : journal des envois simulés (lettres, devis, relances, recouvrement).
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
async function api(url) {
  let res;
  try { res = await fetch(url); } catch { throw new Error("Connexion au serveur impossible."); }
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

const PAGE = 100;
const plural = (n, one, many) => (Number(n) > 1 ? many : one);
const KIND_WORDS = [
  ["renewal", "Renouvellement"], ["renouvel", "Renouvellement"],
  ["handoff", "Recouvrement"], ["collection", "Recouvrement"], ["recouvrement", "Recouvrement"],
  ["reminder", "Relance"], ["relance", "Relance"],
  ["quote", "Devis"], ["devis", "Devis"],
  ["contract", "Offre contrat"], ["fgas", "Offre étanchéité"],
  ["warranty", "Garantie"], ["garantie", "Garantie"],
  ["invoice", "Facture"], ["facture", "Facture"], ["sms", "SMS"],
];
function kindLabel(kind) {
  const k = String(kind || "").toLowerCase();
  const hit = KIND_WORDS.find(([word]) => k.includes(word));
  return hit ? hit[1] : kind ? String(kind).replace(/_/g, " ") : "Envoi";
}
function frDateTime(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return iso || "";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} à ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function mount(el) {
  ensureCss();
  const state = { entries: [], open: new Set(), shown: PAGE, loaded: false, loading: false };

  const count = h("span", { class: "xt-muted" });
  const body = h("div");
  const root = h("div", { class: "xt-root" },
    h("div", { class: "xt-head" },
      h("div", null,
        h("h2", { class: "xt-title" }, "Envois"),
        h("p", { class: "xt-note" }, "Journal des envois simulés. Rien n'est envoyé aux clients.")),
      h("div", { class: "xt-actions" }, count,
        h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => load() }, "Actualiser"))),
    body);
  put(el, root);

  async function load({ quiet = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    if (!quiet || !state.loaded) put(body, loadingBox("Chargement du journal des envois…"));
    try {
      const data = await api("/api/outbox");
      state.entries = [...(data.entries || [])].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      state.loaded = true;
      render();
    } catch (err) {
      if (!quiet || !state.loaded) {
        state.loaded = false;
        count.textContent = "";
        put(body, errorBox(`Impossible de charger le journal des envois. ${err.message}`, () => load()));
      }
    }
    state.loading = false;
  }

  function render() {
    const list = state.entries;
    count.textContent = `${list.length} ${plural(list.length, "envoi simulé", "envois simulés")}`;
    if (!list.length) {
      put(body, h("div", { class: "xt-state xt-muted" },
        "Le journal est vide. Les lettres approuvées, les lots de devis et les relances apparaîtront ici."));
      return;
    }
    const items = list.slice(0, state.shown).map((e) => {
      const key = e.id ?? `${e.createdAt}|${e.ref}`;
      const open = state.open.has(key);
      return h("li", null,
        h("button", { class: "xt-entry", type: "button", "aria-expanded": String(open),
          onclick: () => { if (open) state.open.delete(key); else state.open.add(key); render(); } },
          h("span", null, h("span", { class: "xt-badge" }, kindLabel(e.kind))),
          h("span", { class: "xt-strong" }, e.ref || ""),
          h("span", null, e.to || ""),
          h("span", null, e.subject || ""),
          h("span", { class: "xt-num", style: "text-align:right;font-variant-numeric:tabular-nums" }, e.amountHt == null ? "" : `${euro(e.amountHt)} HT`),
          h("span", { class: "xt-muted" }, frDateTime(e.createdAt)),
          h("span", { class: "xt-chev", "aria-hidden": "true" }, open ? "-" : "+")),
        open ? h("div", { class: "xt-entry-body" },
          h("pre", { class: "xt-pre" }, e.body || "Aucun contenu.")) : null);
    });
    const more = list.length > state.shown
      ? h("div", { class: "xt-more" },
          h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => { state.shown += PAGE; render(); } }, "Voir plus"),
          h("span", { class: "xt-muted" }, `${state.shown} envois affichés sur ${list.length}`))
      : null;
    put(body, h("ul", { class: "xt-outbox" }, items), more);
  }

  // Le journal change quand un autre onglet approuve, envoie un lot ou relance : on recharge discrètement.
  window.addEventListener("brevane:outbox", () => { if (root.isConnected) load({ quiet: true }); });
  if ("IntersectionObserver" in window) {
    let seen = false;
    new IntersectionObserver((records) => {
      const visible = records.some((r) => r.isIntersecting);
      if (visible && seen && root.isConnected) load({ quiet: true });
      if (visible) seen = true;
    }).observe(root);
  }

  load();
}
