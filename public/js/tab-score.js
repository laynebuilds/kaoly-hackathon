// Onglet "Preuve" : toutes les factures passées rejouées par les règles.
// Module autonome : export mount(el).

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
function put(node, ...kids) {
  node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
}
const eurFmt = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const euro = (v) => eurFmt.format(Number(v) || 0);
const int = (v) => new Intl.NumberFormat("fr-FR").format(Number(v) || 0);
const pct = (v) => `${new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Number(v) || 0)} %`;
const frDate = (iso) => (iso ? iso.split("-").reverse().join("/") : "");

async function api(url, options) {
  let res;
  try { res = await fetch(url, options); } catch { throw new Error("Connexion au serveur impossible."); }
  let data = null;
  try { data = await res.json(); } catch { /* corps non JSON */ }
  if (!res.ok) throw new Error((data && data.error) || `Erreur du serveur (${res.status}).`);
  return data;
}

async function replay(jobId, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Rejeu...";
  try {
    const { submission } = await api(`/api/replay/${encodeURIComponent(jobId)}`, { method: "POST" });
    location.hash = `#valider/${encodeURIComponent(submission.id)}`;
    location.reload();
  } catch (err) {
    button.textContent = err.message;
    setTimeout(() => { button.textContent = label; button.disabled = false; }, 2500);
  }
}

function table(rows, kind) {
  const head = ["Facture", "Date", "Client", "Agence", "Facturé", "Dû selon les règles", kind === "over" ? "Facturé en trop" : "Non facturé", ""];
  return h("div", { class: "xt-tablewrap" },
    h("table", { class: "xt-table" },
      h("thead", null, h("tr", null, head.map((t, i) => h("th", i >= 4 && i <= 6 ? { class: "xt-num" } : null, t)))),
      h("tbody", null, rows.map((r) => h("tr", null,
        h("td", null, h("div", { class: "xt-strong" }, r.numero), h("div", { class: "xt-muted xt-small" }, r.jobId), r.disputed ? h("span", { class: "xt-badge" }, "Contestée par le client") : null),
        h("td", null, frDate(r.date)),
        h("td", null, h("div", null, r.clientNom), h("div", { class: "xt-muted xt-small" }, r.coverage)),
        h("td", null, r.region === "LYON" ? "Lyon" : "Île-de-France"),
        h("td", { class: "xt-num" }, euro(r.invoicedHt)),
        h("td", { class: "xt-num" }, euro(r.dueHt)),
        h("td", { class: "xt-num xt-strong" }, euro(r.diffHt)),
        h("td", null, h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: (e) => replay(r.jobId, e.currentTarget) }, "Rejouer")),
      ))),
    ),
  );
}

// Visites préventives au-delà de ce que le contrat inclut, offertes sans facture.
const EXTRA_PAGE = 15;
const regionLabel = (r) => (r === "LYON" ? "Lyon" : "Île-de-France");
const plural = (n, one, many) => (Number(n) > 1 ? many : one);

function doneBeforeLine(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const parts = list.map((d) => `le ${frDate(d.date)} (${d.id})`);
  return `${plural(list.length, "déjà faite", "déjà faites")} ${parts.join(" et ")}`;
}

function extraTable(rows) {
  const head = ["Date", "Client", "Contrat", "Visite", "Non facturé", ""];
  return h("div", { class: "xt-tablewrap" },
    h("table", { class: "xt-table" },
      h("thead", null, h("tr", null, head.map((t, i) => h("th", i === 4 ? { class: "xt-num" } : null, t)))),
      h("tbody", null, rows.map((r) => {
        const before = doneBeforeLine(r.doneBefore);
        return h("tr", null,
          h("td", null, frDate(r.date)),
          h("td", null, h("div", null, r.clientNom), h("div", { class: "xt-muted xt-small" }, regionLabel(r.region))),
          h("td", null, h("div", null, `${r.formule} · ${r.contractId}`), h("div", { class: "xt-muted xt-small" }, `${euro(r.prixAnnuelHt)} / an`)),
          h("td", null,
            h("div", null, `n°${r.visitNumber} pour ${r.allowed} ${plural(r.allowed, "incluse", "incluses")}`),
            before ? h("div", { class: "xt-muted xt-small" }, before) : null,
            r.invoiced ? h("span", { class: "xt-badge" }, "Facturée") : null),
          h("td", { class: "xt-num xt-strong" }, euro(r.amountHt)),
          h("td", null, h("button", { class: "xt-btn xt-btn-ghost xt-btn-sm", type: "button", onclick: (e) => replay(r.jobId, e.currentTarget) }, "Rejouer")),
        );
      })),
    ),
  );
}

