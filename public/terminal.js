// The person's own shell in a pane (see panes.js). The shell runs in the server (shells.rs). This page draws what it
// writes and sends what is typed.
(async () => {
  const $ = id => document.getElementById(id), pane = parent !== window && parent.Panes?.of(window);
  if (!pane) { $("notice").textContent = "A terminal opens in a pane of the Bluetree window."; $("notice").hidden = false; return; }
  const PAGE = "t" + [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");
  const MAC = /Mac/.test(navigator.platform), AGAIN = 700;
  const tone = k => getComputedStyle(document.documentElement).getPropertyValue(k).trim();
  const term = new Terminal({
    fontSize: 13, scrollback: 10000, cursorBlink: true, cursorInactiveStyle: "outline", minimumContrastRatio: 4.5, macOptionClickForcesSelection: true,
    fontFamily: 'ui-monospace,"SF Mono",Menlo,Consolas,"MesloLGS NF","Symbols Nerd Font Mono",monospace',
    linkHandler: { activate: (e, to) => { if (/^https?:/.test(to)) open(to, "_blank", "noopener"); } },
    theme: {
      background: tone("--well"), foreground: tone("--text"), cursor: tone("--lit"), cursorAccent: tone("--dark"), selectionBackground: "#2f7c86", selectionInactiveBackground: "#31464a",
      black: "#2b3a3d", red: tone("--bad"), green: tone("--good"), yellow: "#e6cf86", blue: tone("--path"), magenta: tone("--tree"), cyan: tone("--link"), white: "#cfdad9",
      brightBlack: tone("--edge"), brightRed: "#ffb9b0", brightGreen: "#a9e8bf", brightYellow: "#f3e2a9", brightBlue: "#86d0ef", brightMagenta: "#d0c7f4", brightCyan: "#aee8ed", brightWhite: "#ffffff",
    },
  });

  let id = pane.own.get("term") || "", started = false, over = false, typed = false;
  let noticeTimer; const notice = text => { $("notice").textContent = text; $("notice").hidden = false; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $("notice").hidden = true, 6000); };
  async function api(url, data) {
    const res = await fetch("/api/terminal" + url, data ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : {}), out = await res.json();
    if (!res.ok) throw new Error(out.error); return out;
  }

  /* what is typed, in order and one request at a time */

  let waiting = "", sending = false;
  async function send(data) {
    if (over) { if (/[\r\x03\x04]/.test(data)) pane.ended(); return; }
    waiting += data; typed = true; if (sending) return; sending = true;
    while (waiting && id) {
      const part = waiting.slice(0, 100000); waiting = waiting.slice(part.length);
      try { await api(`/${id}/input`, { data: part }); } catch (e) { waiting = ""; if (!over) notice(e instanceof TypeError ? "Bluetree's server does not answer." : e.message); }
    }
    sending = false;
  }

  /* what the shell writes */

  let got = 0, told = 0, replaying = 0, live = null;       // got = bytes drawn since the page began to watch
  const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const drawn = n => { got += n; if (got - told > 200000) { told = got; api(`/${id}/seen`, { page: PAGE, seen: got }).catch(() => {}); } };
  function take(d) {
    if (d.type === "out") { const b = bytes(d.data); term.write(b, () => drawn(b.length)); look(); }
    // Everything so far. Programs asked the terminal questions in there, which were answered back then.
    if (d.type === "all") {
      const b = bytes(d.data); replaying++; term.write("", () => { term.reset(); got = told = 0; });
      term.write(b, () => { replaying--; drawn(b.length); tellSize(d.cut); }); look();
    }
    if (d.type === "behind") term.write("", () => live?.again());
    if (d.type === "end") term.write("", () => {
      over = true; if (typed) return pane.ended();
      // It ended by itself, and what it wrote may say why.
      term.write("\r\n\x1b[2mThe shell has ended. Press Enter to close this pane.\x1b[0m\r\n");
    });
  }
  term.onData(data => { if (!replaying) send(data); });
  term.onBell(() => {});

  /* its size */

  let sizing = 0, was = "";
  function fit() {
    const box = $("shell"), screen = box.querySelector(".xterm-screen")?.getBoundingClientRect(); if (!screen?.width || !box.clientWidth) return;
    const cols = Math.max(2, Math.floor((box.clientWidth - 12) / (screen.width / term.cols))), rows = Math.max(2, Math.floor(box.clientHeight / (screen.height / term.rows)));
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
  }
  function tellSize(redraw = false) {
    const now = term.cols + "x" + term.rows; if (!id || over || (now === was && !redraw)) return;
    was = now; api(`/${id}/size`, { cols: term.cols, rows: term.rows, redraw }).catch(() => { was = ""; });
  }
  new ResizeObserver(() => { clearTimeout(sizing); sizing = setTimeout(() => { fit(); if (started) tellSize(); }, 40); }).observe($("shell"));

  /* its name: what runs in it, and the folder */

  let looking = 0, title = "";
  term.onTitleChange(t => { title = t.trim(); });
  function look() {
    looking ||= setTimeout(async () => {
      looking = 0; if (over) return;
      try {
        const { folder, home, program } = await api("/" + id); if (!program) title = "";
        if (folder) pane.own.set("folder", folder);
        const parts = (folder && (folder === home || folder.startsWith(home + "/")) ? "~" + folder.slice(home.length) : folder || "").split("/");
        pane.named([program && (title || program), parts.length > 5 ? "…/" + parts.slice(-3).join("/") : parts.join("/")].filter(Boolean).join(" · ") || "Terminal");
      } catch {}
    }, 500);
  }

  /* keys: Ctrl+A makes the next one a command, as on the map */

  let prefixed = false, moving = 0;
  function setPrefix(on, text) { clearTimeout(moving); moving = 0; prefixed = on; $("prefix").textContent = on ? text.map(s => s.replaceAll(" ", "\u00a0")).join("  ") : ""; }
  const hint = () => ["Ctrl+A", "| - terminal", "\\ _ map", ...(pane.browses() ? ["w browser"] : []), ...(pane.many() ? ["↑↓←→ go to pane", "⌥↑↓←→ resize", "o next", "z zoom", "b buttons"] : []), "m maps", "S sessions", "x close", "Ctrl+A to the shell"];
  addEventListener("keydown", e => {
    if (e.isComposing || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
    const stop = () => { e.preventDefault(); e.stopPropagation(); }, start = e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === "a";
    const win = pane.key(e); if (moving && !/^(go|grow)-/.test(win)) setPrefix(false);
    if (prefixed) {
      setPrefix(false); if (e.metaKey) return; stop();
      if (start) send("\x01"); else if (win) pane.run(win, true); else if (e.key.toLowerCase() === "b" && !e.ctrlKey && !e.altKey) pane.toggleBare();
      return;
    }
    if (start) { stop(); return setPrefix(true, hint()); }
    // As in the Mac's own terminal apps.
    if (MAC && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const as = { ArrowLeft: "\x01", ArrowRight: "\x05", Backspace: "\x15" }[e.key];
      if (as) { stop(); send(as); } else if (e.key === "k") { stop(); term.clear(); }
    }
  }, true);
  addEventListener("pointerdown", () => { setPrefix(false); pane.entered(); }, true);
  addEventListener("focus", () => pane.entered()); addEventListener("blur", () => { setPrefix(false); pane.left(); });

  /* start */

  term.open($("shell")); fit();
  pane.join({
    notice, fillMaps() {}, changed() {}, placed() {},
    enter: () => term.focus(), leave: () => term.blur(),
    prefix: () => setPrefix(true, hint()), again() { setPrefix(true, ["↑↓←→ go to pane", "⌥↑↓←→ resize"]); moving = setTimeout(() => setPrefix(false), AGAIN); },
    at: () => ({ terminal: over ? "" : id }),
    // What closing it would end.
    async unsent() { if (over || !id) return false; try { return (await api("/" + id)).program; } catch { return false; } },
  });
  // Without one, or when that one is gone since Bluetree was closed in between, a new shell starts in the same folder.
  async function begin() {
    const from = JSON.parse(pane.own.get("start") || "{}");
    try { ({ id } = await api("", { ...from, folder: pane.own.get("folder"), cols: term.cols, rows: term.rows })); } catch (e) { over = true; term.write(`${e.message}\r\n\x1b[2mPress Enter to close this pane.\x1b[0m\r\n`); return; }
    was = term.cols + "x" + term.rows; pane.own.set("term", id); watch();
  }
  const watch = () => { started = true; live = pane.listen(PAGE, { terminal: id }, take, () => { if (over) return; id = ""; typed = false; term.reset(); begin(); }); };
  if (id) watch(); else begin();
})();
