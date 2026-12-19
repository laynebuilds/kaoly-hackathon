// Onglet "Renouvellements" : contrats dont l'anniversaire approche, lettre rédigée puis approuvée.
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
const outboxChanged = () => window.dispatchEvent(new CustomEvent("brevane:outbox"));
const todayParam = () => new URLSearchParams(location.search).get("today");

const PAGE = 100;
const STATUS = { todo: "À faire", drafted: "Brouillon prêt", approved: "Approuvé" };
const VISIT_TYPE = {
  depannage: "Dépannage", preventive: "Visite préventive", revisite: "Revisite", installation: "Installation",
  visite: "Visite", controle_fluide: "Contrôle d'étanchéité",
  DEP: "Dépannage", RETOUR: "Revisite", PREV: "Visite préventive", INSTAL: "Installation", VISITE: "Visite", "CTRL FLUIDE": "Contrôle d'étanchéité",
};
const RESULT = { resolu: "Résolu", piece_a_commander: "Pièce à commander", non_resolu: "Non résolu", devis_a_faire: "Devis à faire" };
const pretty = (map, v) => (v == null || v === "" ? "" : map[v] || String(v).replace(/_/g, " "));
const plural = (n, one, many) => (Number(n) > 1 ? many : one);

function statusBadge(status) {
  const cls = status === "approved" ? "xt-badge xt-badge-ok" : status === "drafted" ? "xt-badge" : "xt-badge xt-badge-soft";
  return h("span", { class: cls }, STATUS[status] || status || "");
}

