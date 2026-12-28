// A website in a pane (see panes.js). This page is the bar above it and the room for it. The site itself is a web view
// that the desktop app lays over #view (browser.rs), so that sites which refuse to be in a frame work too.
(() => {
  const $ = id => document.getElementById(id), pane = parent !== window && parent.Panes?.of(window), AGAIN = 700;
  const say = (text, again) => { $("say").hidden = !text; $("say").querySelector("p").textContent = text || ""; $("say").querySelector("button").hidden = !again; };
  if (!pane || !pane.browses()) { say("Websites open in panes in the Bluetree desktop app."); $("address").disabled = true; return; }

  // Each tab is a web view of its own, "2.3" for the third of pane 2. One that was not looked at since the start has none yet.
  let typed = false;                                       // the address was changed and not sent
  let { on, all: tabs } = (() => { try { const s = JSON.parse(pane.own.get("tabs")); if (s.all.length) return s; } catch {} return { on: 1, all: [{ id: 1, url: pane.own.get("url") || "", title: "" }] }; })();
  let cur = tabs.find(t => t.id === on) || tabs[0], last = Math.max(...tabs.map(t => t.id)), saved = "", drawn = "", told = ""; const closed = [];
  for (const t of tabs) t.now = {};
  const view = (t = cur) => `${pane.id}.${t.id}`;
  let noticeTimer; const notice = text => { $("notice").textContent = text; $("notice").hidden = false; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $("notice").hidden = true, 6000); };
  const tell = (what, more) => pane.native({ do: what, ...more }).catch(e => notice(e.message));

  /* addresses */

  // An address, or else words to search for.
  function read(text) {
    text = text.trim(); if (!text) return "";
    const local = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\]|[\w-]+\.local)(:\d+)?([/?#]|$)/i.test(text) || /^[\w-]+:\d+([/?#]|$)/.test(text);
    const full = /^https?:\/\//i.test(text) ? text : !/\s/.test(text) && (local || /^[^/?#@]+\.[^/?#@.\d][^/?#@.]*(:\d+)?([/?#]|$)/.test(text)) ? (local ? "http://" : "https://") + text : "";
    try { return new URL(full).href; } catch { return ""; }
  }
  // The search engine that came from Chrome, or else Google.
  async function search(text) {
    const { search } = await tell("about") || {}; return (search?.url || "https://www.google.com/search?q=%s").replace("%s", () => encodeURIComponent(text));
  }
  function show(to) { cur.url = to; cur.open = true; cur.now = { ...cur.now, failed: null }; typed = false; closeChrome(); $("address").value = to; render(); pane.place(); return tell("go", { id: view(), url: to }); }
  $("go").onsubmit = async e => { e.preventDefault(); const text = $("address").value.trim(); if (!text) return; show(read(text) || await search(text)).then(() => tell("focus", { id: view() })); };
  $("address").oninput = () => typed = true;
  $("address").onfocus = () => $("address").select();
  $("address").onblur = () => { if (!typed) $("address").value = cur.url; };
  $("say").querySelector("button").onclick = () => show(cur.url);
  for (const what of ["back", "forward"]) $(what).onclick = () => tell(what, { id: view() });
  const reload = () => cur.now.failed ? show(cur.url) : tell(cur.now.loading ? "stop" : "reload", { id: view() });
  $("reload").onclick = reload; $("outside").onclick = () => tell("outside", { url: cur.url });

  /* the menus are the Mac's own, since a site covers all that this page could show over it */

  for (const what of ["bookmarks", "extensions"]) $(what).onclick = () => {
    const f = frameElement.getBoundingClientRect(), r = $(what).getBoundingClientRect(); tell("menu", { id: view(), what, x: f.x + r.x, y: f.y + r.bottom + 4 });
  };

  /* import from Chrome. It takes the place of the site while it is open */

  let step = "", found = [];                               // "" = closed, else ask, busy, choose, done
  const START = "Bluetree can copy your cookies, settings, bookmarks and extensions. Chrome stays as it is, and later changes in one do not reach the other. macOS may ask whether Bluetree can use data from other apps.";
  function chrome(to, text, { access = false, did = [] } = {}) {
    step = to; $("chrome").hidden = !to; render(); pane.place(); if (!to) return;
    $("chrome-text").textContent = text; $("chrome-form").hidden = to !== "choose"; $("chrome-access").hidden = !access;
    $("chrome-did").hidden = !did.length; $("chrome-did").replaceChildren(...did.map(d => Object.assign(document.createElement("li"), { textContent: d })));
    $("chrome-go").hidden = to === "done"; $("chrome-go").disabled = to === "busy"; $("chrome-go").textContent = { ask: access ? "Try again" : "Continue", busy: "Working…", choose: "Import" }[to] || "";
    $("chrome-close").hidden = to === "busy"; $("chrome-close").textContent = to === "done" ? "Done" : "Cancel";
  }
  function closeChrome() { if (step && step !== "busy") chrome(""); }
  function openChrome() { if (step !== "busy") chrome("ask", START); pane.blur(); $("chrome-title").focus(); }
  function choose() {
    const p = found.find(p => p.id === $("chrome-profile").value) || found[0];
    $("chrome-has").textContent = [`${p.bookmarks} ${p.bookmarks === 1 ? "bookmark" : "bookmarks"}`, p.zoom && `zoom of ${p.zoom} ${p.zoom === 1 ? "site" : "sites"}`, `search with ${p.search || "Google"}`, "font size", "download folder"].filter(Boolean).join(", ");
    $("chrome-extensions").hidden = !p.extensions.length;
    $("chrome-extensions").querySelector("div").replaceChildren(...p.extensions.map(e => {
      const l = document.createElement("label"), i = Object.assign(document.createElement("input"), { type: "checkbox", value: e.id, checked: e.on }), s = document.createElement("span");
      s.append(Object.assign(document.createElement("b"), { textContent: e.name }));
      const note = [!e.on && "Turned off in Chrome.", e.lacks.includes("nativeMessaging") && "Works with another app on your Mac, which cannot connect to Bluetree.", e.lacks.some(n => n !== "nativeMessaging") && `May not fully work: WebKit has no ${e.lacks.filter(n => n !== "nativeMessaging").join(", ")}.`].filter(Boolean).join(" ");
      if (note) s.append(Object.assign(document.createElement("small"), { textContent: note }));
      l.className = "pick"; l.append(i, s); return l;
    }));
  }
  $("chrome-profile").onchange = choose; $("start-chrome").onclick = openChrome; $("chrome-close").onclick = () => { chrome(""); back(); };
  $("chrome-access").onclick = () => tell("access"); $("chrome-form").onsubmit = e => e.preventDefault();
  $("chrome-go").onclick = async () => {
    const was = step, ask = { do: "import", profile: $("chrome-profile").value, cookies: $("chrome-cookies").checked, settings: $("chrome-settings").checked, extensions: [...$("chrome-extensions").querySelectorAll("input:checked")].map(i => i.value) };
    chrome("busy", was === "ask" ? "Looking at Chrome’s data. macOS may ask you to allow it." : "Copying. If macOS asks for your password, it is to unlock Chrome’s cookies.");
    // Past the queue of the window, since these can wait for the person and the sites should not.
    try {
      if (was === "ask") {
        found = (await pane.post({ do: "chrome" })).profiles;
        $("chrome-profile").replaceChildren(...found.map(p => new Option(p.name, p.id))); $("chrome-which").hidden = found.length < 2; choose();
        chrome("choose", "Choose what to copy.");
      } else {
        const { did, not } = await pane.post(ask);
        chrome("done", did.length ? "Copied from Chrome. Reload a site that was already open to see the change." : "Nothing was copied.", { did: [...did, ...not] });
      }
    } catch (e) {
      const access = /macOS did not let/.test(e.message);
      chrome("ask", access ? e.message + " In System Settings, under Privacy & Security, turn on Bluetree in Full Disk Access. Then try again. You can turn it off after the import." : e.message, { access });
    }
  };

  /* tabs */

  const host = url => { try { return new URL(url).host; } catch { return ""; } }, named = t => t.title || host(t.url) || "New tab";
  // How the site of a tab is doing. The window asks for all of them at once.
  function state(id, s) {
    const t = tabs.find(t => t.id === +id); if (!t) return; t.now = s;
    if (s.failed) t.url = s.failed; else if (s.url && s.url !== "about:blank" && !(s.loading && !s.title)) t.url = s.url;
    if (!s.loading || s.title) t.title = !s.failed && s.title || "";
    render();
  }
  function render() {
    const { url, now } = cur, failed = now.failed || "";
    say(failed && !step ? `Could not open ${failed}. Check the address and your connection, and for a server of your own that it is running.` : "", true);
    if (failed !== told) { told = failed; pane.place(); }
    if (!typed && document.activeElement !== $("address")) $("address").value = url;
    $("back").disabled = !now.back; $("forward").disabled = !now.forward; $("reload").disabled = $("outside").disabled = !url; $("start").hidden = !!url || !!step;
    document.body.classList.toggle("loading", !!now.loading); $("reload").ariaLabel = $("reload").title = now.loading ? "Stop" : "Reload";
    pane.named([cur.title, host(url)].filter(Boolean).join(" · ") || "Browser");
    const keep = JSON.stringify({ on: cur.id, all: tabs.map(({ id, url, title }) => ({ id, url, title })) }); if (keep !== saved) { saved = keep; pane.own.set("tabs", keep); }
    const look = JSON.stringify(tabs.map(t => [t.id, named(t), t === cur, !!t.now.loading])); if (look !== drawn) { drawn = look; draw(); }
  }
  function draw() {
    const had = $("tabs").contains(document.activeElement); $("tabs").hidden = tabs.length < 2;
    $("tabs").replaceChildren(...tabs.map(t => {
      const el = document.createElement("div"), b = document.createElement("button"), x = document.createElement("button");
      el.className = "tab" + (t === cur ? " on" : "") + (t.now.loading ? " loading" : ""); el.role = "presentation"; el.dataset.id = t.id;
      b.role = "tab"; b.ariaSelected = t === cur; b.tabIndex = t === cur ? 0 : -1; b.textContent = b.title = named(t); b.onclick = () => pick(t);
      x.className = "shut"; x.tabIndex = -1; x.ariaLabel = "Close " + named(t); x.title = "Close tab"; x.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 4 12 12M16 4 4 16"/></svg>'; x.onclick = () => shut(t);
      el.append(b, x); return el;
    }));
    const now = $("tabs").querySelector(".on"); now?.scrollIntoView({ block: "nearest", inline: "nearest" }); if (had) now?.firstChild.focus();
  }
  function pick(t, focus = true) {
    if (t !== cur) {
      cur.draft = typed ? $("address").value : null; cur = t; typed = t.draft != null; closeChrome();
      $("address").value = typed ? t.draft : t.url;
    }
    if (t.url && !t.open) { t.open = true; tell("open", { id: view(t), url: t.url }); }
    render(); pane.place(); if (focus) back();
  }
  // front = false opens it behind the one in use.
  function add(url = "", front = true) {
    const t = { id: ++last, url, title: "", now: {} }; tabs.splice(tabs.indexOf(cur) + 1, 0, t);
    if (front) pick(t); else { t.open = true; tell("open", { id: view(t), url }); render(); }
  }
  // Without tabs there is no pane.
  function shut(t = cur) {
    const i = tabs.indexOf(t); if (i < 0) return; if (tabs.length === 1) return pane.ended();
    if (t.url) closed.push({ url: t.url, i }); tabs.splice(i, 1);
    if (t === cur) pick(tabs[Math.min(i, tabs.length - 1)]); else { render(); pane.place(); }
  }
  function reopen() { const c = closed.pop(); if (!c) return back(); add(c.url); tabs.splice(tabs.indexOf(cur), 1); tabs.splice(Math.min(c.i, tabs.length), 0, cur); render(); }
  const turn = by => pick(tabs[(tabs.indexOf(cur) + by + tabs.length) % tabs.length]);
  // 9 is the last one, as in other browsers.
  const nth = n => { const t = n === 9 ? tabs.at(-1) : tabs[n - 1]; if (t) pick(t); else back(); };
  // What a key does to the tabs, if anything. browser.rs has the same for when the site has the keyboard.
  function tabKey(e) {
    if (e.key === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) return () => turn(e.shiftKey ? -1 : 1);
    if (!e.metaKey || e.ctrlKey || e.altKey) return null; const k = e.key.toLowerCase();
    if (e.shiftKey) return k === "t" ? reopen : k === "[" || k === "{" ? () => turn(-1) : k === "]" || k === "}" ? () => turn(1) : null;
    return k === "t" ? () => add() : k === "w" ? () => shut() : /^[1-9]$/.test(k) ? () => nth(+k) : null;
  }
  $("new").onclick = () => add();
  $("tabs").onkeydown = e => { const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (by && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); pick(tabs[(tabs.indexOf(cur) + by + tabs.length) % tabs.length], false); } };
  $("tabs").onauxclick = e => { const t = e.button === 1 && tabs.find(t => t.id === +e.target.closest(".tab")?.dataset.id); if (t) shut(t); };
  // Dragging a tab along the strip.
  $("tabs").onpointerdown = e => {
    const t = !e.button && !e.target.closest(".shut") && tabs.find(t => t.id === +e.target.closest(".tab")?.dataset.id), strip = $("tabs"); if (!t) return; let moved = false;
    strip.onpointermove = m => {
      if (!moved && Math.abs(m.clientX - e.clientX) < 6) return; if (!moved) { moved = true; strip.setPointerCapture(e.pointerId); }
      const els = [...strip.children], from = tabs.indexOf(t), to = els.findIndex(el => { const r = el.getBoundingClientRect(); return m.clientX >= r.left && m.clientX < r.right; }); if (to < 0 || to === from) return;
      // Past its middle, so that tabs of different widths do not jump back and forth.
      const r = els[to].getBoundingClientRect(), mid = r.left + r.width / 2; if (to > from ? m.clientX < mid : m.clientX > mid) return;
      tabs.splice(from, 1); tabs.splice(to, 0, t); render();
    };
    strip.onpointerup = strip.onpointercancel = () => { strip.onpointermove = strip.onpointerup = strip.onpointercancel = null; if (moved) pick(t); };
  };

  /* keys, while the bar has the keyboard. With the site in use, browser.rs sends Ctrl+A here */

  let prefixed = false, moving = 0;
  function setPrefix(on, text) { clearTimeout(moving); moving = 0; prefixed = on; $("prefix").textContent = on ? text.map(s => s.replaceAll(" ", "\u00a0")).join("  ") : ""; }
  const hint = () => ["Ctrl+A", "| - w browser", "\\ _ terminal", "Cmd+T new tab", "m maps", "S sessions", ...(pane.many() ? ["↑↓←→ go to pane", "⌥↑↓←→ resize", "o next", "z zoom", "b buttons"] : []), "x close"];
  const back = () => step ? (pane.blur(), $("chrome-title").focus()) : cur.url && !cur.now.failed ? tell("focus", { id: view() }) : (pane.blur(), $("address").focus());
  addEventListener("keydown", e => {
    if (e.isComposing || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    const stop = () => { e.preventDefault(); e.stopPropagation(); }, start = e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === "a";
    const win = pane.key(e); if (moving && !/^(go|grow)-/.test(win)) { setPrefix(false); if (!start) back(); }
    if (prefixed) {
      setPrefix(false); if (e.metaKey) return; stop();
      if (win) pane.run(win, true); else { if (e.key.toLowerCase() === "b" && !e.ctrlKey && !e.altKey) pane.toggleBare(); back(); }
      return;
    }
    if (start) { stop(); return setPrefix(true, hint()); }
    if (e.key === "Escape" && document.activeElement === $("address")) { stop(); typed = false; $("address").value = cur.url; if (cur.url) back(); return; }
    const tab = tabKey(e); if (tab) { stop(); return tab(); }
    if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const does = { l: () => $("address").focus(), r: reload, "[": () => $("back").click(), "]": () => $("forward").click() }[e.key];
      if (does) { stop(); does(); }
    }
  }, true);
  addEventListener("pointerdown", () => { setPrefix(false); pane.entered(); }, true);
  addEventListener("focus", () => pane.entered()); addEventListener("blur", () => pane.left());

  /* start */

  new ResizeObserver(() => pane.place()).observe($("view"));
  // Before the window hears of this page, which then gives the keyboard to the site.
  $("address").value = cur.url; pick(cur, false);
  pane.join({
    notice, fillMaps() {}, changed() {}, placed() {}, state, at: () => ({ url: cur.url }), unsent: () => false,
    enter: back, leave() { setPrefix(false); document.activeElement?.blur(); },
    show, chrome: openChrome, prefix: () => setPrefix(true, hint()), address: () => $("address").focus(),
    again() { setPrefix(true, ["↑↓←→ go to pane", "⌥↑↓←→ resize"]); moving = setTimeout(() => { setPrefix(false); if (pane.active()) back(); }, AGAIN); },
    // Where the site goes, if there is one to show.
    tabs: () => tabs.map(t => t.id), tab: () => cur.id,
    newTab: () => add(), openTab: add, closeTab: id => shut(tabs.find(t => t.id === +id)), goTab: id => { const t = tabs.find(t => t.id === +id); if (t) pick(t); }, reopen, next: () => turn(1), previous: () => turn(-1), nth: (_, n) => nth(+n),
    room() { if (!cur.url || cur.now.failed || step) return null; const r = $("view").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; },
  });
})();
