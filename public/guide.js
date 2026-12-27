// The panel for talking to the guide, which sees every chat. What it can do is in guide.js on the server.
const Guide = (() => {
  const $ = id => document.getElementById(id), { esc } = Text, WIDTH = 380;
  const EXAMPLES = ["Take me to where I learned about ", "Put all chats about  in a box", "What have I been working on lately?", "What is left on my to-do lists?", "Which worktrees are not merged yet?"];
  const DID = { box_turns: "Boxed prompts in", usage: "Checked chat usage", outline: "Looked at the tree", search: "Searched for", notes: "Looked at the notes", contexts: "Looked at the shared context", read: "Read", go: "Went to", box: "Put chats in the box", unbox: "Took chats out of a box", change_box: "Changed the box", color_cards: "Colored",
    worktrees: "Checked the worktrees", changes: "Looked at the changes", find_files: "Looked for files", read_file: "Read the file" };
  let turns = [], app = null;                          // app = { api, notice, page, at, store, models, resized }
  const panel = $("guide"), log = $("guide-log"), form = panel.querySelector("form"), input = form.querySelector("textarea"), model = form.querySelector("select"), send = form.querySelector(".send");
  const isOpen = () => !panel.hidden, wide = () => innerWidth > 1000, busy = () => turns.at(-1)?.status === "running";
  const act = (what, data = {}) => app.api("guide/" + what, data).then(() => true, e => { app.notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); return false; });

  function open(on) {
    if (on === isOpen()) { if (on) input.focus(); return; }
    panel.hidden = !on; document.body.classList.toggle("guided", on); $("to-guide").setAttribute("aria-expanded", on); app.store.set("guide", on ? "1" : "");
    if (on) { loadModels(); if (!turns.length) draw(); log.scrollTop = 1e9; input.focus({ preventScroll: true }); } else $("to-guide").focus({ preventScroll: true });
    app.resized();
  }
  function fill(el, t) {
    el.innerHTML = `<div class="said"><div class="words"></div></div><p class="did"></p><div class="reply"></div><p class="wait"></p><p class="oops"></p><button class="link undo">Undo changes</button>`;
    const f = s => el.querySelector(s), run = t.status === "running";
    f(".words").textContent = t.prompt;
    f(".did").innerHTML = t.tools.map(x => `<span>${esc(DID[x.name] || x.name)}${x.about ? ` <b>${esc(x.about)}</b>` : ""}</span>`).join("");
    Text.render(f(".reply"), t.reply, { files: {}, url: () => "", busy: run });
    const wait = run ? (t.reply ? "Working…" : "Thinking…") : t.status === "stopped" ? "Stopped" : t.undone ? "The changes were undone." : "";
    f(".wait").innerHTML = `<span>${esc(wait)}</span>`; f(".wait").hidden = !wait; f(".wait").classList.toggle("on", run);
    f(".oops").textContent = t.error || ""; f(".oops").hidden = !t.error; f(".undo").hidden = !t.undo || run;
  }
  function show(t) {
    const low = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    let el = log.querySelector(`[data-id="${t.id}"]`); if (!el) { log.querySelector(".hint")?.remove(); el = document.createElement("div"); el.className = "exchange"; el.dataset.id = t.id; log.append(el); }
    fill(el, t); if (low) log.scrollTop = 1e9; button();
  }
  function button() { send.textContent = busy() ? "Stop" : "Send"; $("guide-clear").hidden = !turns.length; }
  function draw() {
    log.replaceChildren(); turns.forEach(show); button();
    if (!turns.length) { log.innerHTML = `<div class="hint"><p>I can see every chat on every map. I can find one and take you there, or sort chats into boxes. I can read your notes and to-do lists. I can also tell what is not merged yet and look something up in the project's files.</p>${EXAMPLES.map((x, i) => `<button class="plain" data-i="${i}">${esc(x.trim().replace("about  in", "about … in").replace(/about$/, "about …"))}</button>`).join("")}</div>`; }
    log.scrollTop = 1e9;
  }
  let timer = 0;
  const on = {
    guide(e) { if (JSON.stringify(turns) !== JSON.stringify(e.turns)) { turns = e.turns; draw(); } },
    guideTurn({ turn }) { const i = turns.findIndex(t => t.id === turn.id); i < 0 ? turns.push(turn) : turns[i] = turn; show(turn); },
    guideDelta({ turn, text }) { const t = turns.find(t => t.id === turn); if (!t) return; t.reply += text; timer ||= setTimeout(() => { timer = 0; const now = turns.at(-1); if (now) show(now); }, 100); },
  };

  form.onsubmit = async e => {
    e.preventDefault(); if (busy()) return act("stop");
    const prompt = input.value.trim(); if (!prompt || send.disabled) return;
    send.disabled = true; const ok = await act("ask", { prompt, page: app.page, model: model.value, ...app.at() }); send.disabled = false;
    if (ok && input.value.trim() === prompt) input.value = "";
  };
  input.onkeydown = e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!busy()) form.requestSubmit(); } };
  model.onchange = () => app.store.set("guide-model", model.value);

  function selectModel(value) {
    model.querySelector("[data-unlisted]")?.remove();
    if (/^(ollama|openai|codex|codex-api):/.test(value) && !Array.from(model.options).some(o => o.value === value)) {
      const [provider, ...name] = value.split(":");
      const option = new Option(({ ollama: "Ollama", openai: "OpenAI", codex: "Codex", "codex-api": "OpenAI, API key" }[provider]) + " · " + name.join(":"), value);
      option.dataset.unlisted = "";
      model.append(option);
    }
    model.value = value;
    if (!model.value) model.value = "sonnet";
  }

  let providerModels = [];
  function refreshModels() {
    if (!app) return;
    const selected = app.store.get("guide-model") || model.value;
    for (const group of model.querySelectorAll("optgroup")) group.remove();
    for (const [label, choices] of [...(app.codexModels?.() || []), ...providerModels]) {
      if (!choices.length) continue;
      const group = document.createElement("optgroup");
      group.label = label;
      for (const [id, name] of choices) group.append(new Option(name, id));
      model.append(group);
    }
    selectModel(selected);
  }

  async function loadModels() {
    refreshModels();
    const { ollama, openai } = await app.api("guide/models").catch(() => ({}));
    if (!ollama || !openai) return;
    providerModels = [["Ollama", ollama.map(name => ["ollama:" + name, name])],
      ["OpenAI, direct API", openai.map(name => ["openai:" + name, name])]];
    refreshModels();
  }
  log.onclick = e => {
    const hint = e.target.closest(".hint button"), link = e.target.closest(".reply a"), undo = e.target.closest(".undo");
    if (hint) { const s = EXAMPLES[hint.dataset.i], at = s.indexOf("about ") + 6; input.value = s; input.focus(); if (at > 5) input.setSelectionRange(at, at); }
    else if (undo) { undo.disabled = true; act("undo", { turn: undo.closest(".exchange").dataset.id }).then(ok => { if (!ok) undo.disabled = false; }); }
    else if (link?.getAttribute("href").startsWith("#go-")) { e.preventDefault(); act("go", { id: link.getAttribute("href").slice(4), page: app.page }); }
  };
  $("guide-clear").onclick = () => act("clear"); $("guide-close").onclick = () => open(false); $("to-guide").onclick = () => open(!isOpen());

  return { on, open, refreshModels, isOpen, covers: () => isOpen() && !wide(), width: () => isOpen() && wide() ? WIDTH : 0, holds: el => panel.contains(el),
    start(with_) {
      app = with_; $("to-guide").hidden = false;
      model.innerHTML = app.models.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join(""); selectModel(app.store.get("guide-model") || "sonnet");
      loadModels();
      draw(); if (app.store.get("guide") && wide()) { panel.hidden = false; document.body.classList.add("guided"); $("to-guide").setAttribute("aria-expanded", true); }
    } };
})();
