// Chats that run through Codex, with a stand-in for it, and API keys.
const { test, before, after } = require("node:test"), assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path"), http = require("http"), { spawn } = require("child_process");
// The server to test: the one named by BLUETREE_SERVER, or the Node version.
const [PROGRAM, ...START] = process.env.BLUETREE_SERVER ? [path.resolve(process.env.BLUETREE_SERVER)] : [process.execPath, path.join(__dirname, "../server.js")];
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "idea-flow-codex-"))), sessions = path.join(tmp, "s"), data = path.join(tmp, "d"), claude = path.join(tmp, "claude");
const KEY = "sk-test-0123456789abcdefghij", ASTRA = "codex:gpt-6.3-astra"; let server, base, company, ollama, loads = [], up = true;
before(async () => {
  fs.mkdirSync(sessions); fs.mkdirSync(path.join(claude, "skills/greet"), { recursive: true }); fs.mkdirSync(path.join(tmp, ".claude/commands"), { recursive: true });
  fs.writeFileSync(path.join(claude, "CLAUDE.md"), "MY RULES");
  fs.writeFileSync(path.join(claude, "skills/greet/SKILL.md"), "---\nname: greet\ndescription: >\n  Says hello,\n  nicely\n---\nGreet $ARGUMENTS from ${CLAUDE_SKILL_DIR}. Ask with AskUserQuestion.");
  for (const [dir, words] of [["plugins/synced/me/kit/skills/old", "OLD"], ["plugins/synced/me/kit/skills/new", "STALE"], ["plugins/synced/me/kit~g2/skills/new", "FRESH"], ["skills/synced/me/paper", "PAPER"]]) { fs.mkdirSync(path.join(claude, dir), { recursive: true }); fs.writeFileSync(path.join(claude, dir, "SKILL.md"), words); }
  fs.writeFileSync(path.join(tmp, ".claude/commands/fix.md"), "---\ndescription: Fixes\n---\nFix it.");
  // The two companies' lists of models, which tell whether a key works.
  company = http.createServer((req, res) => { const ok = [req.headers.authorization, req.headers["x-api-key"]].some(h => h?.includes(KEY)); res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "gpt-6-luna" }, { id: "other" }] })); });
  await new Promise(r => company.listen(0, "127.0.0.1", r)); const url = `http://127.0.0.1:${company.address().port}`;
  // Ollama's list of models, loading one, and what is loaded.
  const model = (name, capabilities, more) => ({ name, capabilities, details: {}, ...more });
  ollama = http.createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    if (!up) return req.socket.destroy();
    if (req.url === "/api/generate") { const { model } = JSON.parse(raw); loads.push(model); if (model === "broken:latest") { res.writeHead(500); return res.end('{"error":"not enough memory"}'); } return res.end('{"done":true}'); }
    if (req.url === "/api/ps") return res.end(JSON.stringify({ models: loads.map(name => ({ name, context_length: name === "tiny:latest" ? 4096 : 65536 })) }));
    res.end(JSON.stringify({ models: [model("seer:12b", ["completion", "vision", "tools", "thinking"]), model("hf.co/me/Plain-GGUF:latest", ["completion", "tools"]), model("tiny:latest", ["completion", "tools"]), model("broken:latest", ["completion", "tools"]),
      model("far:cloud", ["completion", "tools"], { remote_host: "https://ollama.com" }), model("talker:latest", ["completion"]), model("embed:latest", ["embedding"])] }));
  });
  await new Promise(r => ollama.listen(0, "127.0.0.1", r));
  server = spawn(PROGRAM, [...START, tmp, "--port", "0"], { env: { ...process.env, CLAUDE_BIN: path.join(__dirname, "fake-claude.js"), CODEX_BIN: path.join(__dirname, "fake-codex.js"), SECURITY_BIN: path.join(__dirname, "fake-security.js"),
    FAKE_SESSIONS: sessions, GUIDE_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, IDEA_FLOW_DATA: data, CLAUDE_CONFIG_DIR: claude, OPENAI_API_URL: url, ANTHROPIC_API_URL: url, OPENAI_API_KEY: "should-not-reach-codex", CODEX_API_KEY: "nor-this", ANTHROPIC_API_KEY: "nor-this" } });
  server.stderr.pipe(process.stderr); base = await new Promise(r => server.stdout.on("data", d => { const m = /http:\S+/.exec(d); if (m) r(m[0]); }));
});
after(() => { server.kill(); company.close(); ollama.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = async (url, body = {}) => { const r = await fetch(`${base}/api/${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
const get = async url => (await fetch(`${base}/api/${url}`)).json();
const saved = id => JSON.parse(fs.readFileSync(path.join(data, id + ".json")));
const until = async (what, f) => { for (let i = 0; i < 200; i++) { const x = await f(); if (x) return x; await new Promise(r => setTimeout(r, 25)); } throw Error("never " + what); };
const settle = (map, node) => until("finished", () => { const t = saved(map).nodes.find(n => n.id === node)?.turns.at(-1); return t && t.status !== "running" && t; });
const live = async map => { const r = await fetch(`${base}/api/maps/${map}/events`), rd = r.body.getReader(); let s = ""; while (!s.includes("\n\n")) s += new TextDecoder().decode((await rd.read()).value); rd.cancel(); return JSON.parse(s.slice(6, s.indexOf("\n\n"))); };
const waiting = (map, node) => until("asked", async () => (await live(map)).map.nodes.find(n => n.id === node)?.turns.at(-1).asks?.[0]);
const ask = async (map, node, prompt, more = {}) => {
  const r = await post(`maps/${map}/prompt`, { node, prompt, model: ASTRA, ...more }); assert.equal(r.code, 200, r.error);
  const t = await settle(map, node); let got = null; try { got = JSON.parse(t.reply); } catch {} return { ...t, got };
};

test("a chat goes on in one thread, and branches get a copy up to their reply", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one", { effort: "ultra" }), two = await ask(id, "a", "two");
  assert.equal(two.got.id, one.got.id, "the same thread"); assert.deepEqual(two.got.seen, ["one", "two"]);
  const b = await ask(id, "b", "left", { parent: "a", from: one.id }), c = await ask(id, "c", "right", { parent: "a", from: one.id, model: "codex:gpt-6-luna" });
  assert.deepEqual([b.got.seen, c.got.seen], [["one", "left"], ["one", "right"]]); assert.notEqual(b.got.id, one.got.id); assert.equal(c.got.setup.model, "gpt-6-luna");
  assert.deepEqual((await ask(id, "a", "three")).got.seen, ["one", "two", "three"]);
  assert.equal(one.got.params.effort, "ultra"); assert.equal(one.got.setup.sandbox, "read-only", "or Codex marks the folder as trusted");
  assert.match(one.got.setup.developerInstructions, /MY RULES/); assert.deepEqual(one.got.keys, [null, null, null], "no API key may reach a chat on the plan"); assert.deepEqual(one.got.roots, [path.join(claude, "skills")]);
});
test("moving between Claude and Codex passes the chat on as text, and coming back resumes", async () => {
  const { id } = await post("maps"); await ask(id, "a", "first", { model: "haiku" });
  const b = await ask(id, "a", "second"); assert.equal(b.got.seen.length, 1); assert.match(b.got.seen[0], /<earlier_conversation>[\s\S]*first[\s\S]*second$/);
  const c = await ask(id, "a", "third", { model: "haiku" }); assert.equal(c.got.seen[0], "first"); assert.match(c.got.seen[1], /second[\s\S]*third$/); assert.doesNotMatch(c.got.seen[1], /<user>\nfirst/); assert.ok(c.got.forked);
  const d = await ask(id, "a", "fourth"); assert.equal(d.got.id, b.got.id); assert.match(d.got.seen[1], /third[\s\S]*fourth$/);
});
test("a lost thread is rebuilt from the saved text", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "first"); fs.rmSync(path.join(sessions, `codex-${one.got.id}.json`));
  const two = await ask(id, "a", "second"); assert.equal(two.status, "done", two.error); assert.match(two.got.seen[0], /<earlier_conversation>[\s\S]*first[\s\S]*second$/);
});
test("stop, failure and retry keep the context and nothing of the failed try", async () => {
  const { id } = await post("maps"); await ask(id, "a", "one");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "SLOW", model: ASTRA }); await until("began", () => fs.readdirSync(sessions).some(f => f.startsWith("codex-") && fs.readFileSync(path.join(sessions, f), "utf8").includes("SLOW")));
  await post(`maps/${id}/stop`, { node: "a" }); assert.equal((await settle(id, "a")).status, "stopped");
  assert.deepEqual((await ask(id, "a", "next")).got.seen, ["one", "SLOW", "next"]);
  const f = await ask(id, "a", "FAIL"); assert.equal(f.status, "failed"); assert.match(f.error, /usage limit/);
  await post(`maps/${id}/retry`, { node: "a" }); assert.equal((await settle(id, "a")).status, "failed");
  assert.deepEqual((await ask(id, "a", "on")).got.seen, ["one", "SLOW", "next", "on"]);
});
test("steps, pictures, usage and price", async () => {
  const { id } = await post("maps"), t = await ask(id, "a", "STEPS SPEND");
  assert.deepEqual(t.tools.map(s => [s.name, s.about, s.out]), [["Bash", 'echo "hi"', "hi"], ["Edit", "a.js", ""], ["Write", "b.js", ""], ["mcp__shots__take", "", "[image]"]]); assert.equal(t.tools[3].pics.length, 1);
  assert.deepEqual([t.spent.calls, t.spent.fresh, t.spent.read, t.spent.out, t.tokens, t.window], [2, 300400, 600, 110, 300010, 258400]);
  assert.ok(Math.abs(t.spent.cost - (400 * 8 + 600 * 0.4 + 100 * 40 + 300000 * 16 + 10 * 60) / 1e6) < 1e-9, "the second call is over the limit for long ones");
});
test("an agent's words stay out of the reply, and the chat waits for it", async () => {
  const { id } = await post("maps"), t = await ask(id, "a", "TEAM"); assert.equal(t.reply, "Started it.\n\nIt is done.");
});
test("what Codex asks for reaches the person, and their answer reaches Codex", async () => {
  const { id } = await post("maps"), go = async (prompt, reply) => { await post(`maps/${id}/prompt`, { node: "a", prompt, model: ASTRA }); const a = await waiting(id, "a"), r = await post(`maps/${id}/answer`, { node: "a", ask: a.id, ...reply }); assert.equal(r.code, 200, r.error); const t = await settle(id, "a"); return { a, t, answer: JSON.parse(t.reply).answer }; };
  let x = await go("COMMAND", { allow: true, offer: 0 }); assert.equal(x.a.about, "npm test"); assert.deepEqual(x.a.offers, [{ rules: ["npm test"], where: "codex" }]);
  assert.deepEqual(x.answer, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["npm", "test"] } } });
  x = await go("COMMAND", { allow: false, message: "use yarn" }); assert.deepEqual(x.answer, { decision: "decline", steered: "use yarn" });
  x = await go("QUESTION", { allow: true, answers: { "Red?": "Yes" } }); assert.deepEqual(x.answer.answers, { q1: { answers: ["Yes"] } });
  x = await go("MCPASK", { allow: true }); assert.equal(x.answer.action, "accept");
  x = await go("EDIT", { allow: true, offer: 0 }); assert.equal(x.a.about, "a.js"); assert.equal(x.t.mode, "acceptEdits", "and the second request was not shown");
});
test("permission modes and tools set what Codex may do", async () => {
  const { id } = await post("maps"), p = async more => { const { got } = await ask(id, "a", "x", more); return [got.params.approvalPolicy, got.params.sandboxPolicy.type, got.params.approvalsReviewer, got.params.collaborationMode.mode, got.setup.config]; };
  assert.deepEqual((await p()).slice(0, 4), ["on-request", "readOnly", "user", "default"]); assert.deepEqual((await p({ mode: "acceptEdits" })).slice(0, 2), ["on-request", "workspaceWrite"]);
  assert.deepEqual((await p({ mode: "plan" })).slice(1, 4), ["readOnly", "user", "plan"]); assert.equal((await p({ mode: "auto" }))[2], "auto_review");
  const none = await p({ toolset: "none", mode: "acceptEdits" }); assert.deepEqual(none.slice(0, 2), ["never", "readOnly"]); assert.equal(none[4]["mcp_servers.demo.enabled"], false); assert.equal(none[4]["features.shell_tool"], false);
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: ASTRA, mode: "bypassPermissions" })).code, 400);
});
test("skills, commands, /compact and /review", async () => {
  const { id } = await post("maps"); assert.match((await ask(id, "a", "/compact")).error, /nothing to summarize/);
  const g = await ask(id, "a", "/greet Ann Lee"); assert.match(g.got.seen.at(-1), /Greet Ann Lee from .*skills\/greet\. /); assert.match(g.got.seen.at(-1), /written for Claude Code/); assert.equal(g.prompt, "/greet Ann Lee");
  assert.match((await ask(id, "a", "/fix the bug")).got.seen.at(-1), /Fix it\.\n<\/command>\n\nWhat the person wrote after the command: the bug$/);
  assert.equal((await ask(id, "a", "/usr/bin is a folder")).got.seen.at(-1), "/usr/bin is a folder");
  const c = await ask(id, "a", "/compact"); assert.ok(c.compacted); assert.match(c.reply, /summarised/); assert.ok((await ask(id, "a", "after")).got.seen.includes("COMPACTED"));
  assert.deepEqual((await ask(id, "a", "/review")).got.params.target, { type: "uncommittedChanges" }); assert.deepEqual((await ask(id, "a", "/review the tests")).got.params.target, { type: "custom", instructions: "the tests" });
  const { commands } = await get(`maps/${id}/catalog?engine=codex`); assert.deepEqual(commands.map(c => c.name).sort(), ["compact", "fix", "greet", "kit:new", "kit:old", "paper", "review"]); assert.match((await ask(id, "a", "/kit:new")).got.seen.at(-1), /FRESH/); assert.match((await ask(id, "a", "/anthropic-skills:paper")).got.seen.at(-1), /PAPER/); assert.match(commands.find(c => c.name === "greet").description, /^\(uses Claude.*Says hello, nicely$/);
});
test("shared context and images reach Codex, and PDFs as a path", async () => {
  await post("context", { text: "I like tea" }); const { id } = await post("maps");
  const up = async (name, bytes) => (await (await fetch(`${base}/api/maps/${id}/files?name=${name}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: bytes })).json()).id;
  const t = await ask(id, "a", "look", { files: [await up("a.png", Buffer.from("\x89PNG12345678", "latin1")), await up("b.pdf", "%PDF-1.4 12345")] }), text = t.got.input.map(i => i.text || "").join("\n");
  assert.match(text, /I like tea/); assert.ok(t.got.input.some(i => i.type === "image" && i.url.startsWith("data:image/png;base64,"))); assert.match(text, /b\.pdf \(open it from here/);
  assert.doesNotMatch((await ask(id, "a", "again")).got.input.map(i => i.text).join(), /tea/, "only sent when it changed"); await post("context", { text: "" });
});
test("the list of models, servers and usage gives nothing private away", async () => {
  const { id } = await post("maps"), c = await get(`maps/${id}/catalog?engine=codex`);
  assert.deepEqual(c.models.map(x => [x.id, x.efforts]), [["gpt-6.3-astra", ["low", "ultra"]], ["gpt-6-luna", ["low", "ultra"]]]); assert.ok(c.signedIn && c.plan);
  assert.deepEqual(c.servers.map(s => [s.name, s.status, s.tools]), [["demo", "connected", 2], ["off", "disabled", 0]]); assert.doesNotMatch(JSON.stringify(c), /secret/);
  assert.deepEqual((await live(id)).usage.codex, { hours: 0.04, week: 0.02 });
});
test("both plans are known without a prompt being sent", async () => {
  const { id } = await post("maps"); const usage = await until("both", async () => { const u = (await live(id)).usage; return u.claude && u.codex && u; });
  assert.deepEqual(usage, { claude: { hours: 0.34, week: 0.26 }, codex: { hours: 0.04, week: 0.02 } });
});
test("API keys: checked, kept out of sight, and only used by chats that ask for them", async () => {
  const { id } = await post("maps"), none = await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "openai:gpt-6-luna" }); assert.equal(none.code, 400); assert.match(none.error, /no API key/);
  assert.match((await post("keys", { service: "openai", key: "sk-wrong-0123456789abcdefghij" })).error, /does not accept/); assert.match((await post("keys", { service: "openai", key: "x; rm -rf" })).error, /does not look like/); assert.equal((await post("keys", { service: "toString", key: KEY })).code, 400);
  for (const service of ["openai", "anthropic"]) { const r = await post("keys", { service, key: KEY }); assert.equal(r.code, 200, r.error); assert.deepEqual(r.keys[service], { ends: "ghij" }); }
  const c = await get(`maps/${id}/catalog?engine=codex`); assert.deepEqual(c.billed, ["gpt-6-luna"], "only what the key can use"); assert.doesNotMatch(JSON.stringify(c), new RegExp(KEY));
  const t = await ask(id, "a", "x", { model: "openai:gpt-6-luna" }); assert.equal(t.got.keys[2], KEY); assert.equal(t.got.setup.modelProvider, "bluetree"); assert.deepEqual(t.got.setup.config["shell_environment_policy.exclude"], ["BLUETREE_OPENAI_KEY"]);
  assert.deepEqual((await ask(id, "p", "x")).got.keys, [null, null, null]);
  const k = await ask(id, "k", "x", { model: "claude-api:haiku" }); assert.equal(k.got.key, true); assert.equal(k.got.model, "haiku"); assert.equal((await ask(id, "l", "x", { model: "haiku" })).got.key, false);
  assert.deepEqual((await post("keys", { service: "openai", remove: true })).keys.openai, null); await post(`maps/${id}/retry`, { node: "a" }); const lost = await settle(id, "a"); assert.equal(lost.status, "failed"); assert.match(lost.error, /no API key/);
});

