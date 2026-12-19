// Language switch FR / EN, instant and without reload.
// The screens are written in French. English comes from a translation memory
// loaded with the page; a text missing from it is translated once on demand.
(() => {
  const LANG_KEY = "pcf-lang";
  const CACHE_KEY = "pcf-i18n-v2";
  const fromUrl = new URLSearchParams(location.search).get("lang");
  if (fromUrl === "en" || fromUrl === "fr") localStorage.setItem(LANG_KEY, fromUrl);
  let lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "fr";
  document.documentElement.lang = lang;

  let memory = {};
  try { memory = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); } catch { memory = {}; }
  let memoryLoaded = false;
  let memoryPromise = null;
  const saveMemory = () => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(memory)); } catch { /* storage full */ } };
  function loadMemory() {
    memoryPromise ||= fetch("/api/i18n-memory")
      .then((res) => (res.ok ? res.json() : {}))
      .then((server) => { memory = { ...memory, ...server }; memoryLoaded = true; saveMemory(); })
      .catch(() => { memoryLoaded = true; });
    return memoryPromise;
  }

  // While the first English pass runs, the page stays hidden so French never flashes.
  const veil = document.createElement("style");
  veil.textContent = "html[data-i18n-wait] body{visibility:hidden}";
  document.head.append(veil);
  const hide = () => document.documentElement.setAttribute("data-i18n-wait", "");
  const show = () => document.documentElement.removeAttribute("data-i18n-wait");
  if (lang === "en") { hide(); setTimeout(show, 2500); }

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

  const texts = new Map(); // text node -> { fr, en }
  const attrs = new Map(); // element -> { name: { fr, en } }
  const waiting = new Map(); // template -> callbacks
  let timer = null;

  function request(template, apply) {
    if (memory[template] !== undefined) return apply(memory[template]);
    if (!waiting.has(template)) waiting.set(template, []);
    waiting.get(template).push(apply);
    clearTimeout(timer);
    timer = setTimeout(flush, memoryLoaded ? 80 : 400);
  }

  async function flush() {
    if (!memoryLoaded) await loadMemory();
    const pending = [];
    for (const [template, callbacks] of waiting) {
      if (callbacks.sent) continue;
      if (memory[template] !== undefined) {
        waiting.delete(template);
        for (const apply of callbacks) apply(memory[template]);
      } else if (pending.length < 60) {
        callbacks.sent = true;
        pending.push(template);
      }
    }
    if ([...waiting.values()].some((list) => !list.sent)) timer = setTimeout(flush, 30);
    if (!pending.length) return;
    let translations = null;
    try {
      const res = await fetch("/api/translate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ texts: pending }) });
      if (res.ok) translations = (await res.json()).translations;
    } catch { /* keep French */ }
    pending.forEach((template, i) => {
      const callbacks = waiting.get(template) || [];
      waiting.delete(template);
      const en = translations?.[i];
      if (!en) return;
      memory[template] = en;
      for (const apply of callbacks) apply(en);
    });
    if (translations) saveMemory();
  }

  const marked = (el) => Boolean(el.closest?.("[data-i18n-skip]"));
  function skipped(node) {
    for (let el = node.nodeType === 1 ? node : node.parentElement; el; el = el.parentElement) {
      if (SKIP_TAGS.has(el.tagName) || el.hasAttribute("data-i18n-skip") || el.isContentEditable) return true;
    }
    return false;
  }

  function textNode(node) {
    const raw = node.nodeValue;
    const known = texts.get(node);
    if (!raw || (known && known.en === raw) || skipped(node)) return;
    const core = raw.trim();
    if (!wanted(core)) return;
    const lead = raw.slice(0, raw.indexOf(core));
    const trail = raw.slice(lead.length + core.length);
    const { template, numbers } = split(core);
    request(template, (en) => {
      if (lang !== "en" || node.nodeValue !== raw) return; // switched back, or rewritten by the app
      const out = lead + fill(en, numbers) + trail;
      texts.set(node, { fr: raw, en: out });
      node.nodeValue = out;
    });
  }

  function attributes(el) {
    for (const name of ATTRS) {
      const raw = el.getAttribute?.(name);
      const known = attrs.get(el)?.[name];
      if (!raw || (known && known.en === raw) || marked(el)) continue;
      if (!wanted(raw.trim())) continue;
      const { template, numbers } = split(raw.trim());
      request(template, (en) => {
        if (lang !== "en" || el.getAttribute(name) !== raw) return;
        const out = fill(en, numbers);
        attrs.set(el, { ...(attrs.get(el) || {}), [name]: { fr: raw, en: out } });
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

  let frTitle = null;
  function title() {
    if (lang !== "en" || !document.title || document.title === document.__i18nTitle) return;
    frTitle = document.title;
    const { template, numbers } = split(frTitle);
    request(template, (en) => {
      if (lang !== "en" || document.title !== frTitle) return;
      document.__i18nTitle = fill(en, numbers);
      document.title = document.__i18nTitle;
    });
  }

  function toEnglish() {
    title();
    walk(document.body);
  }

  function toFrench() {
    for (const [node, pair] of texts) if (node.isConnected && node.nodeValue === pair.en) node.nodeValue = pair.fr;
    for (const [el, names] of attrs) {
      for (const [name, pair] of Object.entries(names)) if (el.getAttribute(name) === pair.en) el.setAttribute(name, pair.fr);
    }
    texts.clear();
    attrs.clear();
    if (frTitle && document.title === document.__i18nTitle) document.title = frTitle;
  }

  let buttons = [];
  function paintToggle() {
    for (const b of buttons) {
      const on = b.dataset.code === lang;
      b.setAttribute("aria-pressed", String(on));
    }
  }

  // Base look of the toggle. Prepended as the first child of <head> so every
  // stylesheet (including a design skin) overrides it at equal specificity.
  const TOGGLE_CSS = [
    ".lang-toggle{position:fixed;left:12px;bottom:12px;z-index:9999;display:flex;border:1px solid #000;border-radius:999px;overflow:hidden;background:#fff;font:600 13px -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;box-shadow:0 1px 6px rgba(0,0,0,.12)}",
    ".lang-toggle button{appearance:none;border:0;padding:8px 14px;cursor:pointer;font:inherit;background:#fff;color:#000}",
    ".lang-toggle button[aria-pressed=\"true\"]{background:#000;color:#fff}",
  ].join("\n");
  function injectToggleCss() {
    if (document.getElementById("lang-toggle-base")) return;
    const style = document.createElement("style");
    style.id = "lang-toggle-base";
    style.textContent = TOGGLE_CSS;
    const head = document.head || document.getElementsByTagName("head")[0];
    if (head) head.insertBefore(style, head.firstChild);
  }

  async function setLang(next) {
    if (next === lang) return;
    lang = next;
    localStorage.setItem(LANG_KEY, lang);
    document.documentElement.lang = lang;
    paintToggle();
    if (lang === "en") {
      if (!memoryLoaded) await loadMemory();
      toEnglish();
    } else toFrench();
  }

  function addToggle() {
    injectToggleCss();
    const box = document.createElement("div");
    box.className = "lang-toggle";
    box.setAttribute("data-i18n-skip", "");
    for (const code of ["fr", "en"]) {
      const b = document.createElement("button");
      b.type = "button";
      b.dataset.code = code;
      b.textContent = code.toUpperCase();
      b.addEventListener("click", () => setLang(code));
      box.append(b);
      buttons.push(b);
    }
    paintToggle();
    document.body.append(box);
  }

  function start() {
    addToggle();
    new MutationObserver((mutations) => {
      if (lang !== "en") return;
      for (const m of mutations) {
        if (m.type === "characterData") textNode(m.target);
        else if (m.type === "attributes") attributes(m.target);
        else for (const node of m.addedNodes) walk(node);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    if (lang === "en") {
      // Known texts switch right away from the browser copy; the full memory follows.
      toEnglish();
      loadMemory().then(() => { toEnglish(); requestAnimationFrame(show); });
    } else {
      // Fetch quietly so the first switch to English is instant.
      setTimeout(loadMemory, 1200);
    }
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
