// Runs prompts through the Claude Code CLI.
//
// An engine gives run(), which starts a prompt and puts a job in `running`, and catalog(), which tells what there is to choose from.
// A job has asks (what it waits for the person to answer) with showAsks() and answer(), subs (its agents), stop(turn id) and kill().
// One that can start agents also has message() and stopAgent(). What is the same for every engine, such as which turns came
// before, shared context and where a chat works, is in server.js.
const Sessions = require("../sessions.js"), Trees = require("../worktrees.js");
const fs = require("node:fs"), path = require("node:path");
const { spawn } = require("node:child_process"), { randomUUID } = require("node:crypto");

const CLAUDE = process.env.CLAUDE_BIN || "claude";
const WEB = "WebSearch,WebFetch", READ = "Read,Glob,Grep," + WEB;
const TOOLS = {
  full: [],                                        // everything Claude Code is set up with here, MCP servers included
  read: ["--tools", READ, "--allowedTools", WEB, "--strict-mcp-config"],
  none: ["--tools", "", "--strict-mcp-config"],
};

module.exports = app => {
const { extra, SKIP, IMPORTS, SHELF, Files, running, save, tell, readLines, newsFor, folderOf, placeOf, samePlace, importOf, keepShown, keepPictures, keepArtifact } = app;

function childEnv(key) {
  const env = { ...process.env };
  // With these set, Claude Code would bill an API account in place of the signed-in plan. So only a chat that is meant to gets a key.
  delete env.GUIDE_OPENAI_API_KEY;
  delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; if (key) env.ANTHROPIC_API_KEY = key;
  return env;
}

const PROTOCOL = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio"];

// blocks = what goes along before the prompt: files, shared context, notes. dirs = folders outside its own that it may read.
function run({ m, node, turn, base, prompt, blocks, dirs, instructions }) {
  const [, via, name] = /^(claude-api:)?(.*)$/.exec(turn.model), key = via ? app.keyOf("anthropic") : null;   // via = billed to an API key, and so are its agents
  const argv = [...PROTOCOL, "--include-partial-messages", "--forward-subagent-text", "--model", name, "--permission-mode", turn.mode || "default",
    ...(dirs.length ? ["--add-dir", ...dirs] : []), "--append-system-prompt", instructions, ...TOOLS[turn.toolset || "full"]];
  if (turn.agent) argv.push("--agent", turn.agent);
  if (turn.effort) argv.push("--effort", turn.effort);
  if (SKIP) argv.push("--allow-dangerously-skip-permissions");
  // Claude Code reuses the instructions a chat began with, so a change of agent needs them written afresh from there on.
  turn.rewrite = !!base && (!!base.rewrite || (base.agent || "") !== (turn.agent || ""));
  if (turn.rewrite) argv.push("--system-prompt-snapshot", "off");
  let cutFile = null;
  if (base && !base.session && base.file) {
    if (!fs.existsSync(path.join(IMPORTS, base.file))) { base.file = null; return app.run(m, node, turn); }
  } else if (base && !base.session) {
    // Give Claude the imported chat exactly as it stood at the end of that turn, tool results included.
    try {
      const lines = fs.readFileSync(importOf(m), "utf8").split("\n").slice(0, base.cut);
      cutFile = path.join(IMPORTS, `cut-${turn.id}.jsonl`); fs.writeFileSync(cutFile, lines.join("\n") + "\n");
    } catch { base.cut = null; return app.run(m, node, turn); }
  }
  if (base) argv.push("--resume", cutFile || base.session || path.join(IMPORTS, base.file), "--fork-session");
  const child = spawn(CLAUDE, [...argv, ...extra], { cwd: turn.began, env: childEnv(key), windowsHide: true });
  const send = o => { if (child.stdin.writable) child.stdin.write(JSON.stringify(o) + "\n"); };
  const job = { stopped: false, asks: new Map(), subs: new Map(), idle: false };   // subs = agents by task id
  running.set(turn.id, job);
  save(m); tell(m, { type: "turn", node: node.id, turn });

  let problem = "", session = null, result = null, over = false;
  const add = text => { turn.reply += text; tell(m, { type: "delta", node: node.id, turn: turn.id, text }); };
  const ended = (st, b, at) => { Sessions.outcome(st, b); keepPictures(m, st); if (st.shows) { keepArtifact(m, st, st.shows, at.turn.place.folder); delete st.shows; } };
  const begun = (b, at) => { const st = Sessions.step(b, at.turn.place.folder); if (b.name === "Artifact") st.shows = b.input?.file_path; at.turn.tools.push(st); tellTool(st, at); return st; };
  const main = { node, turn }, tellTool = (tool, at = main) => tell(m, { type: "tool", node: at.node.id, turn: at.turn.id, tool });
  // Claude can change where it works in the middle of a prompt, by entering a worktree or switching branches.
  const follow = (at, folder = at.turn.place.folder) => {
    const now = placeOf(m, fs.existsSync(folder) ? folder : at.turn.began); if (samePlace(now, at.turn.place)) return;
    if (now.tree && now.tree !== at.turn.place.tree) Trees.hide(now.folder).catch(e => console.error("Could not hide worktrees from git: " + e.message));
    at.turn.place = now; save(m, true); tell(m, { type: "place", node: at.node.id, turn: at.turn.id, place: now });
  };
  const movedTo = (st, e) => { const key = st && !st.error && { EnterWorktree: "worktreePath", ExitWorktree: "restoredCwd" }[st.name]; return (key && e.tool_use_result?.[key]) || undefined; };
  job.showAsks = ({ node, turn }) => { turn.asks = [...job.asks.values()].filter(a => a.at.turn === turn).map(a => a.shown); tell(m, { type: "asks", node: node.id, turn: turn.id, asks: turn.asks }); };

  const already = turn.spent, calls = new Map(); let calling = null, model = null;   // trying again adds to what was used before
  const count = (at, all, id, u, before) => {
    Sessions.call(all, id, u); const c = all.get(id), t = at.turn; if (!c) return;
    t.tokens = c.fresh + c.read + c.write + c.out; t.spent = { ...Sessions.spent(all, before), ...(t.spent?.cost != null ? { cost: t.spent.cost } : {}) };
    tell(m, { type: "spent", node: at.node.id, turn: t.id, tokens: t.tokens, window: t.window, spent: t.spent });
  };

  /* agents that Claude starts: each is shown as a chat of its own */
  const working = () => [...job.subs.values()].filter(s => s.turn.status === "running");
  // The chat is over when Claude has answered and no agent is still at work. After an agent ends Claude gets another go,
  // so wait a little for that before closing.
  let closing = 0;
  const settle = wait => { clearTimeout(closing); if (job.idle && (!working().length || job.stopped)) closing = setTimeout(() => { if (job.idle) child.stdin.end(); }, wait); };
  const newTurn = (s, prompt, more) => {
    s.calls = new Map();
    s.turn = { id: randomUUID(), prompt, quote: null, reply: "", model: turn.model, mode: turn.mode, agent: s.node.sub.type === "general-purpose" ? "" : s.node.sub.type,
      effort: turn.effort, toolset: turn.toolset, at: Date.now(), status: "running", error: null, session: null, tools: [], asks: [], rewrite: true, knows: s.turn?.knows, by: more ? undefined : "claude", ...more };
    const from = s.node.turns.at(-1) || m.nodes.flatMap(n => n.turns).find(t => t.id === s.node.from) || turn;
    s.turn.place = s.turn.before = { ...from.place }; s.turn.began = from.place.folder;
    s.turn.color = s.node.turns.at(-1)?.color || null; s.turn.box = (s.node.turns.at(-1) || m.nodes.flatMap(n => n.turns).find(t => t.id === s.node.from))?.box || null; s.node.turns.push(s.turn); running.set(s.turn.id, job); save(m);
  };
  const subStarted = e => {
    let s = job.subs.get(e.task_id);
    const above = job.subs.get(e.parent_task_id) || main;
    if (!s) {
      // The same agent, woken again later in this chat. If the person took it somewhere else since, it gets a new card.
      const known = m.nodes.find(n => n.sub?.task === e.task_id && n.parent === above.node.id && !n.turns.some(t => t.session) && n.turns.at(-1).status !== "running");
      s = { node: known || { id: "n" + randomUUID(), parent: above.node.id, from: above.turn.id, turns: [], sub: { task: e.task_id, tool: e.tool_use_id, type: e.subagent_type || "", title: e.description || "" } } };
      if (!known) { m.nodes.push(s.node); tell(m, { type: "node", node: s.node }); }
      job.subs.set(e.task_id, s);
      s.turn = s.node.turns.at(-1);
    }
    if (s.turn?.status === "running") return;
    if (s.turn?.sent && !s.turn.reply && !s.turn.tools.length) { s.turn.status = "running"; s.turn.sent = "passed"; s.turn.error = null; running.set(s.turn.id, job); }
    else newTurn(s, e.prompt || e.description || "Carry on");
    tell(m, { type: "turn", node: s.node.id, turn: s.turn });
  };
  const transcript = s => session && Sessions.agents(session, s.node.sub.task)[0]?.lines;
  // An agent can be given a worktree of its own from the start, which only its transcript tells.
  const locate = s => {
    const folder = JSON.parse(transcript(s)?.findLast(l => JSON.parse(l).cwd) || "{}").cwd;
    const at = folder && Trees.where(folder); if (at?.repo && at.repo === Trees.where(folderOf(m)).repo && at.root !== Trees.where(s.turn.place.folder).root) follow(s, folder);
    s.located = true;
  };
  const copy = s => {
    const lines = transcript(s); if (!lines?.length || s.turn.session) return;
    s.turn.file = `sub-${s.turn.id}.jsonl`; fs.writeFileSync(path.join(IMPORTS, s.turn.file), lines.join("\n") + "\n");
  };
  const subEnded = (s, status, summary) => {
    if (s.turn.status !== "running") return;
    const t = s.turn;
    t.status = status === "completed" ? "done" : status === "failed" ? "failed" : "stopped";
    if (t.status === "failed") t.error = summary || "The agent stopped because of an error.";
    if (t.sent === "waiting") { t.sent = "failed"; t.status = "stopped"; t.knows = null; t.told = undefined; }
    else if (!t.reply && t.status === "done") t.reply = summary || "";
    for (const [id, a] of job.asks) if (a.at.turn === t) job.asks.delete(id);
    t.asks = []; t.unseen = t.status !== "stopped"; running.delete(t.id);
    try { locate(s); } catch {}
    if (!fs.existsSync(s.turn.place.folder)) s.turn.place = placeOf(m, fs.existsSync(s.turn.began) ? s.turn.began : folderOf(m));   // its own worktree was cleaned up
    follow(s);
    try { copy(s); } catch {}
    if (s.calls?.size) try { Sessions.recount(s.calls, transcript(s) || []); t.spent = Sessions.spent(s.calls); } catch {}
    keepShown(m, s.node, t); save(m); tell(m, { type: "turn", node: s.node.id, turn: t });
    settle(8000);
  };
  // Claude Code has no direct line to an agent at work, so the chat that started it is asked to pass the message on.
  job.message = (node, prompt, files) => {
    const [task, s] = [...job.subs].find(([, s]) => s.node === node), was = s.turn;
    was.status = "done"; running.delete(was.id); tell(m, { type: "turn", node: node.id, turn: was });
    const { note, ...fresh } = newsFor(m, was, was.knows, list => Files.given(SHELF, list, true).notes); fresh.knows.files = was.knows?.files || [];   // it only gets the paths
    newTurn(s, prompt, { sent: "waiting", model: was.model, files, ...fresh }); tell(m, { type: "turn", node: node.id, turn: s.turn });
    // An agent that Claude is waiting for has to move to the background first, or Claude cannot read this until it ends.
    if (node.sub.tool) send({ type: "control_request", request_id: "back" + s.turn.id, request: { subtype: "background_tasks", tool_use_id: node.sub.tool } });
    job.idle = false; clearTimeout(closing);
    send({ type: "user", message: { role: "user", content: `I have a message for the agent "${node.sub.title}" (agent id ${task}). Pass it on word for word with SendMessage, then carry on as before.\n\n<message>\n${prompt}${files.length ? "\n\nAttached files:\n" + files.map(f => "- " + Files.find(m.id, f.id)?.file).join("\n") : ""}${note ? "\n\n" + note : ""}\n</message>` } });
  };
  job.stopAgent = node => { for (const [task, s] of job.subs) if (s.node === node) send({ type: "control_request", request_id: "end" + s.turn.id, request: { subtype: "stop_task", task_id: task } }); };
  const fromAgent = e => {
    const s = job.subs.get(e.agent_id) || [...job.subs.values()].find(s => s.node.sub.tool === e.parent_tool_use_id);
    const content = e.message?.content; if (!s || !Array.isArray(content)) return;
    const t = s.turn;
    if (e.type === "assistant") {
      if (e.message.usage && s.calls) count(s, s.calls, e.message.id, e.message.usage);
      const model = Sessions.alias(e.message.model); if (model) t.model = (via || "") + model;
    }
    for (const b of content) {
      if (e.type === "assistant" && b.type === "text" && b.text.trim()) {
        const text = (t.reply ? "\n\n" : "") + b.text.trim(); t.reply += text; tell(m, { type: "delta", node: s.node.id, turn: t.id, text }); keepShown(m, s.node, t);
      }
      if (b.type === "tool_use") begun(b, s);
      const st = b.type === "tool_result" && s.node.turns.flatMap(t => t.tools).find(x => x.id === b.tool_use_id);
      if (st) { ended(st, b, s); tellTool(st, { node: s.node, turn: s.node.turns.find(t => t.tools.includes(st)) }); }
      if (b.type === "tool_result") { if (!s.located) try { locate(s); } catch {} follow(s, movedTo(st, e)); }
    }
  };

  const onEvent = e => {
    if (e.type === "rate_limit_event") {
      const w = e.rate_limit_info?.unifiedWindows;
      if (w && !via) app.setUsage("claude", { hours: w.five_hour?.utilization, week: w.seven_day?.utilization });
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") {
      const q = e.request, st = Sessions.step({ name: q.tool_name, input: q.input }, (job.subs.get(q.agent_id) || main).turn.place.folder);
      // Offers such as "always allow this command", exactly as Claude Code words them.
      const offers = (q.permission_suggestions || []).filter(o => o.type === "addRules" || (o.type === "setMode" && o.mode === "acceptEdits"));
      const shown = { ...st, id: e.request_id, about: q.description || st.about, why: q.decision_reason || "",
        offers: offers.map(o => o.type === "setMode" ? { mode: o.mode } : { rules: o.rules.map(x => x.ruleContent ? `${x.toolName}(${x.ruleContent})` : x.toolName), where: o.destination }) };
      if (q.tool_name === "AskUserQuestion") shown.questions = q.input.questions;
      if (q.tool_name === "ExitPlanMode") shown.plan = q.input.plan || "";
      const at = job.subs.get(q.agent_id) || main;
      job.asks.set(e.request_id, { shown, offers, input: q.input, at: { node: at.node, turn: at.turn } }); return job.showAsks(at);
    }
    if (e.type === "control_request") return send({ type: "control_response", response: { subtype: "error", request_id: e.request_id, error: "Not supported here" } });
    if (e.type === "control_cancel_request") { const a = job.asks.get(e.request_id); job.asks.delete(e.request_id); return a && job.showAsks(a.at); }
    if (e.type === "system" && e.subtype === "task_started" && e.task_type === "local_agent" && !e.ambient && !e.skip_transcript) return subStarted(e);
    if (e.type === "system" && e.subtype === "task_notification" && job.subs.has(e.task_id)) return subEnded(job.subs.get(e.task_id), e.status, e.summary);
    if (e.parent_tool_use_id) return fromAgent(e);
    if (e.type === "assistant" || e.type === "stream_event") { job.idle = false; clearTimeout(closing); }
    if (e.type === "system" && e.subtype === "init") {
      session = e.session_id;
      app.own(session);
    }
    if (e.type === "system" && e.subtype === "compact_boundary") { turn.compacted = true; turn.knows = null; }   // the summary may have lost the shared context
    if (e.type === "stream_event") {
      const ev = e.event;
      if (ev.type === "message_start" && ev.message?.usage) { model = ev.message.model; count(main, calls, calling = ev.message.id, ev.message.usage, already); }
      if (ev.type === "message_delta" && ev.usage && calling) count(main, calls, calling, ev.usage, already);
      if (ev.type === "content_block_start" && ev.content_block.type === "text" && turn.reply) add("\n\n");
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") add(ev.delta.text);
    }
    if (e.type === "assistant") {
      const u = e.message.usage;
      if (u) count(main, calls, e.message.id, u, already);
      for (const b of e.message.content) if (b.type === "tool_use") { const st = begun(b, main); if (b.name === "SendMessage") st.to = b.input?.to; } else if (b.type === "text") keepShown(m, node, turn);
    }
    if (e.type === "user" && Array.isArray(e.message?.content)) for (const b of e.message.content) {
      const st = b.type === "tool_result" && turn.tools.find(t => t.id === b.tool_use_id);
      if (!st) continue;
      ended(st, b, main); tellTool(st);
      follow(main, movedTo(st, e));
      const s = st.to && !st.error && job.subs.get(st.to);
      if (s && s.turn.sent === "waiting") { s.turn.sent = "passed"; tell(m, { type: "turn", node: s.node.id, turn: s.turn }); }
    }
    if (e.type === "result") {
      // The total Claude Code gives includes the chat it resumed, so only what is new since its last result is added.
      const since = Object.values(e.model_usage_since_last_result || {}), size = (e.modelUsage?.[model] || Object.values(e.modelUsage || {})[0])?.contextWindow;
      if (size) turn.window = size;
      if (turn.spent && since.length) turn.spent.cost = (turn.spent.cost || 0) + since.reduce((s, x) => s + (x.costUSD || 0), 0);
      if (turn.spent) tell(m, { type: "spent", node: node.id, turn: turn.id, tokens: turn.tokens, window: turn.window, spent: turn.spent });
      result = e; job.idle = true; settle(0); }
  };
  readLines(child.stdout, l => { let e; try { e = JSON.parse(l); } catch { problem += l + "\n"; return; } onEvent(e); });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", d => problem = (problem + d).slice(-4000));
  child.stdin.on("error", () => {});
  send({ type: "control_request", request_id: "start", request: { subtype: "initialize" } });
  send({ type: "user", message: { role: "user", content: blocks.length ? [...blocks, { type: "text", text: prompt }] : prompt } });

  // The person's answer to something Claude is waiting on: { allow, answers, offer, edits, message }. Gives the permission mode it changed to, if it did.
  job.answer = (ask, a) => {
    let out;
    if (a.allow) {
      out = { behavior: "allow", updatedInput: a.answers ? { ...ask.input, answers: a.answers } : ask.input };
      if (a.offer) out.updatedPermissions = [a.offer];
      if (ask.shown.plan != null) out.updatedPermissions = [{ type: "setMode", mode: a.edits ? "acceptEdits" : "default", destination: "session" }];
    } else out = { behavior: "deny", message: a.message || "The person said no to this." };
    send({ type: "control_response", response: { subtype: "success", request_id: ask.shown.id, response: out } });
    return out.updatedPermissions?.find(p => p.type === "setMode")?.mode;
  };
  // Asks Claude to stop, as Esc does in the terminal, and only kills it if that does not work.
  job.stop = turnId => {
    const agent = [...job.subs.values()].find(s => s.turn.id === turnId);
    if (agent) return job.stopAgent(agent.node);
    if (job.stopped) return child.kill();
    job.stopped = true; for (const s of job.subs.values()) if (s.turn.status === "running") job.stopAgent(s.node);
    if (job.idle) child.stdin.end();                 // it has answered and was only waiting for its agents
    else send({ type: "control_request", request_id: "stop", request: { subtype: "interrupt" } });
    setTimeout(() => child.kill(), 5000).unref();
  };
  job.kill = () => child.kill();

  const finish = failure => {
    if (over) return; over = true; clearTimeout(closing);
    for (const s of job.subs.values()) { if (s.turn.status === "running") subEnded(s, "stopped"); else if (s.turn === s.node.turns.at(-1)) try { copy(s); } catch {} }
    clearTimeout(closing);
    running.delete(turn.id); turn.asks = []; follow(main);
    if (cutFile) fs.rmSync(cutFile, { force: true });
    const why = failure || problem.trim() || result?.errors?.join("\n") || (result?.is_error ? result.result : "") || "";
    if (!job.stopped && base && !turn.reply && /No conversation found/i.test(why)) {
      for (const n of m.nodes) for (const t of n.turns) if (t.session === base.session) t.session = null;
      return app.run(m, node, turn);                     // session file is gone: go again from the saved text
    }
    if (!job.stopped && cutFile && !turn.reply && !result) { base.cut = null; return app.run(m, node, turn); }
    if (result && !result.is_error) {
      turn.status = "done"; turn.session = session;
      if (!turn.reply) turn.reply = result.result || (turn.compacted ? "The chat so far was summarised to free up context." : "");
    } else if (job.stopped) { turn.status = "stopped"; turn.session = result ? session : null; }   // a clean stop keeps its context
    else { turn.status = "failed"; turn.error = why || "Claude Code stopped without an answer."; }
    turn.spent ??= null; turn.unseen = turn.status !== "stopped"; keepShown(m, node, turn);
    save(m); tell(m, { type: "turn", node: node.id, turn });
  };
  child.on("error", e => finish(e.code === "ENOENT"
    ? `Could not find "${CLAUDE}". Install Claude Code and run "claude" once to sign in, or set CLAUDE_BIN to its full path.` : e.message));
  child.on("close", () => finish());
}

/* ---------- what is available in a folder ---------- */

// Starts Claude Code without a prompt (which uses no tokens) and asks for its agents, commands, models and MCP servers.
const catalogs = new Map();
function catalog(folder, fresh) {
  const known = catalogs.get(folder);
  if (known && !fresh && Date.now() - known.at < 300000) return known.wait;
  const wait = new Promise((resolve, reject) => {
    const child = spawn(CLAUDE, [...PROTOCOL, ...extra], { cwd: folder, env: childEnv(), windowsHide: true });
    const send = o => { if (child.stdin.writable) child.stdin.write(JSON.stringify(o) + "\n"); };
    let info = null, servers = [], asked = 0, problem = "";
    const done = () => { child.kill(); info ? resolve({ ...info, servers }) : reject(app.refused(502, problem.trim() || "Claude Code did not answer.")); };
    const limit = setTimeout(done, 20000);
    child.stdin.on("error", () => {});
    child.stderr.on("data", d => problem = (problem + d).slice(-2000));
    readLines(child.stdout, l => {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.type !== "control_response") return;
      const r = e.response.response || {};
      if (e.response.request_id === "start") {
        const pick = (list, ...keys) => (list || []).map(x => Object.fromEntries(keys.map(k => [k, x[k]])));
        info = { folder, models: pick(r.models, "value", "displayName", "description", "supportedEffortLevels"),
          agents: pick(r.agents, "name", "description"), commands: pick(r.commands, "name", "description", "argumentHint") };
      } else servers = (r.mcpServers || []).map(x => ({ name: x.name, status: x.status, tools: x.tools?.length || 0, error: x.error }));
      if (info && asked && !servers.some(x => x.status === "pending")) return done();
      setTimeout(() => send({ type: "control_request", request_id: "mcp" + asked++, request: { subtype: "mcp_status" } }), asked ? 600 : 0);
    });
    child.on("error", e => { problem = e.code === "ENOENT" ? `Could not find "${CLAUDE}".` : e.message; clearTimeout(limit); done(); });
    child.on("close", () => { clearTimeout(limit); done(); });
    send({ type: "control_request", request_id: "start", request: { subtype: "initialize" } });
  });
  catalogs.set(folder, { at: Date.now(), wait });
  wait.catch(() => catalogs.delete(folder));
  return wait;
}