function extraTile(x) {
  if (!x || !x.count) return null;
  const tail = x.invoicedCount
    ? `dont ${int(x.invoicedCount)} ${plural(x.invoicedCount, "facturée", "facturées")}`
    : "jamais facturées";
  return h("div", { class: "xt-tile" },
    h("div", { class: "xt-tile-label" }, "Visites offertes en trop"),
    h("div", { class: "xt-tile-total" }, euro(x.totalHt)),
    h("div", { class: "xt-tile-count" }, `${int(x.count)} ${plural(x.count, "visite préventive", "visites préventives")} au-delà du contrat, ${tail}`),
  );
}

function extraSection(x) {
  if (!x || !x.count || !Array.isArray(x.rows)) return null;
  const f = x.byFormule || {};
  const split = ["Essentiel", "Confort", "Premium"].map((k) => `${k} ${int(f[k])}`).join(", ");
  const planned = x.planned && x.planned.count > 0
    ? ` ${int(x.planned.count)} ${plural(x.planned.count, "autre visite en trop déjà planifiée", "autres visites en trop déjà planifiées")} en décembre (environ ${euro(x.planned.totalHt)}).`
    : "";
  const wrap = h("div", null);
  let open = false;
  const draw = () => {
    const shown = open ? x.rows : x.rows.slice(0, EXTRA_PAGE);
    const more = x.rows.length > EXTRA_PAGE
      ? h("div", { class: "xt-more" },
          h("button", { class: "xt-btn xt-btn-ghost", type: "button", onclick: () => { open = !open; draw(); } },
            open ? `Voir seulement les ${EXTRA_PAGE} plus récentes` : `Voir les ${int(x.rows.length)} visites`),
          h("span", { class: "xt-muted" }, `${int(shown.length)} ${plural(shown.length, "visite affichée", "visites affichées")} sur ${int(x.rows.length)}`))
      : null;
    put(wrap, extraTable(shown), more);
  };
  draw();
  return [
    h("h3", { class: "xt-card-title", style: "margin:28px 0 10px" }, `Visites offertes en trop : ${int(x.clients)} ${plural(x.clients, "client", "clients")}, ${euro(x.totalHt)}`),
    h("p", { class: "xt-note", style: "margin:0 0 6px" }, "Le contrat d'entretien inclut un nombre fixe de visites préventives par année de contrat : 1 pour Essentiel, 2 pour Confort et Premium. Chaque visite au-delà a été faite gratuitement, sans facture. Les règles la facturent désormais au tarif 2026 (déplacement + main-d'œuvre)."),
    h("p", { class: "xt-note", style: "margin:0 0 12px" }, `Par formule : ${split}.${planned}`),
    wrap,
  ];
}