test("the Rust Guide uses the chat's Codex plan and exposes Guide tools", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const { id } = await post("maps");
  await ask(id, "source", "SPEND");
  const started = await post("guide/ask", { model: ASTRA, prompt: "GUIDE_USAGE", page: "p", map: id });
  assert.equal(started.code, 200, started.error);
  const turn = await until("finished Guide turn", async () => {
    const t = (await live(id)).guide.at(-1);
    return t?.status !== "running" && t;
  });
  assert.equal(turn.status, "done", turn.error);
  assert.deepEqual(turn.tools.map(x => x.name), ["usage"]);
  assert.match(turn.reply, /Total across 1 chats/);
  assert.match(turn.reply, /gpt-6.3-astra/);
});

/* Ollama, in the Rust server only */

const RUST = { skip: !process.env.BLUETREE_SERVER }, SEER = "ollama:seer:12b", PLAIN = "ollama:hf.co/me/Plain-GGUF:latest";
test("Ollama: the list has the models that can use tools, and says when it is not running", RUST, async () => {
  const { id } = await post("maps"), list = async () => (await get(`maps/${id}/catalog?engine=codex`)).ollama, l = await list();
  assert.deepEqual(l.models.map(m => [m.id, m.name, m.cloud, m.efforts.length]), [["seer:12b", "seer:12b", false, 4], ["hf.co/me/Plain-GGUF:latest", "Plain", false, 0], ["tiny:latest", "tiny", false, 0], ["broken:latest", "broken", false, 0], ["far:cloud", "far:cloud, Ollama's cloud", true, 0]]);
  assert.deepEqual([l.running, l.without], [true, ["talker"]]);
  up = false; try { assert.deepEqual(await list(), { running: false, models: [], without: [] }); assert.match((await ask(id, "a", "x", { model: SEER })).error, /Ollama is not running/); } finally { up = true; }
});
test("Ollama: a chat goes through Codex to the local model, branches, and costs nothing", RUST, async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one SPEND", { model: SEER, effort: "none" }), two = await ask(id, "a", "two", { model: PLAIN }), b = await ask(id, "b", "left", { parent: "a", from: one.id, model: SEER });
  assert.equal(two.got.id, one.got.id); assert.deepEqual(b.got.seen, ["one SPEND", "left"]); assert.deepEqual([one.spent.cost, one.got.params.effort], [0, "none"]);
  const { setup } = one.got; assert.deepEqual([setup.model, setup.modelProvider, setup.sandbox, setup.config.model_context_window], ["seer:12b", "bluetree_ollama", "read-only", 65536]);
  assert.match(setup.config.model_providers.bluetree_ollama.base_url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/); assert.deepEqual([setup.config.web_search, setup.config["features.apps"], setup.config["features.multi_agent"]], ["disabled", false, false]);
  assert.deepEqual(one.got.keys, [null, null, null]); const c = await ask(id, "a", "three"); assert.equal(c.got.setup.modelProvider, undefined); assert.match(c.got.seen[0], /<earlier_conversation>[\s\S]*three$/);
  const n = loads.length; assert.equal((await ask(id, "c", "x", { model: "ollama:far:cloud" })).status, "done"); assert.equal(loads.length, n, "nothing to load"); assert.equal((await ask(id, "c", "SPEND", { model: "ollama:far:cloud" })).spent.cost, undefined, "not known");
});
test("Ollama: models that cannot run say why", RUST, async () => {
  const { id } = await post("maps"), why = async (model, prompt = "x") => (await ask(id, "n" + Math.random().toString(36).slice(2), prompt, { model: "ollama:" + model })).error;
  assert.match(await why("tiny:latest"), /room for only 4096 tokens.*Context length/); assert.match(await why("broken:latest"), /could not load broken: not enough memory/); assert.match(await why("talker:latest"), /cannot use tools/);
  assert.match(await why("gone:7b"), /ollama pull gone:7b/); assert.match(await why("seer:12b", "BLIND"), /pictures earlier in this chat/);
});
test("Ollama: asks before each command except plain reads", RUST, async () => {
  const { id } = await post("maps"), p = async more => { const { got } = await ask(id, "a", "x", { model: SEER, ...more }); return [got.params.approvalPolicy, got.params.sandboxPolicy.type, got.params.approvalsReviewer]; };
  assert.deepEqual(await p(), ["untrusted", "workspaceWrite", "user"]); assert.deepEqual(await p({ mode: "auto" }), ["on-request", "workspaceWrite", "user"]); assert.deepEqual(await p({ mode: "plan" }), ["on-request", "readOnly", "user"]); assert.deepEqual(await p({ toolset: "none" }), ["never", "readOnly", "user"]);
  assert.deepEqual((await ask(id, "b", "PEEK", { model: SEER })).got.answer, { decision: "accept" });
  await post(`maps/${id}/prompt`, { node: "c", prompt: "COMMAND", model: SEER }); const a = await waiting(id, "c"); assert.equal(a.about, "npm test"); await post(`maps/${id}/answer`, { node: "c", ask: a.id, allow: false }); assert.deepEqual(JSON.parse((await settle(id, "c")).reply).answer, { decision: "decline" });
  await post(`maps/${id}/prompt`, { node: "d", prompt: "PEEK", model: ASTRA }); assert.match((await waiting(id, "d")).about, /^cat note/, "Codex's own models are not affected"); await post(`maps/${id}/stop`, { node: "d" });
});
test("Ollama: only models that can see get pictures", RUST, async () => {
  const { id } = await post("maps"), add = async () => (await (await fetch(`${base}/api/maps/${id}/files?name=a.png`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: Buffer.from("\x89PNG12345678", "latin1") })).json()).id;
  const types = async (node, model) => (await ask(id, node, "look", { model, files: [await add()] })).got.input.map(i => i.type === "image" ? "image" : i.text).join("\n");
  assert.match(await types("a", SEER), /^image/); const blind = await types("b", PLAIN); assert.doesNotMatch(blind, /^image/); assert.match(blind, /cannot see pictures/);
});
