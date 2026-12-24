// Runs prompts through OpenAI's Codex, with the ChatGPT plan it is signed in to or with an OpenAI API key.
// What an engine gives is described in claude.js.
//
// It talks to `codex app-server`: one line of JSON per message, over stdin and stdout. A chat is a "thread" that Codex saves.
// turn.session = the thread a reply is in, turn.upto = Codex's id of that turn. The next prompt in the same chat goes on in
// that thread. A branch, or a prompt after a try that failed, copies the thread up to that turn first (thread/fork).
const Sessions = require("../sessions.js"), Commands = require("../commands.js");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { spawn, execFile } = require("node:child_process");

const KEY = "BLUETREE_OPENAI_KEY", OPENAI = process.env.OPENAI_API_URL || "https://api.openai.com/v1";
const PLACES = ["codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/Applications/Codex.app/Contents/Resources/codex", path.join(os.homedir(), "Applications/Codex.app/Contents/Resources/codex")];

// Dollars per million tokens: new input, from cache, written to cache, output. Above LONG tokens of input a call costs more.
// From https://developers.openai.com/api/docs/pricing, December 2026. A model that is not listed is shown without a price.
const LONG = 272000, PRICES = {
  "gpt-6.3-astra": [[8, 0.4, 10, 40], [16, 0.8, 20, 60]], "gpt-6.2-astra": [[8, 0.4, 10, 40], [16, 0.8, 20, 60]],
  "gpt-6.2-sol": [[2, 0.1, 2.5, 10], [4, 0.2, 5, 15]], "gpt-6.1-sol": [[2, 0.1, 2.5, 10], [4, 0.2, 5, 15]],
  "gpt-6.1-terra": [[1, 0.05, 1.25, 5], [2, 0.1, 2.5, 7.5]], "gpt-6-astra": [[10, 1, 12.5, 50], [20, 2, 25, 75]],
  "gpt-6-sol": [[2, 0.2, 2.5, 10], [4, 0.4, 5, 15]], "gpt-6-luna": [[0.1, 0.01, 0.125, 0.5], [0.2, 0.02, 0.25, 0.75]],
  "gpt-5.6-sol": [[5, 0.5, 6.25, 30], [10, 1, 12.5, 45]], "gpt-5.6-terra": [[2, 0.2, 2.5, 12], [4, 0.4, 5, 18]],
  "gpt-5.6-luna": [[0.2, 0.02, 0.25, 1.2], [0.4, 0.04, 0.5, 1.8]],
};
const split = u => { const read = u.cachedInputTokens || 0, write = u.cacheWriteInputTokens || 0; return { fresh: Math.max(0, (u.inputTokens || 0) - read - write), read, write, out: u.outputTokens || 0 }; };
function priceOf(model, u) {
  const p = PRICES[model]?.[u.inputTokens > LONG ? 1 : 0], s = split(u);
  return p ? (s.fresh * p[0] + s.read * p[1] + s.write * p[2] + s.out * p[3]) / 1e6 : null;
}

