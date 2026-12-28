// A pane that shows nothing yet, such as in a new session (see panes.js). It becomes what is chosen here.
(() => {
  const $ = id => document.getElementById(id), pane = parent !== window && parent.Panes?.of(window), all = () => [...$("choices").querySelectorAll("button:not([hidden])")];
  let noticeTimer; const notice = text => { $("notice").textContent = text; $("notice").hidden = false; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $("notice").hidden = true, 6000); };
  if (!pane) { $("choices").hidden = true; return notice("This page is a pane of the Bluetree window."); }
  $("choices").querySelector("[data-key=w]").hidden = !pane.browses();

  let busy = false;
  async function choose(key) {
    if (busy) return; if (key !== "n") return pane.become({ m: "map", t: "terminal", w: "browser" }[key]);
    busy = true;
    try {
      const res = await fetch("/api/maps", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), m = await res.json(); if (!res.ok) throw new Error(m.error);
      pane.become("map", m.id);
    } catch (e) { notice(e instanceof TypeError ? "Bluetree's server does not answer." : e.message); }
    busy = false;
  }
  $("choices").onclick = e => { const b = e.target.closest("button"); if (b) choose(b.dataset.key); };

  let prefixed = false, moving = 0;
  function setPrefix(on, text) { clearTimeout(moving); moving = 0; prefixed = on; $("prefix").textContent = on ? text.map(s => s.replaceAll(" ", "\u00a0")).join("  ") : ""; }
  const hint = () => ["Ctrl+A", "| - split", "\\ _ terminal", ...(pane.browses() ? ["w browser"] : []), ...(pane.many() ? ["↑↓←→ go to pane", "⌥↑↓←→ resize", "o next", "z zoom", "b buttons"] : []), "m maps", "S sessions", "x close"];
  addEventListener("keydown", e => {
    if (e.isComposing || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    const stop = () => { e.preventDefault(); e.stopPropagation(); }, key = e.key.toLowerCase(), start = e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && key === "a";
    const win = pane.key(e); if (moving && !/^(go|grow)-/.test(win)) setPrefix(false);
    if (prefixed) { setPrefix(false); if (e.metaKey) return; stop(); if (win) pane.run(win, true); else if (key === "b" && !e.ctrlKey && !e.altKey) pane.toggleBare(); return; }
    if (start) { stop(); return setPrefix(true, hint()); }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const by = { ArrowDown: 1, ArrowUp: -1 }[e.key], list = all();
    if (by) { stop(); list[(Math.max(0, list.indexOf(document.activeElement)) + by + list.length) % list.length].focus(); }
    else if (list.some(b => b.dataset.key === key)) { stop(); choose(key); }
  }, true);
  addEventListener("pointerdown", () => { setPrefix(false); pane.entered(); }, true);
  addEventListener("focus", () => pane.entered()); addEventListener("blur", () => { setPrefix(false); pane.left(); });

  pane.named("Blank");
  pane.join({
    notice, fillMaps() {}, changed() {}, placed() {}, at: () => ({}), unsent: () => false,
    enter() { if (!$("choices").contains(document.activeElement)) all()[0].focus(); }, leave: () => document.activeElement?.blur(),
    prefix: () => setPrefix(true, hint()), again() { setPrefix(true, ["↑↓←→ go to pane", "⌥↑↓←→ resize"]); moving = setTimeout(() => setPrefix(false), 700); },
  });
})();
