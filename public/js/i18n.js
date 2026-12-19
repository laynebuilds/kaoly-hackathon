// Language switch FR / EN. The screens are written in French; in English mode
// every visible text is translated on the fly and remembered in the browser.
(() => {
  const LANG_KEY = "pcf-lang";
  const CACHE_KEY = "pcf-i18n-v1";
  const fromUrl = new URLSearchParams(location.search).get("lang");
  if (fromUrl === "en" || fromUrl === "fr") localStorage.setItem(LANG_KEY, fromUrl);
  const lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "fr";
  document.documentElement.lang = lang;

  function addToggle() {
    const box = document.createElement("div");
    box.setAttribute("data-i18n-skip", "");
    box.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:9999;display:flex;border:1px solid #000;border-radius:999px;overflow:hidden;background:#fff;font:600 13px -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;box-shadow:0 1px 6px rgba(0,0,0,.12)";
    for (const code of ["fr", "en"]) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = code.toUpperCase();
      b.setAttribute("aria-pressed", String(code === lang));
      b.style.cssText = `appearance:none;border:0;padding:8px 14px;cursor:pointer;font:inherit;background:${code === lang ? "#000" : "#fff"};color:${code === lang ? "#fff" : "#000"}`;
      b.addEventListener("click", () => {
        if (code === lang) return;
        localStorage.setItem(LANG_KEY, code);
        const url = new URL(location.href);
        url.searchParams.delete("lang");
        location.replace(url);
        if (url.href === location.href) location.reload();
      });
      box.append(b);
    }
    document.body.append(box);
  }
  if (document.body) addToggle(); else document.addEventListener("DOMContentLoaded", addToggle);
  if (lang !== "en") return;

  let cache = {};
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); } catch { cache = {}; }
  const saveCache = () => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* storage full */ } };

  const NUMBER = /\d+(?:[.,   ]\d+)*/g;
  const HAS_WORD = /[A-Za-zÀ-ÖØ-öø-ÿ]{2}/;
  const CODE_ONLY = /^[A-Z0-9ÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ][A-Z0-9ÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ .,'&·:_\/-]*$/;
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "CODE", "PRE", "NOSCRIPT"]);
  const ATTRS = ["placeholder", "title", "aria-label"];

  // "Total 1 234,56 €" -> template "Total {{0}} €" + the numbers to put back.
  function split(text) {
    const numbers = [];
    const template = text.replace(NUMBER, (m) => { numbers.push(m); return `{{${numbers.length - 1}}}`; });
    return { template, numbers };
  }
  const fill = (template, numbers) => template.replace(/\{\{(\d+)\}\}/g, (m, i) => numbers[Number(i)] ?? m);
  const wanted = (core) => core.length > 1 && core.length <= 1400 && HAS_WORD.test(core) && !CODE_ONLY.test(core);

  const done = new WeakMap(); // text node -> English text we wrote
  const waiting = new Map(); // template -> callbacks to run when its translation arrives
  let timer = null;

  function request(template, apply) {
    if (cache[template] !== undefined) return apply(cache[template]);
    if (!waiting.has(template)) waiting.set(template, []);
    waiting.get(template).push(apply);
    clearTimeout(timer);
    timer = setTimeout(flush, 120);
  }

  async function flush() {
    const templates = [...waiting.keys()].filter((t) => !waiting.get(t).sent).slice(0, 60);
    if (!templates.length) return;
    for (const t of templates) waiting.get(t).sent = true;
    if ([...waiting.values()].some((list) => !list.sent)) timer = setTimeout(flush, 30);
    let translations = null;
    try {
      const res = await fetch("/api/translate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ texts: templates }) });
      if (res.ok) translations = (await res.json()).translations;
    } catch { /* keep French */ }
    templates.forEach((template, i) => {
      const callbacks = waiting.get(template) || [];
      waiting.delete(template);
      const en = translations?.[i];
      if (!en) return;
      cache[template] = en;
      for (const apply of callbacks) apply(en);
    });
    if (translations) saveCache();
  }

  function skipped(node) {
    for (let el = node.nodeType === 1 ? node : node.parentElement; el; el = el.parentElement) {
      if (SKIP_TAGS.has(el.tagName) || el.hasAttribute("data-i18n-skip") || el.isContentEditable) return true;
    }
    return false;
  }

  function textNode(node) {
    const raw = node.nodeValue;
    if (!raw || done.get(node) === raw || skipped(node)) return;
    const core = raw.trim();
    if (!wanted(core)) return;
    const lead = raw.slice(0, raw.indexOf(core));
    const trail = raw.slice(lead.length + core.length);
    const { template, numbers } = split(core);
    request(template, (en) => {
      if (node.nodeValue !== raw) return; // the app rewrote it meanwhile
      const out = lead + fill(en, numbers) + trail;
      done.set(node, out);
      node.nodeValue = out;
    });
  }

  const marked = (el) => Boolean(el.closest?.("[data-i18n-skip]"));

  function attributes(el) {
    for (const name of ATTRS) {
      const raw = el.getAttribute?.(name);
      if (!raw || el[`__i18n_${name}`] === raw || marked(el)) continue;
      if (!wanted(raw.trim())) continue;
      const { template, numbers } = split(raw.trim());
      request(template, (en) => {
        if (el.getAttribute(name) !== raw) return;
        const out = fill(en, numbers);
        el[`__i18n_${name}`] = out;
        el.setAttribute(name, out);
      });
    }
  }

  function walk(root) {
    if (root.nodeType === 3) return textNode(root);
    if (root.nodeType !== 1 || marked(root)) return;
    attributes(root);
    if (skipped(root)) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 3) textNode(n); else attributes(n);
    }
  }

  function title() {
    const raw = document.title;
    if (!raw || document.__i18nTitle === raw) return;
    const { template, numbers } = split(raw);
    request(template, (en) => {
      if (document.title !== raw) return;
      document.__i18nTitle = fill(en, numbers);
      document.title = document.__i18nTitle;
    });
  }

  function start() {
    title();
    walk(document.body);
    new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "characterData") textNode(m.target);
        else if (m.type === "attributes") attributes(m.target);
        else for (const node of m.addedNodes) walk(node);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