// The nearest thing Codex has to each permission mode: when it asks, what it may write, and who answers.
const WRITE = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, LOOK = { type: "readOnly", networkAccess: false };
const RIGHTS = {
  default: ["on-request", LOOK, "user"], acceptEdits: ["on-request", WRITE, "user"], plan: ["on-request", LOOK, "user"],
  auto: ["on-request", WRITE, "auto_review"], bypassPermissions: ["never", { type: "dangerFullAccess" }, "user"],
};
const cut = (s, n) => s.length > n ? s.slice(0, n) + "\n…" : s, flat = s => String(s || "").replace(/\s+/g, " ").trim().slice(0, 160);
// Codex reports commands wrapped in a shell: /bin/zsh -lc "..."
const bare = c => { const x = /^\S*sh -l?c (["'])([\s\S]*)\1$/.exec(c || ""); return !x ? c || "" : x[1] === '"' ? x[2].replace(/\\(["\\$`])/g, "$1") : x[2].replace(/'\\''/g, "'"); };

const label = rule => { const s = flat(/sh$/.test(rule[0]) && /^-l?c$/.test(rule[1]) ? rule[2] : rule.join(" ")); return s.length > 60 ? s.slice(0, 59) + "…" : s; };

module.exports = app => {
const { Files, running, save, tell, readLines, placeOf, samePlace, keepShown, keepPictures, keepArtifact, keyOf } = app;

function childEnv(key) {
  const env = { ...process.env, PATH: [process.env.PATH, path.dirname(process.execPath)].filter(Boolean).join(path.delimiter) };
  // With these set, Codex could bill an API account in place of the signed-in plan.
  delete env.OPENAI_API_KEY; delete env.CODEX_API_KEY; delete env[KEY]; if (key) env[KEY] = key;
  return env;
}

// Codex can be installed twice, by itself and inside its app. The newest one knows the most models.
let found = null;
const newer = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
function binary() {
  if (process.env.CODEX_BIN) return Promise.resolve(process.env.CODEX_BIN);
  return found ||= Promise.all(PLACES.map(bin => new Promise(r => execFile(bin, ["--version"], { env: childEnv(), timeout: 10000 }, (e, out) => {
    const v = /(\d+)\.(\d+)\.(\d+)/.exec(out || ""); r(!e && v ? { bin, v: v.slice(1).map(Number) } : null);
  })))).then(all => { const best = all.filter(Boolean).sort((a, b) => newer(b.v, a.v))[0]; if (!best) found = null; return best?.bin || null; });
}

// Starts Codex and shakes hands. `heard` gets everything it says on its own, `gone` is called once when it has ended.
async function open({ cwd, key, heard, gone }) {
  const bin = await binary(); if (!bin) throw new Error("Codex was not found. Install it with \"npm install -g @openai/codex\" and run \"codex login\", or set CODEX_BIN to its full path.");
  const child = spawn(bin, ["app-server"], { cwd, env: childEnv(key), windowsHide: true }), waits = new Map(); let n = 0, problem = "", over = false;
  const send = o => { if (child.stdin.writable) child.stdin.write(JSON.stringify(o) + "\n"); };
  const end = why => { if (over) return; over = true; const e = new Error(why || problem.trim().split("\n").at(-1) || "Codex stopped without an answer."); for (const w of waits.values()) w[1](e); waits.clear(); gone?.(e.message); };
  readLines(child.stdout, l => {
    let e; try { e = JSON.parse(l); } catch { return; }
    if (e.method) return heard?.(e);
    const w = waits.get(e.id); waits.delete(e.id); if (w) e.error ? w[1](new Error(e.error.message || "Codex refused.")) : w[0](e.result);
  });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", d => problem = (problem + d).slice(-4000)); child.stdin.on("error", () => {});
  child.on("error", e => end(e.message)); child.on("close", () => end());
  const call = (method, params = {}) => new Promise((yes, no) => { if (over) return no(new Error("Codex has stopped.")); const id = "b" + ++n; waits.set(id, [yes, no]); send({ id, method, params }); });
  const it = { call, send, kill: () => child.kill() };
  try { await call("initialize", { clientInfo: { name: "bluetree", title: "Bluetree", version: "1" }, capabilities: { experimentalApi: true } }); } catch (e) { child.kill(); throw e; }
  send({ method: "initialized" }); return it;
}

const home = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
// Codex reads AGENTS.md by itself. This adds what the person wrote for Claude, so both follow the same rules.
const standing = () => { let s = ""; try { s = fs.readFileSync(path.join(home(), "CLAUDE.md"), "utf8").trim(); } catch {} return s && `\n\nThe person's standing instructions for every project, from their CLAUDE.md:\n\n${s}`; };

async function settingsFor(codex, turn, key) {
  const config = { project_doc_fallback_filenames: ["CLAUDE.md"] };
  if (key) Object.assign(config, { model_providers: { bluetree: { name: "OpenAI API key", base_url: OPENAI, env_key: KEY, wire_api: "responses" } }, "shell_environment_policy.exclude": [KEY] });
  if ((turn.toolset || "full") !== "full") {
    const servers = (await codex.call("config/read", { cwd: turn.began })).config?.mcp_servers || {};
    for (const name of Object.keys(servers)) if (/^[\w-]+$/.test(name)) config[`mcp_servers.${name}.enabled`] = false;
    config["features.apps"] = false;                   // the services connected to the ChatGPT account
    if (turn.toolset === "none") Object.assign(config, { "features.shell_tool": false, "features.unified_exec": false, "features.multi_agent": false, web_search: "disabled" });
  }
  return config;
}

function run({ m, node, turn, base, prompt, blocks, instructions, command }) {
  const [, via, model] = /^(\w+):(.*)$/.exec(turn.model), job = { stopped: false, asks: new Map(), subs: new Map() }, key = via === "openai" ? keyOf("openai") : null;
  turn.agent = ""; turn.upto = null; running.set(turn.id, job);
  save(m); tell(m, { type: "turn", node: node.id, turn });

  let codex = null, thread = null, now = null, over = false, edits = false, closing = 0, talking = null, idle = false, result = null;
  const at = { node, turn }, steps = new Map(), streamed = new Set(), others = new Set(), calls = new Map(), already = turn.spent; let cost = already?.cost ?? 0;
  const add = text => { turn.reply += text; tell(m, { type: "delta", node: node.id, turn: turn.id, text }); };
  const say = (id, text) => { if (talking !== id && turn.reply) text = "\n\n" + text; talking = id; streamed.add(id); add(text); };
  const show = st => tell(m, { type: "tool", node: node.id, turn: turn.id, tool: st });
  job.showAsks = () => { turn.asks = [...job.asks.values()].map(a => a.shown); tell(m, { type: "asks", node: node.id, turn: turn.id, asks: turn.asks }); };
  const follow = () => { const p = placeOf(m, turn.place.folder); if (samePlace(p, turn.place)) return; turn.place = p; save(m, true); tell(m, { type: "place", node: node.id, turn: turn.id, place: p }); };

  /* what Codex does, as steps */
  const short = f => String(f).replace(turn.place.folder + path.sep, "");
  const stepsOf = x => {
    if (x.type === "commandExecution") return [{ name: "Bash", about: flat(bare(x.command)), text: cut(bare(x.command), 4000) }];
    if (x.type === "fileChange") return x.changes.map(c => ({ name: c.kind?.type === "add" ? "Write" : "Edit", about: short(c.path), ...(c.kind?.type === "add" ? { new: cut(c.diff || "", 4000) } : { text: cut(c.kind?.type === "delete" ? "Deleted" : c.diff || "", 4000) }) }));
    if (x.type === "mcpToolCall") return [{ name: `mcp__${x.server}__${x.tool}`, about: "", text: cut(JSON.stringify(x.arguments ?? {}, null, 2), 4000) }];
    if (x.type === "webSearch") return [{ name: "WebSearch", about: flat(x.query || x.action?.query || x.action?.url) }];
    if (x.type === "imageView") return [{ name: "Read", about: short(x.path) }];
    if (x.type === "imageGeneration") return [{ name: "Image", about: flat(x.revisedPrompt) }];
    if (x.type === "subAgentActivity" && x.kind !== "completed") return [{ name: "Agent", about: `${x.kind === "started" ? "Started" : x.kind === "interrupted" ? "Stopped" : "Wrote to"} ${x.agentPath?.split("/").at(-1) || "an agent"}` }];
    return [];
  };
  const begun = x => {
    if (steps.has(x.id)) return steps.get(x.id);
    const list = stepsOf(x).map((s, i) => ({ id: `${x.id}#${i}`, ...s })); steps.set(x.id, list); turn.tools.push(...list); list.forEach(show); return list;
  };
  const ended = x => {
    const list = begun(x), bad = ["failed", "declined"].includes(x.status) || !!x.failure;
    stepsOf(x).forEach((s, i) => list[i] && Object.assign(list[i], s));                                  // some details only come at the end
    for (const st of list) {
      const content = x.result?.content || [];
      st.out = cut((x.type === "commandExecution" ? x.aggregatedOutput || (x.exitCode ? `Exit code ${x.exitCode}` : "") : x.type === "mcpToolCall" ? x.error?.message || content.map(c => c.text ?? `[${c.type}]`).join("\n") : bad ? x.status || "failed" : "").trim(), 1500);
      if (bad || (x.type === "commandExecution" && x.exitCode)) st.error = true;
      if (x.type === "mcpToolCall") { const pics = content.filter(c => c.type === "image" && c.data).map(c => ({ media_type: c.mimeType, data: c.data })); if (pics.length) { st.images = pics; keepPictures(m, st); } }
      if (x.type === "imageGeneration") { if (x.savedPath && fs.existsSync(x.savedPath)) keepArtifact(m, st, x.savedPath, "/"); else if (typeof x.result === "string" && x.result) { st.images = [{ media_type: "image/png", data: x.result }]; keepPictures(m, st); } }
      show(st);
    }
    if (x.type === "commandExecution") follow();
  };

  /* what it asks the person */
  // `reply` turns the person's answer into what Codex expects. Codex takes no reason with a no, so that is sent as a message.
  const ask = (e, shown, reply, offers = []) => {
    const id = `${turn.id}-${e.id}`; job.asks.set(id, { shown: { id, about: "", why: "", offers: [], ...shown }, offers, input: null, at, from: e.id, reply: a => codex.send({ id: e.id, result: reply(a) }) }); job.showAsks();
  };
  job.answer = (a, said) => {
    a.reply(said); if (!said.allow && said.message && now) codex.call("turn/steer", { threadId: thread, expectedTurnId: now, input: [{ type: "text", text: said.message, text_elements: [] }] }).catch(() => {});
    if (said.offer === "edits") { edits = true; return "acceptEdits"; }
  };
  const asked = e => {
    const p = e.params || {}, why = p.reason || "";
    if (e.method === "item/commandExecution/requestApproval") {
      const net = p.networkApprovalContext, line = bare(p.command), rule = p.proposedExecpolicyAmendment;
      return ask(e, { name: net ? "the network" : "Bash", about: net ? flat(`${net.protocol || ""} ${net.host || ""}`) : flat(line), text: net ? undefined : cut(line, 4000), why, offers: rule?.length ? [{ rules: [label(rule)], where: "codex" }] : [] },
        a => ({ decision: !a.allow ? "decline" : a.offer || "accept" }), rule?.length ? [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } }] : []);
    }
    if (e.method === "item/fileChange/requestApproval") {
      if (edits) return codex.send({ id: e.id, result: { decision: "accept" } });
      const list = steps.get(p.itemId) || [];
      return ask(e, { name: "Edit", about: list.map(s => s.about).join(", ") || p.grantRoot || "", text: cut(list.map(s => s.new ?? s.text ?? "").join("\n"), 4000), why, offers: [{ mode: "acceptEdits" }] }, a => ({ decision: a.allow ? "accept" : "decline" }), ["edits"]);
    }
    if (e.method === "item/permissions/requestApproval") return ask(e, { name: "more access", text: cut(JSON.stringify(p.permissions, null, 2), 4000), why },
      a => ({ permissions: a.allow ? Object.fromEntries(Object.entries(p.permissions || {}).filter(([, v]) => v)) : {}, scope: "turn" }));
    if (e.method === "item/tool/requestUserInput") return ask(e, { name: "Question", questions: p.questions.map(q => ({ question: q.question, header: q.header, options: q.options || [] })) },
      a => ({ answers: Object.fromEntries(p.questions.map(q => [q.id, { answers: a.answers?.[q.question] ? [a.answers[q.question]] : [] }])) }));
    if (e.method === "mcpServer/elicitation/request") {
      const fields = p.mode === "form" ? Object.entries(p.requestedSchema?.properties || {}) : [], no = { action: "decline", content: null, _meta: null };
      if (p.mode !== "form" && p.mode !== "url") return codex.send({ id: e.id, result: no });
      if (!fields.length) return ask(e, { name: `mcp__${p.serverName}__request`, about: flat(p.message), text: p.url, why }, a => a.allow ? { action: "accept", content: p.mode === "form" ? {} : null, _meta: null } : no);
      const name = ([k, f]) => f.description || f.title || k, typed = (f, s) => f.type === "boolean" ? /^(yes|true)$/i.test(s) : /^(number|integer)$/.test(f.type) ? Number(s) : s;
      return ask(e, { name: "Question", questions: fields.map(x => ({ question: name(x), header: p.serverName, options: (x[1].type === "boolean" ? ["Yes", "No"] : x[1].enum || []).map(label => ({ label })) })) },
        a => a.allow ? { action: "accept", content: Object.fromEntries(fields.map(x => [x[0], typed(x[1], a.answers?.[name(x)] || "")])), _meta: null } : no);
    }
    codex.send({ id: e.id, error: { code: -32601, message: "Not supported here" } });
  };

  const count = p => {
    const u = p.tokenUsage?.last, id = `${p.threadId}:${p.tokenUsage?.total?.totalTokens}`; if (!u || calls.has(id) || !(u.inputTokens + u.outputTokens)) return;
    if (p.threadId === thread && p.turnId !== now) return;                                                    // about an earlier turn
    const s = split(u), dollars = priceOf(model, u);
    Sessions.call(calls, id, { input_tokens: s.fresh, cache_read_input_tokens: s.read, cache_creation_input_tokens: s.write, output_tokens: s.out, output_tokens_details: { thinking_tokens: u.reasoningOutputTokens } });
    cost = dollars == null || cost == null ? null : cost + dollars;
    if (p.threadId === thread) { turn.tokens = u.totalTokens; turn.window = p.tokenUsage.modelContextWindow || turn.window; }
    turn.spent = { ...Sessions.spent(calls, already), cost }; tell(m, { type: "spent", node: node.id, turn: turn.id, tokens: turn.tokens, window: turn.window, spent: turn.spent });
  };
  // Done once Codex has answered and none of the agents it started is still at work. It may take another go after one ends.
  const settle = wait => { clearTimeout(closing); if (idle && (!others.size || job.stopped)) closing = setTimeout(() => { if (idle) finish(); }, wait); };

  const heard = e => {
    if (over) return; const p = e.params || {}, mine = p.threadId === thread;
    if (e.id != null) return asked(e);
    if (e.method === "serverRequest/resolved") { for (const [id, a] of job.asks) if (a.from === p.requestId) { job.asks.delete(id); job.showAsks(); } return; }
    if (e.method === "account/rateLimits/updated") return via === "codex" && limits(p.rateLimits);
    if (e.method === "thread/tokenUsage/updated") return count(p);
    if (e.method === "turn/started") { if (mine) { now = p.turn.id; idle = false; clearTimeout(closing); if (job.stopped) interrupt(); } else others.add(p.threadId); return; }
    if (e.method === "turn/completed" && !mine) { others.delete(p.threadId); return settle(3000); }
    if (!mine) return;
    if (e.method === "item/agentMessage/delta" || e.method === "item/plan/delta") return say(p.itemId, p.delta);
    if (e.method === "item/started") return void begun(p.item);
    if (e.method === "item/completed") {
      const x = p.item; if (x.type === "contextCompaction") { turn.compacted = true; turn.knows = null; }     // the summary may have lost the shared context
      if (x.type === "agentMessage" || x.type === "plan") { if (!streamed.has(x.id) && x.text) say(x.id, x.text); return keepShown(m, node, turn); }
      return ended(x);
    }
    if (e.method === "model/rerouted") { const st = { id: "reroute" + turn.tools.length, name: "Model", about: `OpenAI switched this reply from ${p.fromModel} to ${p.toModel}`, out: "" }; turn.tools.push(st); return show(st); }
    if (e.method === "turn/completed") { result = p.turn; idle = true; settle(0); }
  };

  const interrupt = () => codex.call("turn/interrupt", { threadId: thread, turnId: now }).catch(() => {});
  job.stop = () => {
    if (job.stopped || !codex || !now) { job.stopped = true; return codex ? finish() : undefined; }
    job.stopped = true; if (idle) return finish(); interrupt(); setTimeout(() => finish(), 5000).unref();
  };
  job.kill = () => codex?.kill();

  const finish = failure => {
    if (over) return; over = true; clearTimeout(closing); codex?.kill(); running.delete(turn.id); turn.asks = []; follow();
    if (result && ["completed", "interrupted"].includes(result.status)) { turn.session = thread; turn.upto = result.id; }
    if (result?.status === "completed") { turn.status = "done"; if (!turn.reply) turn.reply = turn.compacted ? "The chat so far was summarised to free up context." : ""; }
    else if (job.stopped) turn.status = "stopped";
    else { turn.status = "failed"; turn.error = failure || result?.error?.message || "Codex stopped without an answer."; }
    turn.spent ??= null; turn.unseen = turn.status !== "stopped"; keepShown(m, node, turn); save(m); tell(m, { type: "turn", node: node.id, turn });
  };

  (async () => {
    if (via === "openai" && !key) throw new Error("There is no OpenAI API key. Add one under Options, or choose another model.");
    codex = await open({ cwd: turn.began, key, heard, gone: why => finish(why) }); if (job.stopped) return finish();
    const roots = Commands.skillRoots(turn.began); if (roots.length) await codex.call("skills/extraRoots/set", { extraRoots: roots }).catch(() => {});
    const [when, reach, reviewer] = (turn.toolset || "full") === "full" ? RIGHTS[turn.mode] || RIGHTS.default : ["never", LOOK, "user"];
    // Started with a read-only sandbox, because Codex puts a folder on its list of trusted ones when a thread may write there. The turn below sets the one that counts.
    const setup = { cwd: turn.began, model, ...(key ? { modelProvider: "bluetree" } : {}), approvalPolicy: when, approvalsReviewer: reviewer, sandbox: "read-only", developerInstructions: instructions + standing(), config: await settingsFor(codex, turn, key) };
    // Only the first prompt that follows a reply, in the same chat, can go on in its thread. Any other gets a copy that ends there.
    const same = base && !base.continued && node.turns.includes(base);
    try {
      if (same) { base.continued = true; await codex.call("thread/resume", { threadId: base.session, excludeTurns: true, ...setup }); thread = base.session; }
      else if (base) thread = (await codex.call("thread/fork", { threadId: base.session, lastTurnId: base.upto, excludeTurns: true, ...setup })).thread.id;
    } catch (e) {
      if (!/no rollout found|not found|is archived|does not exist/i.test(e.message)) throw e;
      over = true; codex.kill(); for (const n of m.nodes) for (const t of n.turns) if (t.session === base.session) t.session = null;
      return app.run(m, node, turn);                   // Codex no longer has it: go again from the saved text
    }
    if (!thread) thread = (await codex.call("thread/start", setup)).thread.id;
    if (!same) codex.call("thread/name/set", { threadId: thread, name: flat(turn.prompt).slice(0, 80) }).catch(() => {});
    if (job.stopped) return finish();
    const text = s => ({ type: "text", text: s, text_elements: [] });
    if (command?.name === "compact") { if (!base) throw new Error("There is nothing to summarize yet. Send a message first."); if (command.loose) throw new Error("Codex does not have the latest replies yet. Send it a message first, then use /compact."); return void await codex.call("thread/compact/start", { threadId: thread }); }
    if (command?.name === "review") return void await codex.call("review/start", { threadId: thread, target: command.args ? { type: "custom", instructions: command.args } : { type: "uncommittedChanges" }, delivery: "inline" });
    const effort = turn.effort || null;
    await codex.call("turn/start", { threadId: thread, cwd: turn.began, model, effort, approvalPolicy: when, approvalsReviewer: reviewer, sandboxPolicy: reach,
      input: [...blocks.map(b => b.type === "image" ? { type: "image", url: `data:${b.source.media_type};base64,${b.source.data}` } : text(b.text)), text(prompt)],
      collaborationMode: { mode: turn.mode === "plan" ? "plan" : "default", settings: { model, reasoning_effort: effort, developer_instructions: null } } });
  })().catch(e => finish(e.message));
}

