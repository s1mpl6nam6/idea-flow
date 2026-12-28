// The window: one or more panes, split as in tmux. Each pane is a frame with the whole page (index.html), so it has its
// own map, view and camera, a terminal (terminal.html), a website (browser.html) or nothing yet (blank.html). Frames never
// move within the document, since that would load them again. They are placed by coordinates instead.
window.Panes = (() => {
  const $ = id => document.getElementById(id);
  const GAP = 6, MIN = { w: 320, h: 260 }, STEP = 40;
  const store = openStore(); let panes = new Map();       // those of the session that is shown: id -> { id, el, frame, name, used, listens, page = what the page in it can do }
  // How the window is divided: the id of a pane, or { way: "|" or "-", at: the share of the first, a, b }.
  let tree, active, zoomed = false, clock = 0;
  const rects = new Map();                                 // id -> where its pane is, also while another is zoomed

  /* what is saved. Every pane has its own copy of these, and the plain name has the latest of any */

  const OWN = new Set(["map", "focus", "focus-turn", "guide", "view"]), own = (id, k) => `pane:${id}:${k}`;
  const PAGES = { map: "/index.html", terminal: "/terminal.html", browser: "/browser.html", blank: "/blank.html" };
  const kindOf = id => { const k = store.get(own(id, "kind")); return Object.hasOwn(PAGES, k || "") ? k : "map"; }, isMap = id => kindOf(id) === "map";
  const browses = !!window.browses;                        // only the window of the desktop app can show websites
  const storeOf = id => ({
    get: k => OWN.has(k) ? store.get(own(id, k)) ?? store.get(k) : store.get(k),
    set(k, v) {
      if (OWN.has(k)) store.set(own(id, k), v);
      store.set(k, v); if (k === "bare") layout(); if (k === "map") shelf.mark();
      if (!OWN.has(k)) for (const p of everyone()) if (p.id !== id) p.page?.changed(k);
    },
  });
  // The sessions: { id, name, tree, active, zoomed, used, panes }. The variables above have the state of `cur`, which its own fields get when it is left.
  let sessions, cur;
  const everyone = () => sessions.flatMap(s => [...s.panes?.values() || []]), anyone = id => everyone().find(p => p.id === id);
  const save = () => { Object.assign(cur, { tree, active, zoomed }); store.set("sessions", JSON.stringify({ on: cur.id, all: sessions.map(({ id, name, tree, active }) => ({ id, name, tree, active })) })); };
  const ids = t => typeof t === "string" ? [t] : [...ids(t.a), ...ids(t.b)];
  const good = t => typeof t === "string" ? /^\d{1,3}$/.test(t) : (t.way === "|" || t.way === "-") && t.at > 0 && t.at < 1 && good(t.a) && good(t.b);
  function savedSessions() {
    try {
      const { on, all } = JSON.parse(store.get("sessions")), every = all.flatMap(s => good(s.tree) ? ids(s.tree) : [""]);
      if (all.length && !every.includes("") && new Set(every).size === every.length) return { on, all: all.map(s => ({ ...s, active: ids(s.tree).includes(s.active) ? s.active : ids(s.tree)[0] })) };
    } catch {}
    return { on: "1", all: [{ id: "1", name: "Main", ...saved() }] };
  }
  // From before there were sessions.
  function saved() {
    try { const s = JSON.parse(store.get("panes")), all = good(s.tree) && ids(s.tree); if (all && new Set(all).size === all.length) return { tree: s.tree, active: all.includes(s.active) ? s.active : all[0] }; } catch {}
    return { tree: "1", active: "1" };
  }

  /* where everything is */

  const edit = (t, id, put) => t === id ? put : typeof t === "string" ? t : { ...t, a: edit(t.a, id, put), b: edit(t.b, id, put) };
  const without = (t, id) => typeof t === "string" ? t : t.a === id ? t.b : t.b === id ? t.a : { ...t, a: without(t.a, id), b: without(t.b, id) };
  // The least room a part of the window needs.
  function needs(t, side) {
    if (typeof t === "string") return MIN[side];
    const a = needs(t.a, side), b = needs(t.b, side); return (t.way === "|") === (side === "w") ? a + GAP + b : Math.max(a, b);
  }
  function place(t, r, dividers) {
    if (typeof t === "string") { rects.set(t, r); return dividers; }
    const across = t.way === "|", side = across ? "w" : "h", start = across ? "x" : "y", size = r[side] - GAP, a = Math.round(size * t.at);
    dividers.push({ t, side, start, size, from: r[start], rect: { ...r, [start]: r[start] + a, [side]: GAP } });
    place(t.a, { ...r, [side]: a }, dividers);
    return place(t.b, { ...r, [start]: r[start] + a + GAP, [side]: size - a }, dividers);
  }
  const put = (el, r) => Object.assign(el.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
  const whole = () => { const x = shelf.room(); return { x, y: 0, w: innerWidth - x, h: innerHeight }; };
  const lines = [];                                        // the divider elements, used again so that one can be held
  function layout() {
    const many = panes.size > 1, list = place(tree, whole(), []);
    const maps = [...panes.keys()].filter(isMap), numbers = [...panes.keys()].sort((a, b) => a - b), session = sessions.length > 1 ? cur.name : "";
    // Without a map in sight only the title bar has buttons.
    document.body.classList.toggle("split", many || !maps.length); document.body.classList.toggle("mapless", !maps.length); document.body.classList.toggle("bare", maps.length > 0 && store.get("bare") === "1");
    // The status of all chats is in the map closest to the bottom left corner.
    const low = id => { const r = rects.get(id); return r.y + r.h; }, corner = zoomed ? active : maps.sort((a, b) => low(b) - low(a) || rects.get(a).x - rects.get(b).x)[0];
    while (lines.length < list.length) lines.push(divider());
    lines.forEach((el, i) => {
      const d = el.now = list[i]; el.hidden = !d || zoomed; if (!d) return;
      put(el, d.rect); el.ariaOrientation = d.side === "w" ? "vertical" : "horizontal"; el.ariaValueNow = Math.round(d.t.at * 100);
    });
    [...panes.values()].forEach(p => {
      const on = p.id === active, r = rects.get(p.id), big = zoomed && on;
      put(p.el, big ? whole() : r);
      p.el.classList.toggle("active", on); p.el.classList.toggle("behind", zoomed && !on);
      p.el.querySelector("[data-run=sessions] b").textContent = session; const zoom = p.el.querySelector("[data-run=zoom]"); zoom.ariaPressed = big;
      const number = numbers.indexOf(p.id) + 1; p.el.querySelector("header>b").textContent = number; p.el.querySelector(".name").textContent = p.name + (big ? ` (zoomed, ${panes.size - 1} more)` : "");
      p.el.ariaLabel = p.frame.title = `Pane ${number}${p.name ? ": " + p.name : ""}`;
      const now = { many, corner: p.id === corner, shown: !zoomed || on, session }, was = JSON.stringify(now);
      if (p.page && p.placed !== was) { p.placed = was; p.page.placed(now); }
    });
    shelf.place(); placeSites();
  }
  addEventListener("resize", layout);

  /* what can be done */

  const say = text => panes.get(active)?.page?.notice(text);
  // The keyboard goes to the page in the pane in use.
  // more = arrow keys may follow, and those must not go into a website.
  function give(more = false) { const p = panes.get(active); if (kindOf(active) !== "browser") blurSite(); p.frame.contentWindow.focus(); if (!(more && kindOf(active) === "browser")) p.page?.enter(); }
  function use(id) {
    if (!panes.has(id)) return;
    panes.get(id).used = ++clock; if (id === active) return;
    panes.get(active)?.page?.leave();
    active = id; zoomed = false; save(); layout();
  }
  // Numbers for new panes: after those there are, so that each keeps its place in the count.
  function unused(many) {
    const had = sessions.flatMap(s => ids(s === cur ? tree : s.tree)); let n = Math.max(...had); if (n + many > 999) n = 0;
    const list = []; while (list.length < many) if (!had.includes(String(++n))) list.push(String(n)); return list;
  }
  const modal = () => !!document.querySelector("dialog[open]");
  // Whether the person agrees to lose something.
  async function sureOf(title, text, does) {
    const box = $("unsent"); if (box.open) return false;
    $("unsent-title").textContent = title; box.querySelector("p").textContent = text; box.querySelector(".send").textContent = does;
    box.returnValue = ""; box.showModal(); placeSites(); await new Promise(r => box.addEventListener("close", r, { once: true })); placeSites();
    return box.returnValue === "close";
  }
  const end = shell => fetch(`/api/terminal/${shell}/close`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", keepalive: true }).catch(() => {});
  // kind = "terminal", "browser" or "map". Without it the new pane is like the one that is split. map = the one to open in it.
  function split(way, id, kind = kindOf(id), url = "", map = "") {
    const side = way === "|" ? "w" : "h"; zoomed = false;
    if (rects.get(id)[side] < MIN[side] * 2 + GAP) { layout(); return say("There is no room to split this pane."); }
    const n = unused(1)[0];
    // The new pane opens on the map, at the chat this one is on, or on the chat of a map that was chosen.
    const like = kind === "browser" && kindOf(id) === "browser", made = String(n), at = panes.get(id).page?.at() || {}, from = storeOf(id);
    for (const [k, v] of Object.entries(map ? { map, focus: "", "focus-turn": "", guide: "", view: "read" } : { map: at.map || from.get("map"), focus: at.focus || from.get("focus"), "focus-turn": at.turn ?? from.get("focus-turn"), guide: "", view: "map" })) store.set(own(made, k), v ?? "");
    // A shell starts in the folder of the terminal, chat or map it is split from.
    for (const [k, v] of Object.entries({ kind, url: url || (like ? at.url || "" : ""), tabs: "", term: "", folder: "", start: JSON.stringify(at.terminal ? { like: at.terminal, map: from.get("map") } : map ? { map } : { map: at.map, turn: at.turn }) })) store.set(own(made, k), v);
    tree = edit(tree, id, { way, at: 0.5, a: id, b: made });
    add(made); use(made);
  }
  const clean = id => { for (const k of ["term", "url", "tabs", "folder", "start", "name", "guide"]) store.set(own(id, k), ""); store.set(own(id, "kind"), "map"); };
  // What the person chose in a blank pane.
  function become(id, kind, map) {
    const p = panes.get(id); if (!p) return; const from = map || store.get("map") || "";
    for (const [k, v] of Object.entries({ kind, name: "", map: from, focus: map ? "" : store.get("focus") || "", "focus-turn": map ? "" : store.get("focus-turn") || "", view: map ? "read" : "map", start: JSON.stringify({ map: from }) })) store.set(own(id, k), v);
    if (p.listens) forget(p.listens);
    p.page = p.listens = null; p.name = ""; p.chosen = true; fill(p); layout();
  }
  // sure = do not ask. The last pane ends its session, as in tmux. In the only session, it makes room for a map.
  async function close(id, sure = false) {
    if (!panes.has(id)) return closeAway(id);
    if (panes.size < 2 && sessions.length > 1) return endSession(cur, sure);
    if (panes.size < 2 && isMap(id)) return say("This is the only pane.");
    const p = panes.get(id), lost = !sure && await p.page?.unsent(); if (!panes.has(id)) return;
    if (lost) {
      const ask = kindOf(id) === "terminal" ? ["Close this terminal?", `${lost} is still running in it. Closing the terminal ends that.`, "Close terminal"]
        : ["Close this pane?", "It has something you wrote and did not send or save. Closing the pane discards that. The chats stay.", "Close pane"];
      if (!await sureOf(...ask) || !panes.has(id)) return;
    }
    if (p.listens) forget(p.listens);
    if (!isMap(id)) {
      const shell = store.get(own(id, "term")); clean(id);
      if (shell && !sure) end(shell);
      if (panes.size < 2) { p.page = p.listens = null; p.name = ""; fill(p); return layout(); }
    }
    panes.delete(id); rects.delete(id); p.el.remove(); tree = without(tree, id);
    if (id === active) { active = null; use([...panes.values()].sort((a, b) => b.used - a.used)[0].id); }
    if (panes.size < 2) zoomed = false;
    save(); layout();
  }
  // The pane on that side, and of several the one used last. At the edge of the window it goes on at the other side, as in tmux.
  function beside(way) {
    const a = rects.get(active), across = way === "left" || way === "right", sign = way === "left" || way === "up" ? -1 : 1;
    const [s, w, t, h] = across ? ["x", "w", "y", "h"] : ["y", "h", "x", "w"];
    const list = [...panes.values()].filter(p => p.id !== active).map(p => ({ p, r: rects.get(p.id) })).filter(({ r }) => r[t] < a[t] + a[h] && r[t] + r[h] > a[t]);
    const far = ({ r }) => sign > 0 ? r[s] - a[s] - a[w] : a[s] - r[s] - r[w], ahead = list.filter(o => far(o) >= 0);
    return (ahead.length ? ahead : list).sort((x, y) => far(x) - far(y) || y.p.used - x.p.used)[0]?.p.id;
  }
  function setSplit(d, a) {                                // a = how much room the first part gets
    const low = needs(d.t.a, d.side), high = d.size - needs(d.t.b, d.side); if (low > high) return;
    d.t.at = Math.min(high, Math.max(low, a)) / d.size; layout(); save();
  }
  function grow(way) {
    if (zoomed) return;
    const side = way === "left" || way === "right" ? "w" : "h", sign = way === "left" || way === "up" ? -1 : 1;
    const near = lines.map(l => l.now).filter(d => d && d.side === side && ids(d.t).includes(active)); if (!near.length) return;
    // The innermost divider after the pane, or else the one before it.
    const d = near.findLast(d => ids(d.t.a).includes(active)) || near.at(-1); setSplit(d, d.size * d.t.at + sign * STEP);
  }
  // Every command, from the keyboard, the buttons and the menus of the desktop app.
  const KEYS = { "|": "right", "-": "down", "\\": "other-right", _: "other-down", x: "close", z: "zoom", o: "next", m: "maps", S: "sessions", "$": "session-rename", "(": "session-previous", ")": "session-next", ...(browses && { w: "browser" }) };
  // What a key after Ctrl+A does to the window, if anything.
  function key(e) {
    if (e.metaKey) return null;
    const way = /^Arrow/.test(e.key) && e.key.slice(5).toLowerCase();
    // With Shift the arrows move through the tree of a map. Without it they do too while there is only one pane.
    if (way) return e.ctrlKey || e.shiftKey || panes.size < 2 ? null : (e.altKey ? "grow-" : "go-") + way;
    const k = e.shiftKey && e.key.toLowerCase() === "s" ? "S" : e.key.toLowerCase(); return /[|\\_$()-]/.test(k) || !(e.ctrlKey || e.altKey) ? Object.hasOwn(KEYS, k) && KEYS[k] : null;
  }
  // Which way to split a pane if nobody said: along its longer side.
  function longer(id) { const r = rects.get(id), fits = side => r[side] >= MIN[side] * 2 + GAP; return r.w > r.h * 1.4 && fits("w") || !fits("h") ? "right" : "down"; }
  async function run(what, byKey = false, id = active) {
    if (modal()) return;
    if (what === "sessions" || what === "session-rename") return showSessions(what !== "sessions");
    if (what === "maps") { const from = fromList; fromList = false; return shelf.toggle(byKey && !from); }
    if (what === "session-next" || what === "session-previous") { if (sessions.length < 2) say("This is the only session."); return goTo(nextTo(what === "session-next" ? 1 : -1)); }
    const [does, way] = what.split("-"), moves = does === "go" || does === "grow";
    if (Object.hasOwn(PAGES, does)) {
      if (does === "browser" && !browses) { say("Websites open in panes in the desktop app."); return give(); }
      split((way || longer(id)) === "right" ? "|" : "-", id, does);
    }
    else if (does === "other") return run((kindOf(id) === "terminal" ? "map" : "terminal") + (way ? "-" + way : ""), byKey, id);
    else if (does === "right" || does === "down") split(does === "right" ? "|" : "-", id);
    else if (does === "close") await close(id);
    else if (does === "zoom") { if (panes.size > 1) { const to = !(zoomed && id === active); use(id); zoomed = to; layout(); } else say("This is the only pane."); }
    else if (does === "next") { const all = ids(tree); use(all[(all.indexOf(active) + 1) % all.length]); }
    else if (does === "go") { const to = beside(way); if (to) use(to); }
    else if (does === "grow") grow(way);
    const more = byKey && moves && panes.size > 1; give(more);
    if (more) panes.get(active).page?.again();
  }

  /* moving things with the pointer */

  function hold(el, e, move, done) {
    e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add("held"); document.body.classList.add("held"); document.body.style.cursor = getComputedStyle(el).cursor;
    const end = ok => { el.onpointermove = el.onpointerup = el.onpointercancel = null; el.classList.remove("held"); document.body.classList.remove("held"); document.body.style.cursor = ""; done?.(ok); give(); };
    el.onpointermove = move; el.onpointerup = () => end(true); el.onpointercancel = () => end(false);
  }
  function divider() {
    const el = document.createElement("div"); el.className = "divider"; el.role = "separator"; el.tabIndex = 0; el.ariaLabel = "Size of the panes";
    el.onpointerdown = e => {
      if (e.button) return;
      const at = e => e[el.now.start === "x" ? "clientX" : "clientY"], off = at(e) - el.now.rect[el.now.start]; let due = 0, to = null;
      const apply = () => { cancelAnimationFrame(due); if (to !== null) setSplit(el.now, to); to = null; };
      // At most once per frame, as every page beside it is laid out again.
      hold(el, e, e => { to = at(e) - off - el.now.from; cancelAnimationFrame(due); due = requestAnimationFrame(apply); }, apply);
    };
    el.ondblclick = () => setSplit(el.now, el.now.size / 2);
    el.onkeydown = e => {
      const sign = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (sign && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setSplit(el.now, el.now.size * el.now.t.at + sign * STEP); }
    };
    $("panes").append(el); return el;
  }
  // Dragging a title bar: onto the edge of another pane puts it there, onto the middle swaps the two.
  function target(e, id) {
    const p = [...panes.keys()].find(k => { const r = rects.get(k); return k !== id && e.clientX >= r.x && e.clientX < r.x + r.w && e.clientY >= r.y && e.clientY < r.y + r.h; }); if (!p) return null;
    const r = rects.get(p), x = (e.clientX - r.x) / r.w, y = (e.clientY - r.y) / r.h;
    const [near, edge] = [[x, "left"], [1 - x, "right"], [y, "top"], [1 - y, "bottom"]].sort((a, b) => a[0] - b[0])[0];
    if (near > 0.28) return { p, rect: r };
    const w = r.w / 2, h = r.h / 2;
    return { p, edge, rect: { left: { ...r, w }, right: { ...r, x: r.x + w, w }, top: { ...r, h }, bottom: { ...r, y: r.y + h, h } }[edge] };
  }
  let dragging = false;                                    // websites would cover where the pane can go
  function drag(p, bar, e) {
    let to = null, moved = false; const from = [e.clientX, e.clientY];
    hold(bar, e, e => {
      if (!moved && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 6) return;
      moved = true; if (!dragging) { dragging = true; placeSites(); } to = zoomed ? null : target(e, p.id); $("drop").hidden = !to; if (to) put($("drop"), to.rect);
    }, ok => {
      $("drop").hidden = true; dragging = false; if (!ok || !to) return placeSites();
      if (!to.edge) tree = edit(edit(edit(tree, p.id, "?"), to.p, p.id), "?", to.p);
      else { const first = to.edge === "left" || to.edge === "top"; tree = edit(without(tree, p.id), to.p, { way: to.edge === "left" || to.edge === "right" ? "|" : "-", at: 0.5, a: first ? p.id : to.p, b: first ? to.p : p.id }); }
      save(); layout();
    });
  }

  /* a pane */

  const button = (what, name, key, path) => `<button class="tool" data-run="${what}" aria-label="${name}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg><span class="tip" aria-hidden="true">${name}<kbd>Ctrl+A, ${key}</kbd></span></button>`;
  const SITE = button("browser", "Open a browser", "W", "M2.5 10a7.5 7.5 0 1 0 15 0a7.5 7.5 0 1 0-15 0M2.5 10h15M10 2.5c-5 5-5 10 0 15M10 2.5c5 5 5 10 0 15");
  const other = kind => (kind === "browser" || !browses ? "" : SITE) + (kind === "browser" ? button("map", "Open a map", "", "M3 3.5h6v4H3zM11 12.5h6v4h-6zM6 7.5v7h5").replace(/<kbd>.*?<\/kbd>/, "") : "") + (kind === "terminal" ? button("map", "Open a map", "\\ or _", "M3 3.5h6v4H3zM11 12.5h6v4h-6zM6 7.5v7h5") : button("terminal", "Open a terminal", "\\ or _", "M2.5 3.5h15v13h-15zM5.5 7l3 3-3 3M10.5 13h4"));
  const LIST = "M2.5 3.5h15v13h-15zM7.5 3.5v13";
  const SESSIONS = "M2.5 6.5h12v10h-12zM5.5 6.5v-3h12v10h-3M8.5 6.5v10";
  const BUTTONS = button("maps", "Maps", "M", LIST) + button("right", "Split side by side", "|", "M2.5 3.5h15v13h-15zM10 3.5v13") + button("down", "Split stacked", "-", "M2.5 3.5h15v13h-15zM2.5 10h15")
    + button("sessions", "Sessions", "Shift+S", SESSIONS).replace("</svg>", "</svg><b></b>") + button("zoom", "Zoom", "Z", "M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5l-5 5M3.5 16.5l5-5") + button("close", "Close pane", "X", "M4.5 4.5l11 11M15.5 4.5l-11 11");
  function add(id) {
    const el = document.createElement("section"), p = { id, el, s: cur, name: "", used: ++clock, page: null }; el.className = "pane";
    el.innerHTML = `<header><b></b><span class="name"></span><div></div></header><iframe allow="clipboard-read; clipboard-write; fullscreen"></iframe>`;
    p.frame = el.querySelector("iframe"); panes.set(id, p);
    const bar = el.querySelector("header");
    bar.onpointerdown = e => { if (e.button || e.target.closest("button")) return; use(id); drag(p, bar, e); };
    bar.ondblclick = e => { if (!e.target.closest("button")) run("zoom", false, id); };
    bar.onclick = e => { const b = e.target.closest("button"); if (b) run(b.dataset.run, false, id); };
    $("panes").append(el); fill(p); return p;
  }
  function fill(p) {
    const kind = kindOf(p.id); p.el.querySelector("header>div").innerHTML = other(kind) + BUTTONS;
    p.frame.src = PAGES[kind];
  }
  // What the page in a frame gets to talk to the window with.
  function of(win) {
    const p = everyone().find(p => p.frame.contentWindow === win); if (!p) return null;
    if (p.listens) forget(p.listens);                      // the frame was loaded again
    p.page = p.placed = null; const { id } = p;
    return {
      id, native, post, browses: () => browses, blur: blurSite, place: placeSites, store: storeOf(id), own: { get: k => store.get(own(id, k)), set: (k, v) => store.set(own(id, k), v) }, run, key, active: () => active === id, many: () => p.s.panes.size > 1, shown: () => panes.has(id) && (!zoomed || active === id), become: (kind, map) => become(id, kind, map),
      startsOn: () => p.s.panes.size > 1 || sessions.length > 1 || p.chosen ? store.get(own(id, "view")) : "read",
      join(page) { p.page = page; layout(); if (id === active) give(); },
      named(name) { if (p.name !== name) { p.name = name; store.set(own(id, "name"), name); layout(); } },
      tell(what, data) { for (const o of everyone()) if (o !== p && what === "maps") o.page?.fillMaps(data); if (what === "maps") shelf.take(data); },
      entered() { shelf.away(); fromList = false; use(id); },
      // The keyboard may have gone into a drawing or page inside another pane, which does not tell us.
      left() { setTimeout(() => { const o = [...panes.values()].find(o => o.frame === document.activeElement); if (o && o.id !== active) use(o.id); }); },
      // what = { map } or { terminal }, with an id
      listen(page, what, take, gone) { p.listens = page; return listen(page, what, take, gone); },
      ended() { close(id, true).then(() => give()); },
      toggleBare() { store.set("bare", store.get("bare") === "1" ? "" : "1"); for (const o of everyone()) o.page?.changed("bare"); layout(); },
    };
  }

  /* sessions, as in tmux: each has its own panes, which go on while another one is shown */

  // Makes the panes of a session the ones in the window. The others stay as they are, out of sight.
  function goTo(s) {
    if (s === cur) return give();
    blurSite(); panes.get(active)?.page?.leave(); Object.assign(cur, { tree, active, zoomed });
    for (const p of panes.values()) { p.el.classList.add("behind"); p.placed = null; p.page?.placed({ many: false, corner: false, shown: false, session: "" }); }
    cur = s; s.used = ++clock; ({ tree, active, zoomed = false } = s); panes = s.panes ||= new Map();
    // After a start, the panes of a session are made when it is first gone to.
    if (!panes.size) for (const id of ids(tree)) add(id);
    panes.get(active).used = ++clock; save(); layout(); give();
  }
  function newSession(name) {
    const id = unused(1)[0]; clean(id); store.set(own(id, "kind"), "blank");
    const s = { id: String(Math.max(0, ...sessions.map(s => +s.id)) + 1), name, tree: id, active: id }; sessions.push(s); goTo(s);
  }
  const nextTo = by => sessions[(sessions.indexOf(cur) + by + sessions.length) % sessions.length];
  const sessionNamed = name => sessions.find(s => s.name.toLowerCase() === name.trim().toLowerCase());
  // What ending a session would lose, as a sentence.
  async function loses(s) {
    const all = ids(s === cur ? tree : s.tree), shells = all.filter(id => kindOf(id) === "terminal").map(id => store.get(own(id, "term"))).filter(Boolean);
    const runs = (await Promise.all(shells.map(k => fetch("/api/terminal/" + k).then(r => r.ok ? r.json() : {}).then(o => o.program, () => null)))).filter(Boolean);
    const unsent = (await Promise.all(all.filter(isMap).map(id => s.panes?.get(id)?.page?.unsent()))).some(Boolean);
    return [runs.length && `${runs.join(", ")} ${runs.length > 1 ? "are" : "is"} still running in it.`, unsent && "It has something you wrote and did not send or save."].filter(Boolean).join(" ");
  }
  // false = the person wants to keep it
  async function endSession(s, sure = false) {
    if (sessions.length < 2) return false;
    const lost = !sure && await loses(s); if (lost && !await sureOf(`End “${s.name}”?`, `${lost} Ending the session ends that too. The chats stay.`, "End session")) return false;
    if (!sessions.includes(s) || sessions.length < 2) return false;
    if (s === cur) goTo(sessions.filter(o => o !== s).sort((a, b) => (b.used || 0) - (a.used || 0))[0]);
    sessions.splice(sessions.indexOf(s), 1);
    for (const id of ids(s.tree)) {
      const p = s.panes?.get(id), shell = store.get(own(id, "term")); if (p?.listens) forget(p.listens);
      p?.el.remove(); rects.delete(id); if (shell) end(shell); clean(id);
    }
    save(); layout(); return true;
  }
  // A pane of a session that is not shown is over, since its shell ended.
  function closeAway(id) {
    const s = sessions.find(s => s.panes?.has(id)); if (!s) return; if (s.panes.size < 2) return endSession(s, true);
    const p = s.panes.get(id); if (p.listens) forget(p.listens);
    p.el.remove(); s.panes.delete(id); rects.delete(id); clean(id); s.tree = without(s.tree, id); s.zoomed = false; if (s.active === id) s.active = ids(s.tree)[0]; save();
  }

  /* the dialog with the sessions */

  let renaming = null;
  const MARK = { map: "M-6-5h5v3.4h-5zM1 1.6h5V5H1zM-3.5-1.6v5H1", terminal: "M-5-4l4 4-4 4M1 4.5h5", browser: "M-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0M-6 0H6M0-6c-3.6 4-3.6 8 0 12M0-6c3.6 4 3.6 8 0 12", blank: "" };
  function picture(t) {
    const out = [], draw = (t, x, y, w, h) => {
      if (typeof t !== "string") { const a = t.way === "|" ? (w - 2) * t.at : (h - 2) * t.at; if (t.way === "|") { draw(t.a, x, y, a, h); draw(t.b, x + a + 2, y, w - a - 2, h); } else { draw(t.a, x, y, w, a); draw(t.b, x, y + a + 2, w, h - a - 2); } return; }
      const size = Math.min(1, (w - 5) / 13, (h - 5) / 13); out.push(`<rect x="${x}" y="${y}" width="${Math.max(1, w)}" height="${Math.max(1, h)}"/>` + (size > .4 ? `<path transform="translate(${x + w / 2} ${y + h / 2}) scale(${size})" d="${MARK[kindOf(t)]}"/>` : ""));
    };
    draw(t, .5, .5, 71, 43); return `<svg viewBox="0 0 72 44" aria-hidden="true">${out.join("")}</svg>`;
  }
  const make = (tag, props = {}, ...kids) => { const el = Object.assign(document.createElement(tag), props); el.append(...kids); return el; };
  const icon = (name, path, onclick) => { const b = make("button", { type: "button", className: "act", ariaLabel: name, title: name, onclick }); b.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg>`; return b; };
  const rows = () => [...$("session-list").querySelectorAll(".to")], shut = () => $("sessions").close();
  function drawSessions() {
    $("session-list").replaceChildren(...sessions.map((s, i) => {
      const here = s === cur, t = here ? tree : s.tree;
      if (renaming?.s === s) {
        const field = make("input", { value: s.name, maxLength: 60, ariaLabel: "New name of the session", autocomplete: "off", spellcheck: false }), leave = renaming.leave;
        const done = keep => {
          if (renaming?.s !== s) return; renaming = null; const to = field.value.trim();
          if (keep && to && (sessionNamed(to) || s) === s) { s.name = to; save(); layout(); }
          if (leave) return shut(); drawSessions(); rows()[i]?.focus();
        };
        field.onkeydown = e => { if (e.isComposing) return; if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(e.key === "Enter"); } }; field.onblur = () => done(true);
        return make("li", {}, field);
      }
      const go = make("button", { type: "button", className: "to", onclick() { shut(); goTo(s); } }); go.innerHTML = picture(t); if (here) go.setAttribute("aria-current", "true");
      const has = ids(t).map(id => store.get(own(id, "name")) || { map: "Map", terminal: "Terminal", browser: "Browser", blank: "Blank" }[kindOf(id)]).join(", ");
      go.append(make("span", {}, make("b", { textContent: s.name }), make("small", { textContent: has, title: has })), ...(i < 9 ? [make("kbd", { textContent: i + 1 })] : []));
      const li = make("li", { className: here ? "on" : "" }, go, icon(`Rename ${s.name}`, "M3.5 16.5l1-4 8.5-8.5 3 3-8.5 8.5zM11 6l3 3", () => rename(s)));
      if (sessions.length > 1) {
        const drop = icon(`End ${s.name}`, "M4.5 4.5l11 11M15.5 4.5l-11 11", async () => {
          if (drop.classList.contains("sure")) { drop.onblur = null; await endSession(s); drawSessions(); return (rows()[Math.min(i, sessions.length - 1)] || $("session-name")).focus(); }
          drop.classList.add("sure"); drop.textContent = "End?"; drop.ariaLabel = `End ${s.name}? Press again to end it.`; drop.focus(); drop.onblur = () => drawSessions();
        });
        li.append(drop);
      }
      return li;
    }));
    wording();
  }
  function rename(s, leave = false) { renaming = { s, leave }; drawSessions(); const f = $("session-list").querySelector("input"); f.focus(); f.select(); }
  const wording = () => $("session-make").textContent = sessionNamed($("session-name").value) ? "Go to" : "Create";
  function showSessions(naming = false) {
    renaming = null; $("session-name").value = ""; drawSessions(); blurSite(); $("sessions").showModal(); placeSites();
    if (naming) rename(cur, true); else $("session-list").querySelector("[aria-current]").focus();
  }
  $("session-form").onsubmit = e => { e.preventDefault(); const name = $("session-name").value.trim(), had = sessionNamed(name); if (!name) return; shut(); had ? goTo(had) : newSession(name); };
  $("session-name").oninput = wording; $("session-close").onclick = shut;
  $("sessions").addEventListener("close", () => { placeSites(); give(); });
  $("sessions").onclick = e => { if (e.target === $("sessions")) shut(); };   // beside the dialog, since its padding is on what is in it
  $("sessions").onkeydown = e => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const all = rows(), by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (by && !e.target.closest("li input")) {
      e.preventDefault(); const at = all.indexOf(e.target.closest("li")?.querySelector(".to")); (at + by < 0 ? $("session-name") : all[Math.min(all.length - 1, at + by)])?.focus();
    } else if (!e.target.matches("input") && /^[1-9]$/.test(e.key) && sessions[e.key - 1]) { e.preventDefault(); shut(); goTo(sessions[e.key - 1]); }
    else if (!e.target.matches("input") && e.key.toLowerCase() === "c") { e.preventDefault(); $("session-name").focus(); }
  };

  /* websites: the desktop app shows them over their panes, and does what is asked here one after another */

  let queue = Promise.resolve(), placedAt = "", placing = false, inSite = false;   // inSite = a website may have the keyboard
  async function post(ask) {
    const res = await fetch("/api/browser", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ask) }), out = await res.json();
    if (!res.ok) throw new Error(out.error); return out;
  }
  function native(ask) {
    if (ask.do === "focus" && ask.id.split(".")[0] !== active) return Promise.resolve();   // such as one in another session
    if (ask.do === "focus") inSite = true;
    // A new one is hidden until it is told where it goes.
    const done = queue.then(async () => { const out = await post(ask); if (ask.do === "open" || ask.do === "go") { placedAt = ""; await placeNow(); } return out; });
    queue = done.catch(() => {}); return done;
  }
  function blurSite() { if (inSite) { inSite = false; native({ do: "blur" }).catch(() => {}); } }
  async function placeNow() {
    // Also those of sessions that are not shown, which stay open.
    const views = sessions.flatMap(s => ids(s === cur ? tree : s.tree)).filter(id => kindOf(id) === "browser").flatMap(id => {
      const p = anyone(id) || { id }, here = panes.has(id), room = here && p.page?.room?.(), f = here && p.frame.getBoundingClientRect(), shown = !!room && !dragging && !modal() && !shelf.covers() && (!zoomed || p.id === active);
      // While the page of the pane loads, its tabs are the ones it kept. One that is left out here is closed.
      const tabs = p.page?.tabs?.() || (() => { try { return JSON.parse(store.get(own(p.id, "tabs"))).all.map(t => t.id); } catch { return [1]; } })();
      return tabs.map(t => ({ id: `${p.id}.${t}`, shown: shown && t === p.page.tab(), ...(shown && t === p.page.tab() && { x: f.x + room.x, y: f.y + room.y, w: room.w, h: room.h }) }));
    }), now = JSON.stringify(views);
    if (now === placedAt) return;
    placedAt = now; try { await post({ do: "place", views }); } catch { placedAt = ""; }
  }
  // Once per round, as the size can change with every move of the pointer.
  function placeSites() {
    if (!browses || placing) return; placing = true;
    queue = queue.then(() => { placing = false; return placeNow(); });
  }
  if (browses) setInterval(async () => {
    const sites = everyone().filter(p => p.page?.state); if (!sites.length) return;   // also while other windows cover this one, to keep the addresses
    try { const { views } = await native({ do: "state" }); for (const s of views) { const [id, tab] = s.id.split("."); anyone(id)?.page?.state?.(tab, s); } } catch {}
  }, 400);
  // What the desktop app tells: a click into a website, Ctrl+A or Cmd+L while one has the keyboard.
  // Also what happens to its tabs. more = which one, for "nth".
  function fromNative(what, view, more) {
    const [id, tab] = view.split("."), p = panes.get(id); if (!p?.page) return;
    p.frame.contentWindow.focus(); use(id); inSite = what === "entered"; if (what !== "entered") p.page[what]?.(tab, more);
  }

  // A web view is named after its pane and its tab, such as 2.3.
  const pageOf = view => anyone(view.split(".")[0])?.page;

  /* live updates: one connection for all panes, since a browser keeps only about six open to one address */

  const WINDOW = "w" + [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");
  const heard = new Map(), due = new Set();                // page -> { what, take, gone, on }, and the pages whose map or terminal the server has yet to be told
  let source = null, up = false, asking = false, wired = new Set();
  function hear(page) {
    if (!source || wired.has(page)) return; wired.add(page);
    source.addEventListener(page, e => {
      const h = heard.get(page), d = JSON.parse(e.data); if (!h) return;
      if (d.type === "map") h.on = d.map.id === h.what.map; if (d.type === "all") h.on = d.id === h.what.terminal;
      if (h.on) h.take(d);                                 // until then it is still about the one before
    });
  }
  function connect() {
    source = new EventSource("/api/window/" + WINDOW); wired = new Set();
    source.onopen = () => { up = true; shelf.load(); for (const page of heard.keys()) due.add(page); ask(); };
    source.onerror = () => { up = false; if (source.readyState === EventSource.CLOSED) setTimeout(connect, 2000); };
    source.addEventListener("maps", e => { const list = JSON.parse(e.data); shelf.take(list); for (const p of everyone()) p.page?.fillMaps(list); });
    for (const page of heard.keys()) hear(page);
  }
  async function ask() {
    if (asking || !up) return; asking = true;
    await null;                                            // a page that changes maps stops and starts at once
    while (up && due.size) {
      const [page] = due, h = heard.get(page); due.delete(page);
      const code = await fetch("/api/window/" + WINDOW, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ page, ...h?.what }) }).then(r => r.status, () => 0);
      if (code === 404 && h && heard.get(page) === h) h.gone();
    }
    asking = false;
  }
  function listen(page, what, take, gone) {
    const h = { what, take, gone, on: false }; heard.set(page, h); hear(page);
    due.add(page); if (!source) connect(); ask();
    return { again() { if (heard.get(page) === h) { due.add(page); ask(); } }, close() { if (heard.get(page) === h) forget(page); } };
  }
  function forget(page) { heard.delete(page); due.add(page); ask(); }

  /* the list of maps beside the panes, see shelf.js */

  let fromList = false;                                    // the keyboard was in the list when Ctrl+A was pressed
  // The pane that maps open in: the one in use, or else the map used last.
  const mapPane = () => isMap(active) ? active : [...panes.values()].filter(p => isMap(p.id)).sort((a, b) => b.used - a.used)[0]?.id;
  // stay = the keyboard stays where it is
  function openMap(map, beside, stay) {
    const to = mapPane(), had = document.activeElement;
    if (!beside && kindOf(active) === "blank") become(active, "map", map);
    else if (!beside && to) { use(to); const p = panes.get(to); if (p.page) p.page.open(map, stay); else storeOf(to).set("map", map); }
    else split(longer(active) === "right" ? "|" : "-", active, "map", "", map);
    if (stay) had?.focus(); else give();
  }
  const shelf = openShelf({
    store, layout, give, sure: sureOf, open: openMap, least: () => needs(tree, "w"),
    current: () => { const id = mapPane(); return id && storeOf(id).get("map"); },
    searches: () => !!mapPane(), search(text) { use(mapPane()); give(); panes.get(active).page?.search(text); },
  });

  /* start */

  // The keyboard can be on a title bar or a divider. Ctrl+A works there too.
  addEventListener("keydown", e => {
    if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === "a" && !modal()) { e.preventDefault(); const from = shelf.has(document.activeElement); give(); fromList = from; panes.get(active).page?.prefix(); }
  });
  { const { on, all } = savedSessions(); sessions = all; cur = all.find(s => s.id === on) || all[0]; cur.panes = panes; cur.used = ++clock; ({ tree, active } = cur); }
  // The frames ask for their pane as they load, so all of them have to be known by then.
  queueMicrotask(() => { for (const id of ids(tree)) add(id); panes.get(active).used = ++clock; layout(); if (!source) connect(); });
  return { of, run, native: fromNative, openTab: (view, url, front) => pageOf(view)?.openTab?.(url, front), show: (view, url) => pageOf(view)?.show?.(url), notice: (view, text) => pageOf(view)?.notice(text) };
})();