export function mount(el) {
  ensureCss();
  const state = { days: 60, data: null, shown: PAGE, selected: null, seq: 0 };

  const seg = h("div", { class: "xt-seg", role: "group", "aria-label": "Fenêtre en jours" });
  const banner = h("div");
  const body = h("div");
  const drawer = h("aside", { class: "xt-drawer", hidden: true, "aria-label": "Détail du contrat" });
  const root = h("div", { class: "xt-root" },
    h("div", { class: "xt-head" },
      h("div", null,
        h("h2", { class: "xt-title" }, "Renouvellements"),
        h("p", { class: "xt-note" }, "Contrats de maintenance dont la date anniversaire approche. Cliquez sur une ligne pour préparer la lettre.")),
      h("div", null, h("span", { class: "xt-seg-label" }, "Échéance dans"), seg)),
    banner, body, drawer);
  put(el, root);

  function renderSeg() {
    put(seg, ...[30, 60, 90].map((d) =>
      h("button", { type: "button", "aria-pressed": String(state.days === d), onclick: () => { if (state.days !== d) { state.days = d; renderSeg(); load(); } } }, `${d} jours`)));
  }

  async function load() {
    const seq = ++state.seq;
    closeDrawer();
    state.shown = PAGE;
    put(body, loadingBox("Chargement des contrats à renouveler…"));
    try {
      const qs = new URLSearchParams({ days: String(state.days) });
      if (todayParam()) qs.set("today", todayParam());
      const data = await api(`/api/renewals?${qs}`);
      if (seq !== state.seq) return;
      state.data = data;
      renderBanner();
      renderTable();
    } catch (err) {
      if (seq !== state.seq) return;
      put(body, errorBox(`Impossible de charger les renouvellements. ${err.message}`, load));
    }
  }

  function renderBanner() {
    const stats = (state.data && state.data.stats) || {};
    const bn = stats.banner || {};
    const season = bn.expresseSeason;
    const march = bn.dueBeforeMarch;
    const days = state.data.days || state.days;
    const windowLine = `${stats.count ?? 0} ${plural(stats.count, "contrat", "contrats")} à renouveler dans les ${days} jours, soit ${euro(stats.totalHt ?? 0)} HT de revenu annuel.`;
    let marchLine = null;
    if (march) {
      marchLine = `${march.count} ${plural(march.count, "contrat", "contrats")} (${euro(march.totalHt)}) ${plural(march.count, "arrive", "arrivent")} à échéance avant mars`;
      if (march.expresse && march.tacite) {
        marchLine += `, dont ${march.expresse.count} à reconduction expresse (${euro(march.expresse.totalHt)}) et ${march.tacite.count} à reconduction tacite (${euro(march.tacite.totalHt)})`;
      }
    }
    // Titre : la saison des reconductions expresses si le serveur la fournit, sinon les échéances avant mars.
    const main = season
      ? `${season.count} ${plural(season.count, "contrat", "contrats")} à reconduction expresse (${euro(season.totalHt)}) ${plural(season.count, "s'arrête", "s'arrêtent")} d'ici fin mars si personne n'envoie la proposition.`
      : marchLine || windowLine;
    const second = season ? marchLine : null;
    put(banner, h("div", { class: "xt-banner" },
      h("div", null,
        h("p", { class: "xt-banner-main" }, main),
        h("p", { class: "xt-banner-sub" }, "72 % renouvellent avec une proposition, 17 % sans."),
        second ? h("p", { class: "xt-banner-sub xt-muted", style: "font-size:14px" }, `${second}.`) : null),
      main !== windowLine ? h("div", { class: "xt-banner-side xt-muted", style: "max-width:260px" }, windowLine) : null));
  }

  function renderTable() {
    const list = (state.data && state.data.contracts) || [];
    if (!list.length) {
      put(body, h("div", { class: "xt-state" }, `Aucun contrat n'arrive à échéance dans les ${state.days} jours.`));
      return;
    }
    const rows = list.slice(0, state.shown).map((c) =>
      h("tr", { class: "xt-click" + (state.selected === c ? " xt-selected" : ""), tabindex: "0",
        onclick: () => openDrawer(c),
        onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDrawer(c); } } },
        h("td", null, h("div", { class: "xt-strong" }, c.clientNom || c.clientRef), h("div", { class: "xt-muted xt-small" }, c.contratId)),
        h("td", null, c.ville || ""),
        h("td", null, c.formule || ""),
        h("td", { class: "xt-num" }, euro(c.prixAnnuelHt)),
        h("td", { class: "xt-num" }, c.machineCount ?? c.nbEquipements ?? ""),
        h("td", { class: "xt-nowrap" }, frDate(c.nextAnniversary)),
        h("td", { class: "xt-num" }, c.daysLeft == null ? "" : `${c.daysLeft} j`),
        h("td", null, c.reconduction === "tacite" ? "Tacite" : c.reconduction === "expresse" ? "Expresse" : c.reconduction || ""),
        h("td", null, statusBadge(c.status))));
    const table = h("div", { class: "xt-tablewrap" }, h("table", { class: "xt-table" },
      h("thead", null, h("tr", null,
        h("th", null, "Client"), h("th", null, "Ville"), h("th", null, "Formule"),
        h("th", { class: "xt-num" }, "Prix annuel HT"), h("th", { class: "xt-num" }, "Machines"),
        h("th", null, "Anniversaire"), h("th", { class: "xt-num" }, "Jours restants"),
        h("th", null, "Reconduction"), h("th", null, "Statut"))),
      h("tbody", null, rows)));
    const more = list.length > state.shown
      ? h("div", { class: "xt-more" },
          h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => { state.shown += PAGE; renderTable(); } }, "Voir plus"),
          h("span", { class: "xt-muted" }, `${state.shown} contrats affichés sur ${list.length}`))
      : null;
    put(body, table, more);
  }

  function closeDrawer() {
    state.selected = null;
    drawer.hidden = true;
    put(drawer);
  }
  function openDrawer(c) {
    state.selected = c;
    renderTable();
    renderDrawer();
  }

  function renderDrawer() {
    const c = state.selected;
    if (!c) return;
    const visits = c.visitsThisYear || [];
    const letterZone = h("div");
    state.zone = letterZone;
    put(drawer, 
      h("div", { class: "xt-drawer-head" },
        h("div", null,
          h("h3", { class: "xt-drawer-title" }, c.clientNom || c.clientRef),
          h("div", { class: "xt-muted" }, [c.contratId, c.ville].filter(Boolean).join(" · "))),
        h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: () => { closeDrawer(); renderTable(); } }, "Fermer")),
      h("dl", { class: "xt-facts" },
        fact("Formule", c.formule), fact("Prix annuel HT", euro(c.prixAnnuelHt)),
        fact("Machines sous contrat", c.machineCount ?? c.nbEquipements), fact("Début du contrat", frDate(c.dateDebut)),
        fact("Prochain anniversaire", `${frDate(c.nextAnniversary)} (dans ${c.daysLeft} j)`),
        fact("Reconduction", c.reconduction === "tacite" ? "Tacite" : c.reconduction === "expresse" ? "Expresse" : c.reconduction)),
      h("h4", null, `Visites de l'année (${visits.length})`),
      visits.length
        ? h("ul", { class: "xt-visits" }, visits.map((v) => h("li", null,
            h("div", { class: "xt-visit-top" },
              h("span", null, `${frDate(v.date)} · ${pretty(VISIT_TYPE, v.type)}`),
              h("span", { class: "xt-muted" }, pretty(RESULT, v.resultat))),
            v.resume ? h("div", { class: "xt-visit-resume" }, v.resume) : null,
            h("div", { class: "xt-muted xt-small" }, v.id || ""))))
        : h("p", { class: "xt-muted" }, "Aucune visite enregistrée cette année."),
      h("h4", null, "Lettre de renouvellement"),
      letterZone);
    drawer.hidden = false;
    renderLetter(c);
  }
  const fact = (label, value) => h("div", null, h("dt", null, label), h("dd", null, value == null || value === "" ? "Non renseigné" : value));

  function renderLetter(c) {
    const show = (...nodes) => { if (state.selected === c && state.zone) put(state.zone, ...nodes); };
    if (c._busy) {
      show(h("div", { class: "xt-busy" }, h("span", { class: "xt-spinner" }), c._busy));
      return;
    }
    const err = c._error
      ? h("div", { class: "xt-inline-err" }, h("span", null, c._error.msg),
          h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: c._error.retry }, "Réessayer"))
      : null;
    if (c.status === "approved") {
      show(h("p", null, statusBadge("approved")),
        h("textarea", { class: "xt-textarea", readonly: true }, c.letter || ""),
        h("p", { class: "xt-sim" }, "Lettre placée dans les envois. Simulation : rien n'est envoyé au client."));
      return;
    }
    if (!c.letter) {
      show(err,
        h("p", { class: "xt-muted" }, "La lettre reprend les visites de l'année, la formule et le prix du contrat."),
        h("button", { class: "xt-btn", type: "button", onclick: () => draft(c) }, "Rédiger la lettre"));
      return;
    }
    const ta = h("textarea", { class: "xt-textarea", "aria-label": "Lettre de renouvellement", oninput: () => { c.letter = ta.value; } }, c.letter);
    show(err, ta,
      h("div", { class: "xt-actions", style: "margin-top:14px" },
        h("button", { class: "xt-btn", type: "button", onclick: () => approve(c, ta.value) }, "Approuver et mettre dans les envois"),
        h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => draft(c) }, "Rédiger à nouveau")),
      h("p", { class: "xt-sim" }, "Vous pouvez modifier le texte avant d'approuver. Simulation : rien n'est envoyé au client."));
  }

  async function draft(c) {
    c._error = null;
    c._busy = "Rédaction de la lettre en cours, quelques secondes…";
    renderLetter(c);
    try {
      const data = await api(`/api/renewals/${encodeURIComponent(c.contratId)}/draft`, { method: "POST" });
      c.letter = data.letter || "";
      if (c.status !== "approved") c.status = "drafted";
    } catch (err) {
      c._error = { msg: `La lettre n'a pas pu être rédigée. ${err.message}`, retry: () => draft(c) };
    }
    c._busy = null;
    renderTable();
    renderLetter(c);
  }

  async function approve(c, letter) {
    if (!letter.trim()) {
      c._error = { msg: "La lettre est vide.", retry: () => { c._error = null; renderLetter(c); } };
      renderLetter(c);
      return;
    }
    c._error = null;
    c._busy = "Enregistrement dans les envois…";
    renderLetter(c);
    try {
      await api(`/api/renewals/${encodeURIComponent(c.contratId)}/approve`, { method: "POST", body: { letter } });
      c.letter = letter;
      c.status = "approved";
      outboxChanged();
    } catch (err) {
      c._error = { msg: `L'approbation a échoué. ${err.message}`, retry: () => approve(c, letter) };
    }
    c._busy = null;
    renderTable();
    renderLetter(c);
  }

  renderSeg();
  load();
}