/* ---------- what there is to choose from ---------- */

function limits(r) {
  const list = [r?.primary, r?.secondary].filter(Boolean); if (!list.length || (r.limitId && r.limitId !== "codex")) return;
  const pick = f => { const w = list.find(f); return w ? w.usedPercent / 100 : null; };
  app.setUsage("codex", { hours: pick(w => w.windowDurationMins <= 1440), week: pick(w => w.windowDurationMins > 1440) });
}

const catalogs = new Map(), within = (p, ms, other) => Promise.race([p.catch(() => other), new Promise(r => setTimeout(r, ms, other).unref())]);
function catalog(folder, fresh) {
  const known = catalogs.get(folder); if (known && !fresh && Date.now() - known.at < 300000) return known.wait;
  if (fresh) found = null;
  const wait = (async () => {
    const codex = await open({ cwd: folder });
    try {
      const [{ account, requiresOpenaiAuth }, models, config, status, used] = await Promise.all([codex.call("account/read"), codex.call("model/list", { limit: 100 }), within(codex.call("config/read", { cwd: folder }), 8000, {}),
        within(codex.call("mcpServerStatus/list", { detail: "toolsAndAuthOnly", limit: 100 }), 8000, null), within(codex.call("account/rateLimits/read"), 8000, null)]);
      if (account?.type === "chatgpt") limits(used?.rateLimits);
      const off = new Set(Object.entries(config.config?.mcp_servers || {}).filter(([, s]) => s.enabled === false).map(([name]) => name));
      return { signedIn: !!account || !requiresOpenaiAuth, plan: account?.type === "chatgpt",
        models: models.data.filter(x => !x.hidden).map(x => ({ id: x.model, name: x.displayName, description: x.description, efforts: x.supportedReasoningEfforts.map(e => e.reasoningEffort), first: x.isDefault })),
        servers: (status?.data || []).map(s => ({ name: s.name === "codex_apps" ? "ChatGPT apps" : s.name, tools: Object.keys(s.tools || {}).length, error: s.toolsError || undefined,
          status: off.has(s.name) ? "disabled" : s.authStatus === "notLoggedIn" ? "needs-auth" : s.toolsError ? "failed" : "connected" })) };
    } finally { codex.kill(); }
  })();
  catalogs.set(folder, { at: Date.now(), wait }); wait.catch(() => catalogs.delete(folder)); return wait;
}

// How much of the ChatGPT plan is used. Asking uses no tokens.
async function usage() {
  const codex = await open({ cwd: app.DATA });
  try { const { account } = await within(codex.call("account/read"), 10000, {}); if (account?.type === "chatgpt") limits((await within(codex.call("account/rateLimits/read"), 10000, null))?.rateLimits); } finally { codex.kill(); }
}

return { name: "Codex", usage, pdf: false, run, catalog };
};