// How much of the plan is used. Asking uses no tokens. Nothing is reported for an account without a plan, or if Claude Code is too old to say.
function usage() {
  return new Promise(resolve => {
    const child = spawn(CLAUDE, [...PROTOCOL, "--tools", "", "--strict-mcp-config", ...extra], { cwd: app.DATA, env: childEnv(), windowsHide: true });
    const send = (request_id, subtype) => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ type: "control_request", request_id, request: { subtype } }) + "\n"); };
    const done = () => { clearTimeout(limit); child.kill(); resolve(); }, limit = setTimeout(done, 20000);
    child.stdin.on("error", () => {}); child.on("error", done); child.on("close", done);
    readLines(child.stdout, l => {
      let e; try { e = JSON.parse(l); } catch { return; } if (e.type !== "control_response") return;
      if (e.response.request_id === "start") return send("usage", "get_usage");
      const r = e.response.response?.rate_limits, part = w => w?.utilization == null ? null : w.utilization / 100;
      if (r?.five_hour || r?.seven_day) app.setUsage("claude", { hours: part(r.five_hour), week: part(r.seven_day) });
      done();
    });
    send("start", "initialize");
  });
}

return { name: "Claude Code", usage, bin: CLAUDE, env: () => childEnv(), toolsets: Object.keys(TOOLS), run, catalog };
};