function render(el, s) {
  const inv = s.invoices;
  const w = s.warranty;
  const x = s.extraPreventive;
  put(el,
    h("div", { class: "xt-root" },
      h("div", { class: "xt-head" },
        h("div", null,
          h("h2", { class: "xt-title" }, "Preuve sur vos propres factures"),
          h("p", { class: "xt-note" }, "Chaque intervention passée qui a une facture est rejouée par les règles du tarif et des contrats, puis comparée au montant réellement facturé. Calcul fait sur les exports, à la demande."),
        ),
      ),
      h("div", { class: "xt-banner" },
        h("div", null,
          h("div", { class: "xt-figure" }, `${int(inv.exact)} sur ${int(inv.count)}`),
          h("p", { class: "xt-figure-label" }, `factures retrouvées au centime près par les règles, soit ${pct(inv.exactPct)}.`),
          h("p", { class: "xt-banner-sub" }, s.byRegion.map((r) => `${r.region === "LYON" ? "Lyon" : "Île-de-France"} : ${int(r.exact)} sur ${int(r.count)} (${pct(r.exactPct)})`).join("  ·  ")),
        ),
      ),
      h("div", { class: "xt-tiles" },
        h("div", { class: "xt-tile" },
          h("div", { class: "xt-tile-label" }, "Facturé en trop"),
          h("div", { class: "xt-tile-total" }, euro(inv.over.totalHt)),
          h("div", { class: "xt-tile-count" }, `${int(inv.over.count)} factures au-dessus de ce que prévoient le tarif et le contrat`),
        ),
        h("div", { class: "xt-tile" },
          h("div", { class: "xt-tile-label" }, "Non facturé"),
          h("div", { class: "xt-tile-total" }, euro(inv.under.totalHt)),
          h("div", { class: "xt-tile-count" }, `${int(inv.under.count)} factures en dessous de ce qui était dû`),
        ),
        h("div", { class: "xt-tile" },
          h("div", { class: "xt-tile-label" }, "Garanties jamais réclamées"),
          h("div", { class: "xt-tile-total" }, euro(w.unclaimedHt)),
          h("div", { class: "xt-tile-count" }, `${int(w.unclaimedCount)} pièces sous garantie sur ${int(w.eligibleCount)}, sans demande au fabricant`),
        ),
        h("div", { class: "xt-tile" },
          h("div", { class: "xt-tile-label" }, "Garanties encore réclamables"),
          h("div", { class: "xt-tile-total" }, euro(w.openHt)),
          h("div", { class: "xt-tile-count" }, `${int(w.openCount)} demandes dans le délai de 60 jours au ${frDate(s.today)}`),
        ),
        extraTile(x),
      ),
      s.disputes && s.disputes.invoices
        ? h("div", { class: "xt-notice", style: "margin-top:18px" },
            h("span", { class: "xt-strong" }, `${int(s.disputes.invoices)} factures contestées par écrit par les clients. `),
            `Les règles en signalent ${int(s.disputes.overBilled)} comme facturées en trop : la réclamation était fondée et aurait été évitée. ${int(s.disputes.exact)} étaient conformes au tarif et au contrat.`)
        : null,
      extraSection(x),
      h("h3", { class: "xt-card-title", style: "margin:28px 0 10px" }, `Facturé en trop :${s.examples.over.length} cas, les factures contestées par le client en premier`),
      table(s.examples.over, "over"),
      h("h3", { class: "xt-card-title", style: "margin:28px 0 10px" }, `Non facturé : les ${s.examples.under.length} cas les plus récents`),
      table(s.examples.under, "under"),
      h("p", { class: "xt-sim" }, `Calculé en ${int(s.ms)} ms sur ${int(inv.count)} factures. "Rejouer" ouvre le cas dans l'onglet À valider avec le détail ligne par ligne.`),
    ),
  );
}

export async function mount(el) {
  ensureCss();
  const load = async () => {
    put(el, h("div", { class: "xt-root" }, h("div", { class: "xt-state" }, h("span", { class: "xt-spinner" }), "Rejeu de toutes les factures passées...")));
    try {
      render(el, await api("/api/score"));
    } catch (err) {
      put(el, h("div", { class: "xt-root" }, h("div", { class: "xt-state xt-state-err" }, err.message, h("button", { class: "xt-btn xt-btn-sm", type: "button", onclick: load }, "Réessayer"))));
    }
  };
  await load();
}
