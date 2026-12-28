const { test, before, after } = require("node:test"), assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path"), http = require("http"), { spawn, execFileSync } = require("child_process");
// The server to test: the one named by BLUETREE_SERVER, or the Node version.
const [PROGRAM, ...START] = process.env.BLUETREE_SERVER ? [path.resolve(process.env.BLUETREE_SERVER)] : [process.execPath, path.join(__dirname, "../server.js")];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "idea-flow-")), sessions = path.join(tmp, "s"), data = path.join(tmp, "d"), home = path.join(tmp, "home");
let server, base, ollama;
const ollamaRequests = [];
before(async () => {
  fs.mkdirSync(sessions); fs.mkdirSync(home);
  let providerEnv = {};
  if (process.env.BLUETREE_SERVER) {
    ollama = http.createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "local:latest" }] }));
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      ollamaRequests.push(body);
      const message = body.messages.at(-1).role === "tool" ? { content: "Checked usage." } :
        { tool_calls: [{ id: "costs", type: "function", function: { name: "usage", arguments: "{}" } }] };
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
    await new Promise(resolve => ollama.listen(0, "127.0.0.1", resolve));
    providerEnv = { GUIDE_OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, GUIDE_OPENAI_API_KEY: "test-key", GUIDE_OPENAI_MODELS: "gpt-5" };
  }
  server = spawn(PROGRAM, [...START, tmp, "--port", "0"], { env: { ...process.env, ...providerEnv,
    CLAUDE_BIN: path.join(__dirname, "fake-claude.js"), FAKE_SESSIONS: sessions, IDEA_FLOW_DATA: data, CLAUDE_CONFIG_DIR: tmp, HOME: home, ANTHROPIC_API_KEY: "should-not-reach-claude" } });
  base = await new Promise(r => server.stdout.on("data", d => { const m = /http:\S+/.exec(d); if (m) r(m[0]); }));
});
after(() => { ollama?.close(); server.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = async (url, body = {}, headers = {}) => {
  const r = await fetch(`${base}/api/${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { code: r.status, ...(await r.json()) };
};
const saved = id => JSON.parse(fs.readFileSync(path.join(data, id + ".json")));
const settle = async (map, node) => {
  for (let i = 0; i < 100; i++) { const t = saved(map).nodes.find(n => n.id === node)?.turns.at(-1); if (t && t.status !== "running") return t; await new Promise(r => setTimeout(r, 50)); }
  throw Error("never finished");
};
const ask = async (map, node, prompt, more = {}) => {
  const r = await post(`maps/${map}/prompt`, { node, prompt, model: "haiku", ...more }); assert.equal(r.code, 200, r.error);
  const t = await settle(map, node); return { ...t, got: t.status === "done" ? JSON.parse(t.reply) : null };
};

test("branches start from the chosen reply and never see each other", async () => {
  const { id } = await post("maps");
  const one = await ask(id, "a", "one");
  await ask(id, "a", "two");
  const b = await ask(id, "b", "left", { parent: "a", from: one.id, quote: "some\nquote", model: "opus" });
  const c = await ask(id, "c", "right", { parent: "a", from: one.id });
  const a = await ask(id, "a", "three");
  assert.deepEqual(b.got.seen, ["one", "> some\n> quote\n\nleft"]);
  assert.deepEqual(c.got.seen, ["one", "right"]);
  assert.deepEqual(a.got.seen, ["one", "two", "three"]);
  assert.equal(b.got.model, "opus"); assert.ok(b.got.forked);
  assert.equal(a.got.key, false, "API key must not reach Claude, or it bills the API");
});
test("a lost session is rebuilt from the saved text", async () => {
  const { id } = await post("maps");
  const one = await ask(id, "a", "first"); await ask(id, "a", "second");
  for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  const b = await ask(id, "b", "after", { parent: "a", from: one.id });
  assert.equal(b.got.seen.length, 1);
  assert.match(b.got.seen[0], /<earlier_conversation>[\s\S]*first[\s\S]*after$/); assert.doesNotMatch(b.got.seen[0], /second/);
  const again = await ask(id, "b", "more"); assert.equal(again.got.seen.length, 2);
});
test("stop, failure, busy and retry", async () => {
  const { id } = await post("maps");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "SLOW", model: "haiku" });
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "haiku" })).code, 409);
  await post(`maps/${id}/stop`, { node: "a" });
  assert.equal((await settle(id, "a")).status, "stopped");
  assert.deepEqual((await ask(id, "a", "next")).got.seen, ["SLOW", "next"], "stopping keeps the context");
  const f = await ask(id, "a", "FAIL"); assert.equal(f.status, "failed"); assert.equal(f.error, "Plan limit reached");
  assert.equal((await post(`maps/${id}/retry`, { node: "a" })).code, 200);
  assert.equal((await settle(id, "a")).status, "failed");
});
test("delete removes a chat and its branches, and the first chat removes the map", async () => {
  const { id } = await post("maps");
  const a = await ask(id, "a", "1"), b = await ask(id, "b", "2", { parent: "a", from: a.id });
  await ask(id, "c", "3", { parent: "b", from: b.id });
  await post(`maps/${id}/delete`, { node: "b" }); assert.deepEqual(saved(id).nodes.map(n => n.id), ["a"]);
  await post(`maps/${id}/delete`, { node: "a" }); assert.ok(!fs.existsSync(path.join(data, id + ".json")));
});
test("maps can be renamed before the first prompt and deleted with their contents", { skip: !process.env.BLUETREE_SERVER && "desktop feature" }, async () => {
  const { id } = await post("maps"), { id: empty } = await post("maps");
  const action = (name, body) => post(`maps/${id}/${name}`, body);
  const list = async () => (await (await fetch(`${base}/api/maps`)).json()).maps;
  assert.equal((await action("rename", { title: "   " })).code, 400);
  assert.equal((await action("rename", { title: "  Project notes  " })).title, "Project notes");
  assert.equal(saved(id).title, "Project notes");
  assert.equal((await action("prompt", { node: "a", prompt: "SLOW", model: "haiku" })).code, 200);
  assert.equal((await action("delete-map")).code, 409);
  await action("stop", { node: "a" });
  await settle(id, "a");
  assert.equal((await list()).find(m => m.id === id).title, "Project notes");
  assert.equal((await action("delete-map")).code, 200);
  assert.ok(!fs.existsSync(path.join(data, id + ".json")));
  assert.equal((await action("rename", { title: "Gone" })).code, 404);
  assert.equal((await post(`maps/${empty}/delete-map`)).code, 200);
  assert.ok(!(await list()).some(m => [id, empty].includes(m.id)));
});
test("other websites and odd requests are turned away", async () => {
  assert.equal((await post("maps", {}, { origin: "https://evil.example" })).code, 403);
  assert.equal((await post("maps", {}, { "content-type": "text/plain" })).code, 415);
  const { id } = await post("maps");
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "--evil" })).code, 400);
  const raw = (p, host) => new Promise(r => http.get(base + "/", { path: p, headers: { host } }, x => { x.resume(); r(x.statusCode); }));
  assert.equal(await raw("/", "evil.example"), 403);
  assert.equal(await raw("/..%2fserver.js", new URL(base).host), 404);
});

test("import: lists saved chats, skips rewound turns, and branches from any turn with the real transcript", async () => {
  const dir = path.join(tmp, "projects", "-x"); fs.mkdirSync(dir, { recursive: true });
  const user = (uuid, parentUuid, content, more) => ({ type: "user", uuid, parentUuid, cwd: tmp, message: { content }, ...more });
  const claude = (uuid, parentUuid, text) => ({ type: "assistant", uuid, parentUuid, message: { model: "claude-opus-x", content: [{ type: "text", text }] } });
  const file = path.join(dir, "old-chat.jsonl"), body = [
    user("m", null, "hidden", { isMeta: true }), user("1", "m", "first<system-reminder>no</system-reminder>"), claude("2", "1", "A"),
    user("x", "2", "rewound"), claude("y", "x", "B"),
    user("3", "2", "second"), claude("4", "3", "C"), { type: "user", isSidechain: true, uuid: "s", parentUuid: null, message: { content: "helper" } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(file, body);
  const { sessions } = await (await fetch(base + "/api/sessions")).json();
  assert.deepEqual(sessions.map(s => [s.id, s.title, s.folder]), [["old-chat", "first", tmp]]);
  const { id } = await post("import", { session: "old-chat" }), [node] = saved(id).nodes;
  assert.deepEqual(node.turns.map(t => [t.prompt, t.reply, t.model]), [["first", "A", "opus"], ["second", "C", "opus"]]);
  const b = await ask(id, "b", "aside", { parent: node.id, from: node.turns[0].id });
  assert.deepEqual(b.got.seen, ["hidden", "first<system-reminder>no</system-reminder>", "aside"]);
  const on = await ask(id, node.id, "third"); assert.ok(on.got.seen.includes("second") && on.got.forked);
  assert.equal(fs.readFileSync(file, "utf8"), body, "the original must not change");
  assert.deepEqual(fs.readdirSync(path.join(data, "imports")).filter(f => f.startsWith("cut-")), []);
  assert.equal((await post("import", { session: "../../etc" })).code, 400);
});

const waiting = async (map, node) => {
  for (let i = 0; i < 100; i++) { const r = await fetch(`${base}/api/maps/${map}/events`), rd = r.body.getReader(), d = JSON.parse(new TextDecoder().decode((await rd.read()).value).slice(6)); rd.cancel();
    const a = d.map.nodes.find(n => n.id === node)?.turns.at(-1).asks; if (a?.length) return a[0]; await new Promise(r => setTimeout(r, 30)); }
  throw Error("never asked");
};
test("approvals, questions and plans reach Claude as answered", async () => {
  const { id } = await post("maps"), go = async (prompt, reply) => {
    await post(`maps/${id}/prompt`, { node: "a", prompt, model: "opus" }); const a = await waiting(id, "a");
    const r = await post(`maps/${id}/answer`, { node: "a", ask: a.id, ...reply }); return { a, r, t: r.code === 200 ? await settle(id, "a") : null };
  };
  let x = await go("BASH", { allow: true, offer: 0 });
  assert.deepEqual(x.a.offers, [{ rules: ["Bash(ls)"], where: "localSettings" }]);
  let got = JSON.parse(x.t.reply).answer; assert.equal(got.behavior, "allow"); assert.equal(got.updatedPermissions[0].type, "addRules"); assert.deepEqual(x.t.asks, []);
  x = await go("BASH", { allow: false, message: "use rg" }); assert.deepEqual(JSON.parse(x.t.reply).answer, { behavior: "deny", message: "use rg" });
  x = await go("QUESTION", { allow: true }); assert.equal(x.r.code, 400);
  await post(`maps/${id}/answer`, { node: "a", ask: x.a.id, allow: true, answers: { "Red?": "No" } });
  assert.deepEqual(JSON.parse((await settle(id, "a")).reply).answer.updatedInput.answers, { "Red?": "No" });
  x = await go("PLAN", { allow: true, edits: true }); assert.equal(JSON.parse(x.t.reply).answer.updatedPermissions[0].mode, "acceptEdits"); assert.equal(x.t.mode, "acceptEdits");
});
test("agent, effort, mode and tools are passed on, and an agent change sticks", async () => {
  const { id } = await post("maps");
  const a = await ask(id, "a", "1", { mode: "plan", effort: "high", toolset: "none" });
  assert.deepEqual([a.got.mode, a.got.effort, a.got.tools, a.got.snapshot], ["plan", "high", "", null]);
  assert.deepEqual((({ agent, snapshot }) => [agent, snapshot])((await ask(id, "a", "2", { agent: "reviewer" })).got), ["reviewer", "off"]);
  assert.equal((await ask(id, "a", "3", { agent: "reviewer" })).got.snapshot, "off");
  for (const bad of [{ mode: "bypassPermissions" }, { agent: "--evil" }, { effort: "x" }, { toolset: "constructor" }])
    assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "opus", ...bad })).code, 400);
});
test("catalogue lists what is set up, without secrets, and the folder can be chosen before starting", async () => {
  const { id } = await post("maps"), r = await (await fetch(`${base}/api/maps/${id}/catalog`)).text(), c = JSON.parse(r);
  assert.deepEqual([c.agents[0].name, c.commands[0].name, c.servers[0]], ["reviewer", "ping", { name: "demo", status: "connected", tools: 2 }]); assert.doesNotMatch(r, /secret/);
  assert.equal((await post(`maps/${id}/folder`, { folder: data })).folder, data);
  assert.equal((await post(`maps/${id}/folder`, { folder: "/no/such" })).code, 400);
  await ask(id, "a", "1"); assert.equal((await post(`maps/${id}/folder`, { folder: tmp })).code, 409);
});

test("agents get their own card, take messages while they work, and carry on alone afterwards", async () => {
  const { id } = await post("maps");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "opus" });
  let sub;
  for (let i = 0; i < 60 && !(sub = saved(id).nodes.find(n => n.sub)); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(sub.parent, "a"); assert.equal(sub.sub.type, "Explore"); assert.equal(sub.turns[0].prompt, "look");
  await new Promise(r => setTimeout(r, 200));
  assert.equal(saved(id).nodes[0].turns[0].status, "running", "the chat stays open while its agent works");
  assert.equal((await post(`maps/${id}/prompt`, { node: sub.id, prompt: "hello agent", model: "haiku" })).code, 200);
  const t = await settle(id, sub.id); await settle(id, "a");
  assert.equal(t.sent, "passed"); assert.equal(t.reply, "got: hello agent"); assert.equal(t.model, "haiku");
  assert.equal(saved(id).nodes.find(n => n.sub).turns[0].reply, "on it");
  const next = await ask(id, sub.id, "and now?", { agent: "Explore" });
  assert.deepEqual(next.got.seen, ["AGENT CONTEXT", "and now?"], "it has its own context and none of the parent's");
  assert.equal(next.got.agent, "Explore");
  const main = await ask(id, "a", "back"); assert.deepEqual(main.got.seen, ["AGENT", "back"]);
});
test("one agent can be stopped by itself", async () => {
  const { id } = await post("maps");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "opus" });
  let sub;
  for (let i = 0; i < 60 && !(sub = saved(id).nodes.find(n => n.sub)); i++) await new Promise(r => setTimeout(r, 50));
  await post(`maps/${id}/stop`, { node: sub.id });
  assert.equal((await settle(id, sub.id)).status, "stopped");
  assert.equal(saved(id).nodes[0].turns[0].status, "running");
  await post(`maps/${id}/stop`, { node: "a" });
  assert.notEqual((await settle(id, "a")).status, "failed");
});
test("a prompt can be named, renamed and unnamed", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const { id } = await post("maps"), one = await ask(id, "nm", "a long first prompt"), two = await ask(id, "nm", "and the second");
  const name = (turn, name) => post(`maps/${id}/name`, { turn, name }), names = () => saved(id).nodes[0].turns.map(t => t.name);
  assert.equal((await name(one.id, "  Zebra\n plan ")).name, "Zebra plan"); await name(two.id, "Follow-up"); assert.deepEqual(names(), ["Zebra plan", "Follow-up"]);
  const found = (await post("search", { query: "zebra" })).results; assert.deepEqual(found.map(r => [r.turn, r.field, r.chatTitle]), [[one.id, "Name", "Zebra plan"]]);
  assert.equal((await post("search", { query: "second" })).results.find(r => r.turn === two.id).chatTitle, "Zebra plan");
  assert.equal(saved(id).nodes[0].turns[0].prompt, "a long first prompt");
  assert.equal((await name(one.id, "")).name, null); assert.deepEqual(names(), [undefined, "Follow-up"]);
  assert.equal((await name("nope", "x")).code, 404); assert.equal((await name(one.id)).code, 400);
});
test("maps can be starred and sorted into folders", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const { id } = await post("maps"), { id: other } = await post("maps"), was = saved(id).updated;
  const list = async () => (await fetch(`${base}/api/maps`)).json(), find = async map => (await list()).maps.find(m => m.id === map);
  const f = await post("folders", { name: "  Trips\n abroad " }); assert.equal(f.name, "Trips abroad"); const b = await post("folders", { name: "books" });
  assert.deepEqual((await list()).folders.map(f => f.name), ["books", "Trips abroad"]);
  assert.equal((await post("folders", { name: "TRIPS abroad" })).code, 409); assert.equal((await post("folders", { name: " " })).code, 400);
  assert.equal((await post(`maps/${id}/star`, { on: true })).code, 200); assert.equal((await post(`maps/${id}/star`)).code, 400);
  assert.equal((await post(`maps/${id}/group`, { group: f.id })).code, 200); assert.equal((await post(`maps/${id}/group`, { group: "nope" })).code, 404); await post(`maps/${other}/group`, { group: f.id });
  assert.deepEqual((({ star, group, updated }) => [star, group, updated])(await find(id)), [true, f.id, was], "sorting does not move it up the list");
  assert.equal(saved(id).star, true); assert.equal((await post(`folders/${f.id}`, { name: "Travel" })).name, "Travel"); assert.equal((await post("folders/nope", { name: "x" })).code, 404);
  // Work on it and a new name leave it where it is.
  await ask(id, "st", "hello"); await post(`maps/${id}/rename`, { title: "Rome" }); assert.deepEqual((({ star, group, title }) => [star, group, title])(await find(id)), [true, f.id, "Rome"]);
  assert.equal((await post(`folders/${f.id}/delete`)).code, 200); assert.equal((await find(id)).group, null); assert.equal((await find(other)).group, null); assert.equal(saved(id).group, undefined); assert.equal((await find(id)).star, true);
  await post(`maps/${id}/star`, { on: false }); assert.equal(saved(id).star, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "page/folders.json"))), [{ id: b.id, name: "books" }]);
});
test("a window hears about its list of maps, with what each one is doing", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const ctl = new AbortController(), heard = [], r = await fetch(`${base}/api/window/win9`, { signal: ctl.signal });
  (async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of r.body) { buf += dec.decode(c, { stream: true }); const parts = buf.split("\n\n"); buf = parts.pop(); for (const p of parts) { const m = /^event: maps\ndata: (.*)$/s.exec(p); if (m) heard.push(JSON.parse(m[1])); } } } catch {} })();
  const until = async f => { for (let i = 0; i < 100; i++) { if (heard.length && f(heard.at(-1))) return; await new Promise(r => setTimeout(r, 30)); } throw Error("not told"); };
  const { id } = await post("maps"); await until(l => l.maps.some(m => m.id === id && !m.state));
  const f = await post("folders", { name: "Told" }); await until(l => l.folders.some(x => x.id === f.id)); await post(`maps/${id}/group`, { group: f.id }); await until(l => l.maps.find(m => m.id === id).group === f.id);
  const { id: turn } = await ask(id, "wl", "hi"); await until(l => l.maps[0].id === id && l.maps[0].state === "done"); await post(`maps/${id}/seen`, { turns: [turn] }); await until(l => !l.maps[0].state);
  await post(`maps/${id}/delete-map`); await until(l => !l.maps.some(m => m.id === id)); await post(`folders/${f.id}/delete`); ctl.abort();
});
test("cards can be colored and text highlighted, recolored and cleared", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one two one");
  const node = () => saved(id).nodes[0], marks = () => node().turns[0].marks.map(h => [h.part, h.text, h.at, h.color]);
  assert.equal((await post(`maps/${id}/color`, { turns: [one.id], color: "blue" })).code, 200);
  assert.equal((await ask(id, "a", "more")).color, "blue", "the next turn keeps the color");
  await post(`maps/${id}/color`, { turns: [one.id], color: null }); assert.deepEqual(node().turns.map(t => t.color), [null, "blue"]);
  const mark = more => post(`maps/${id}/highlight`, { turn: one.id, ...more });
  await mark({ part: "prompt", text: "one", at: 7, color: "pink" }); await mark({ part: "reply", text: "seen", at: 2, color: "green" });
  assert.deepEqual(marks(), [["prompt", "one", 7, "pink"], ["reply", "seen", 2, "green"]]);
  await mark({ part: "prompt", text: "two one", at: 4, color: "yellow" });
  assert.deepEqual(marks(), [["reply", "seen", 2, "green"], ["prompt", "two one", 4, "yellow"]], "a highlight replaces those it covers");
  const [first] = node().turns[0].marks;
  await mark({ id: first.id, color: "blue" }); assert.equal(marks()[0][3], "blue");
  await mark({ remove: [first.id] }); assert.equal(marks().length, 1);
  assert.deepEqual((await ask(id, "a", "next")).got.seen, ["one two one", "more", "next"], "Claude does not see highlights");
  await mark({ part: "reply", text: "x", at: 0, color: "#12ab9f" }); assert.equal(marks().at(-1)[3], "#12ab9f");
  for (const bad of [{ color: "url(x)" }, { color: "#12ab9f;x" }, { color: "#FFF" }, { part: "tools" }, { at: -1 }, { text: " " }])
    assert.equal((await mark({ part: "reply", text: "x", at: 0, color: "blue", ...bad })).code, 400);
  assert.equal((await post(`maps/${id}/color`, { turns: [one.id], color: "nope" })).code, 400);
});
test("attachments: Claude gets images, PDFs and text, odd files stay harmless, and deleting cleans up", async () => {
  const { id } = await post("maps");
  const up = async (name, body, part = "", headers = {}) => { const r = await fetch(`${base}/api/maps/${id}/files${part}?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/octet-stream", ...headers }, body }); return { code: r.status, ...(await r.json()) }; };
  const png = Buffer.from("\x89PNG\r\n\x1a\n1234", "latin1"), jpg = Buffer.from("\xff\xd8\xff123456789", "latin1");
  const image = await up("wrong.txt", png), pdf = await up("a.pdf", "%PDF-1.4 hello"), note = await up("../../né.md", "# hi"), bin = await up("x.zip", Buffer.from([80, 75, 0, 255])), page = await up("p.html", "<script>1</script>");
  assert.deepEqual([image.type, pdf.type, note.type, note.name], ["image/png", "application/pdf", "", "né.md"]);
  assert.equal((await up("v", jpg, "/" + image.id)).view, true); assert.equal((await up("v", "no", "/" + pdf.id)).code, 400);
  assert.equal((await up("x", "x", "", { origin: "https://evil.example" })).code, 403); assert.equal((await up("x", "x", "", { "content-type": "text/plain" })).code, 415);
  const one = await ask(id, "a", "", { files: [image.id, pdf.id, note.id, bin.id] }), b = one.got.blocks;
  assert.equal(one.prompt, "See the attached files."); assert.deepEqual(one.files.map(f => f.name), ["wrong.txt", "a.pdf", "né.md", "x.zip"]);
  assert.deepEqual(b.map(x => x.type), ["image", "document", "text", "text", "text"]);
  assert.deepEqual([b[0].source.media_type, b[0].source.data], ["image/jpeg", jpg.toString("base64")], "the smaller copy is what Claude sees");
  assert.match(b[2].text, /# hi/); assert.match(b[3].text, /x\.zip \(open it/); assert.equal(b[4].text, one.prompt); assert.equal(one.got.dir, path.join(data, "files", id));
  const get = async (f, q = "") => { const r = await fetch(`${base}/api/maps/${id}/files/${f.id}${q}`); return [r.headers.get("content-type"), r.headers.get("content-disposition").split(";")[0], Buffer.from(await r.arrayBuffer())]; };
  assert.deepEqual(await get(image), ["image/png", "inline", png]); assert.deepEqual((await get(image, "?view"))[2], jpg);
  assert.deepEqual((await get(page)).slice(0, 2), ["application/octet-stream", "attachment"]);
  assert.equal((await ask(id, "a", "next")).got.blocks, undefined, "files are sent once, the session remembers them");
  for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  assert.equal((await ask(id, "b", "again", { parent: "a", from: one.id })).got.blocks[0].type, "image", "and sent again if the session is lost");
  for (const bad of [["../" + image.id], ["nope"], [7]]) assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "opus", files: bad })).code, 400);
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "", model: "opus" })).code, 400);
  await post(`maps/${id}/delete`, { node: "a" }); assert.ok(!fs.existsSync(path.join(data, "files", id)));
});
test("what Claude shows is copied, so it outlives the file, and pages are walled off", async () => {
  const { id } = await post("maps"); fs.writeFileSync(path.join(tmp, "key.txt"), "secret");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "SHOW", model: "opus" }); const t = await settle(id, "a");
  assert.deepEqual(Object.keys(t.shown), ["my chart.svg"], "only pictures, pages and PDFs that exist, and none that are in code");
  assert.deepEqual(t.tools.map(s => [s.name, s.pics[0].name, s.images, s.shows]), [["mcp__shots__take", "shots__take-1.png", undefined, undefined], ["Read", "Read-1.png", undefined, undefined], ["Artifact", "page.html", undefined, undefined]]);
  assert.equal(t.tools[0].pics[0].type, "image/png");
  fs.rmSync(path.join(tmp, "my chart.svg")); fs.rmSync(path.join(tmp, "page.html"));
  const get = f => fetch(`${base}/api/maps/${id}/files/${f.id}`), svg = await get(t.shown["my chart.svg"]), page = await get(t.tools[2].pics[0]);
  assert.equal(svg.headers.get("content-type"), "image/svg+xml"); assert.match(svg.headers.get("content-security-policy"), /^sandbox;/); assert.match(await svg.text(), /teal/);
  assert.equal(page.headers.get("content-type"), "application/octet-stream", "a page never runs as part of this app");
  assert.match((await fetch(base + "/frame.html")).headers.get("content-security-policy"), /^sandbox (?!.*same-origin)/);
  assert.equal((await fetch(base + "/api/maps", { headers: { origin: "null" } })).status, 403, "pages cannot ask the server for anything");
  await post(`maps/${id}/retry`, { node: "a" }); await settle(id, "a");
  assert.equal(fs.readdirSync(path.join(data, "files", id)).length, 4, "trying again replaces the copies");
  await post(`maps/${id}/delete`, { node: "a" }); assert.ok(!fs.existsSync(path.join(data, "files", id)));
});
test("usage: every call is counted once, agents apart, retries added, and older turns are looked up", async () => {
  const { id } = await post("maps"), a = await ask(id, "a", "SPEND");
  const once = { calls: 2, fresh: 4, read: 1200, write: 1030, out: 250, think: 40, first: 1102, cost: 0.25 };
  assert.deepEqual(a.spent, once); assert.deepEqual([a.tokens, a.window], [1332, 5000]);
  await post(`maps/${id}/prompt`, { node: "b", prompt: "SPEND FAIL", model: "haiku", parent: "a", from: a.id }); await settle(id, "b");
  await post(`maps/${id}/retry`, { node: "b" }); const b = await settle(id, "b");
  assert.deepEqual(b.spent, { calls: 4, fresh: 8, read: 2400, write: 2060, out: 500, think: 80, first: 1102, cost: 0.5 }, "what a failed try used still counts");
  await post(`maps/${id}/prompt`, { node: "c", prompt: "AGENT", model: "haiku" }); await new Promise(r => setTimeout(r, 300));
  const agent = saved(id).nodes.find(n => n.sub); await post(`maps/${id}/stop`, { node: agent.id }); const t = await settle(id, agent.id);
  assert.deepEqual(t.spent, { calls: 1, fresh: 1, read: 0, write: 900, out: 60, think: 10, first: 901 }, "the final counts come from the agent's transcript");
  await post(`maps/${id}/stop`, { node: "c" }); await settle(id, "c");

  const usage = output_tokens => ({ input_tokens: 5, cache_read_input_tokens: 10, output_tokens }), dir = path.join(tmp, "projects", "-u"); fs.mkdirSync(dir, { recursive: true });
  const e = (type, uuid, parentUuid, message) => JSON.stringify({ type, uuid, parentUuid, cwd: tmp, message });
  fs.writeFileSync(path.join(dir, "used-chat.jsonl"), [e("user", "1", null, { content: "one" }), e("assistant", "2", "1", { id: "x", usage: usage(1), content: [{ type: "text", text: "A" }] }), e("assistant", "3", "2", { id: "x", usage: usage(7), content: [{ type: "text", text: "B" }] }),
    e("user", "4", "3", { content: "two" }), e("assistant", "5", "4", { id: "y", usage: usage(9), content: [{ type: "text", text: "C" }] })].join("\n") + "\n");
  const old = (await post("import", { session: "used-chat" })).id; assert.deepEqual(saved(old).nodes[0].turns.map(t => t.spent.out), [7, 9]);
  // A map from before usage was counted: started afresh on a copy of the data, so the server reads it from disk.
  const copy = path.join(tmp, "d2"); fs.cpSync(data, copy, { recursive: true }); const f = path.join(copy, old + ".json"), m = JSON.parse(fs.readFileSync(f)); for (const t of m.nodes[0].turns) delete t.spent;
  m.nodes.push({ id: "z", parent: null, from: null, turns: [{ ...m.nodes[0].turns[0], id: "z1", cut: undefined, session: "used-chat" }, { ...m.nodes[0].turns[0], id: "z2", cut: undefined }] }); fs.writeFileSync(f, JSON.stringify(m));
  const s2 = spawn(PROGRAM, [...START, tmp, "--port", "0"], { env: { ...process.env, IDEA_FLOW_DATA: copy, CLAUDE_CONFIG_DIR: tmp } });
  try {
    const at = await new Promise(r => s2.stdout.on("data", d => { const x = /http:\S+/.exec(d); if (x) r(x[0]); })), stop = new AbortController();
    await fetch(`${at}/api/maps/${old}/events`, { signal: stop.signal }); let got;
    for (let i = 0; i < 60 && !got?.every(x => x !== undefined); i++) { await new Promise(r => setTimeout(r, 50)); got = JSON.parse(fs.readFileSync(f)).nodes.flatMap(n => n.turns).map(t => t.spent && t.spent.out); }
    stop.abort(); assert.deepEqual(got, [7, 9, 9, null], "and what cannot be found is marked as unknown");
  } finally { s2.kill(); }
});
test("combine: one chat is carried on, the others come as text once, and summaries can fail, stop and be retried", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "root"), two = await ask(id, "a", "main line");
  const b = await ask(id, "b", "left one", { parent: "a", from: one.id }), c = await ask(id, "c", "right one", { parent: "b", from: b.id });
  const look = async (from, ...ids) => { const r = await fetch(`${base}/api/maps/${id}/combine?from=${from}&with=${ids}`); return { code: r.status, ...(await r.json()) }; };
  assert.deepEqual((await look(two.id, c.id)).chats.map(x => [x.from, x.title, x.turns]), [[c.id, "right one", 2]], "history they share is left out");
  assert.deepEqual((await look(c.id, b.id, one.id)).chats, [], "nothing to add from its own past");
  assert.equal((await look(two.id, "nope")).code, 404);
  const x = await ask(id, "x", "both", { parent: "a", from: two.id, with: [c.id, b.id] });
  assert.deepEqual(x.got.seen.slice(0, 2), ["root", "main line"]); assert.equal(x.got.seen.length, 3); assert.equal(x.with.length, 1, "b is part of c");
  const told = x.got.seen[2]; assert.match(told, /^<combined_chats>[\s\S]*<user>\nleft one\n<\/user>[\s\S]*<user>\nright one\n[\s\S]*<\/combined_chats>\n\nboth$/); assert.doesNotMatch(told, /<user>\nroot/);
  assert.equal(x.prompt, "both"); assert.equal((await ask(id, "x", "on")).got.seen.length, 4, "it is passed on once");
  const d = await ask(id, "d", "aside", { parent: "a", from: one.id }), y = await ask(id, "y", "all", { parent: "a", from: one.id, with: [d.id, x.id] });
  assert.deepEqual(y.with.map(w => w.title), ["aside", "both"]); assert.match(y.with[1].text, /<combined_earlier title="right one">[\s\S]*left one/, "what was combined before comes along");
  assert.deepEqual((await look(x.id, c.id, b.id)).chats, [], "and is not added again");
  assert.equal((await post(`maps/${id}/prompt`, { node: "z", prompt: "/ping", model: "opus", parent: "a", from: two.id, with: [c.id] })).code, 400);

  await post(`maps/${id}/delete`, { node: "b" }); for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  assert.match((await ask(id, "x", "still?")).got.seen[0], /left one[\s\S]*right one[\s\S]*still\?$/, "it survives losing the session and the other chats");

  const n = await ask(id, "n", "NOSUM here", { parent: "a", from: one.id }), go = (node, w) => post(`maps/${id}/prompt`, { node, prompt: "short", model: "opus", parent: "a", from: two.id, with: [w], brief: true });
  await go("s", n.id); const f = await settle(id, "s"); assert.deepEqual([f.status, f.error], ["failed", 'Could not summarize "NOSUM here". limit']);
  await post(`maps/${id}/retry`, { node: "s" }); const s = await settle(id, "s"); assert.equal(s.status, "done"); assert.match(JSON.parse(s.reply).seen.at(-1), /form="summary">\nSUMMARY of \d+\n<\/chat>/);
  assert.deepEqual([s.spent.calls, s.spent.out, s.spent.cost], [1, 3, 0.5]);
  const h = await ask(id, "h", "HANG on", { parent: "a", from: one.id }); await go("t", h.id); await new Promise(r => setTimeout(r, 150)); await post(`maps/${id}/stop`, { node: "t" });
  assert.equal((await settle(id, "t")).status, "stopped");
});
test("a finished turn is unseen until the person looks at it or replies", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "1"), unseen = () => saved(id).nodes[0].turns.map(t => !!t.unseen);
  assert.deepEqual(unseen(), [true]); const was = saved(id).updated;
  await post(`maps/${id}/seen`, { turns: [one.id] }); assert.deepEqual(unseen(), [false]); assert.equal(saved(id).updated, was, "looking does not reorder the list");
  await post(`maps/${id}/retry`, { node: "a" }); assert.deepEqual(unseen(), [false], "not while it works"); await settle(id, "a"); assert.deepEqual(unseen(), [true]);
  await ask(id, "a", "FAIL"); assert.deepEqual(unseen(), [false, true], "replying counts as having read the last one, and failures show too");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "SLOW", model: "haiku" }); await post(`maps/${id}/stop`, { node: "a" }); await settle(id, "a");
  assert.deepEqual(unseen(), [false, false, false], "stopping it yourself is not news"); assert.equal((await post(`maps/${id}/seen`, {})).code, 400);
});
test("every page hears which chats on all maps are running, waiting or not viewed yet", async () => {
  const one = (await post("maps")).id, two = (await post("maps")).id, stop = new AbortController();
  const res = await fetch(`${base}/api/maps/${one}/events`, { signal: stop.signal }); let chats, buffer = "";
  (async () => { const text = new TextDecoder(); for await (const c of res.body) { buffer += text.decode(c, { stream: true }); const parts = buffer.split("\n\n"); buffer = parts.pop();
    for (const p of parts) if (p.startsWith("data: ")) { const e = JSON.parse(p.slice(6)); if (e.chats) chats = e.chats; } } })().catch(() => {});
  const states = () => (chats || []).filter(c => c.map === two).map(c => `${c.title}|${c.latest}|${c.state}`).sort();
  const until = async want => { for (let i = 0; i < 60; i++) { if (JSON.stringify(states()) === JSON.stringify(want)) return; await new Promise(r => setTimeout(r, 50)); } assert.deepEqual(states(), want); };
  const a = await ask(two, "a", "first  thing"); await until(["first thing||done"]);
  await post(`maps/${two}/prompt`, { node: "a", prompt: "SLOW", model: "haiku" }); await until(["first thing|SLOW|working"]);
  await post(`maps/${two}/stop`, { node: "a" }); await until([]);
  const b = await ask(two, "b", "FAIL", { parent: "a", from: a.id }); await until(["FAIL||failed"]);
  await post(`maps/${two}/seen`, { turns: [b.id] }); await until([]);
  await post(`maps/${two}/prompt`, { node: "c", prompt: "BASH", model: "haiku" }); await until(["BASH||needs"]);
  await post(`maps/${two}/stop`, { node: "c" }); await until([]);
  await post(`maps/${two}/prompt`, { node: "d", prompt: "AGENT", model: "haiku" }); await until(["AGENT||working"]);
  await post(`maps/${two}/delete`, { node: "a" }); await post(`maps/${two}/delete`, { node: "c" }); await post(`maps/${two}/delete`, { node: "d" }); await until([]);
  stop.abort();
});
test("boxes: branches and new turns start in the box of the turn they follow, and empty boxes go away", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one"), box = more => post(`maps/${id}/box`, { box: "x", ...more });
  const where = () => Object.fromEntries(saved(id).nodes.flatMap(n => n.turns).map(t => [t.prompt, t.box || null]));
  assert.equal((await box({ title: "nothing in it" })).code, 404);
  assert.equal((await box({ add: [one.id], title: " Ideas ", color: "#12ab9f" })).code, 200);
  assert.deepEqual(saved(id).boxes, [{ id: "x", title: "Ideas", color: "#12ab9f", ink: null, small: false }]);
  const two = await ask(id, "a", "two"), b = await ask(id, "b", "branch", { parent: "a", from: one.id });
  assert.deepEqual(where(), { one: "x", two: "x", branch: "x" });
  await box({ out: [b.id], small: true, ink: "#ffffff" });
  assert.deepEqual(where(), { one: "x", two: "x", branch: null }); assert.equal(saved(id).boxes[0].small, true); assert.equal(saved(id).boxes[0].title, "Ideas");
  await ask(id, "c", "outside", { parent: "b", from: b.id }); assert.equal(where().outside, null);
  await post(`maps/${id}/box`, { box: "y", add: [two.id] }); assert.equal(where().two, "y", "one box at a time");
  await box({ gone: true }); assert.deepEqual(saved(id).boxes.map(b => b.id), ["y"]); assert.equal(where().one, null);
  await post(`maps/${id}/box`, { box: "z", add: [b.id] }); await post(`maps/${id}/delete`, { node: "b" }); assert.deepEqual(saved(id).boxes.map(b => b.id), ["y"]);
  assert.equal((await box({ add: [one.id], color: "red;" })).code, 400); assert.equal((await post(`maps/${id}/box`, { box: "../x", add: [one.id] })).code, 400);
});

test("box changes can be undone and redone, and later changes stay", { skip: !process.env.BLUETREE_SERVER && "only the Rust version does this" }, async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one"), two = await ask(id, "b", "two"), three = await ask(id, "c", "three");
  const box = async (box, more) => { const r = await post(`maps/${id}/box`, { box, ...more }); assert.equal(r.code, 200, r.error); return r.change; };
  const undo = async change => { const r = await post(`maps/${id}/undo-box`, { change }); assert.equal(r.code, 200, r.error); return r.change; };
  const where = () => Object.fromEntries(saved(id).nodes.map(n => [n.id, n.turns[0].box])), look = () => saved(id).boxes || [];
  const made = await box("x", { add: [one.id, two.id], title: "Ideas", color: "#12ab9f", context: "Use metric units." }), full = look();
  // Removing a box: all of it comes back, and redo removes it again.
  const back = await undo(await box("x", { gone: true })); assert.deepEqual(look(), full); assert.deepEqual(where(), { a: "x", b: "x", c: null });
  const again = await undo(back); assert.deepEqual(look(), []); await undo(again); assert.deepEqual(look(), full);
  // Cards taken from another box, which that empties, go back to it.
  const moved = await box("y", { add: [one.id, two.id, three.id] }); assert.deepEqual(look().map(b => b.id), ["y"]);
  await undo(moved); assert.deepEqual(look(), full); assert.deepEqual(where(), { a: "x", b: "x", c: null });
  // Only what is as the change left it.
  const named = await box("x", { title: "Plans" }), small = await box("x", { small: true }); await box("x", { title: "Later" });
  assert.equal(await undo(named), null); assert.equal(look()[0].title, "Later"); await undo(small); assert.equal(look()[0].small, false);
  // Undoing a new box takes it away, with what joined since, and redo has that too.
  await box("x", { add: [three.id] }); const none = await undo(made); assert.deepEqual(look(), []); assert.deepEqual(where(), { a: null, b: null, c: null });
  await undo(none); assert.deepEqual(where(), { a: "x", b: "x", c: "x" }); assert.equal(look()[0].context, "Use metric units.");
  assert.equal((await post(`maps/${id}/undo-box`, {})).code, 400);
  assert.equal((await post(`maps/${id}/undo-box`, { change: { turns: {}, boxes: { q: [{ id: "q", color: "red;" }, null] } } })).code, 400);
});
test("the guide finds chats on every map, takes the page there, and boxes chats with undo", async () => {
  const { id: m1 } = await post("maps"), { id: m2 } = await post("maps");
  const one = await ask(m1, "gd-one", "How do Café loans compound?"), two = await ask(m1, "gd-two", "and mortgages", { parent: "gd-one", from: one.id }), far = await ask(m2, "gd-far", "zebra loan stripes");
  await ask(m1, "gd-one", "more"); await post(`maps/${m1}/box`, { box: "old-box", add: [two.id], title: "Old" });
  const events = [], ctl = new AbortController(), r = await fetch(`${base}/api/maps/${m1}/events?page=p1`, { signal: ctl.signal });
  (async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of r.body) { buf += dec.decode(c, { stream: true }); const parts = buf.split("\n\n"); buf = parts.pop(); for (const p of parts) if (p.startsWith("data: ")) events.push(JSON.parse(p.slice(6))); } } catch {} })();
  const until = async f => { for (let i = 0; i < 100; i++) { const x = events.findLast(f); if (x) return x; await new Promise(r => setTimeout(r, 30)); } throw Error("no such event"); };
  const heard = new Set(), guide = async (...calls) => { const q = await post("guide/ask", { prompt: "do it\n" + calls.map(c => "CALL " + JSON.stringify(c)).join("\n"), page: "p1", map: m1, chat: "gd-one", model: "haiku" }); assert.equal(q.code, 200, q.error);
    const { turn } = await until(e => e.type === "guideTurn" && e.turn.status !== "running" && !heard.has(e.turn.id)); heard.add(turn.id); assert.equal(turn.status, "done", turn.error); return { turn, ...JSON.parse(turn.reply) }; };
  const a = await guide(["search", { words: ["cafe", "loan"] }], ["outline", {}], ["read", { ids: ["gd-two"] }], ["go", { id: far.id.slice(0, 11), quote: "zebra loan" }], ["read", { ids: ["nope"] }]);
  assert.equal(a.tools, "", "it has no other tools"); assert.match(a.got[2], /^3 chats match[\s\S]*in the prompt: \.\.\.How do Café loans compound\?[\s\S]*zebra/); assert.match(a.got[3], /open now[\s\S]*"How do Café[\s\S]*\n  - "and mortgages" \(chat gd-two\).*in box "Old"/);
  assert.match(a.got[4], /and mortgages/); assert.match(a.got[6], /^ERROR There is no chat/); assert.match(a.seen[0], /open map is "How do Café[\s\S]*at the chat/);
  const went = await until(e => e.type === "guideGo"); assert.deepEqual([went.map, went.turn, went.quote], [m2, far.id, "zebra loan"]);
  const boxes = m => { const s = saved(m); return Object.fromEntries(s.nodes.map(n => [n.id, [...new Set(n.turns.map(t => s.boxes?.find(b => b.id === t.box)?.title))].join()])); };
  const b = await guide(["box", { name: "Money", chats: ["gd-one", "gd-two", "gd-far"] }]);
  assert.match(b.got[2], /and mortgages" from "Old"/); assert.deepEqual([boxes(m1), boxes(m2)], [{ "gd-one": "Money", "gd-two": "Money" }, { "gd-far": "Money" }]); assert.ok(b.turn.undo);
  assert.equal(b.seen.length, 2, "it remembers what was said before");
  await post(`maps/${m2}/box`, { box: "mine", add: [far.id], title: "Mine" });
  assert.equal((await post("guide/undo", { turn: b.turn.id })).code, 200);
  assert.deepEqual([boxes(m1), boxes(m2)], [{ "gd-one": "", "gd-two": "Old" }, { "gd-far": "Mine" }], "undo leaves later changes alone");
  assert.equal((await post("guide/undo", { turn: b.turn.id })).code, 404);
  assert.equal((await post("guide/go", { id: "go-gd-two", page: "p1" })).code, 200); assert.equal((await post("guide/go", { id: "gone", page: "p1" })).code, 404);
  assert.equal((await fetch(a.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404, "its tools work only while it does");
  assert.equal((await post("guide/ask", { prompt: "x", page: "p1", model: "--evil" })).code, 400);
  if (process.env.BLUETREE_SERVER) {
    const boxed = await guide(["box_turns", { name: "First prompts", turns: [one.id, two.id] }]);
    const map = saved(m1), frame = map.boxes.find(b => b.title === "First prompts");
    assert.equal(frame.turnsOnly, true);
    assert.deepEqual(map.nodes.find(n => n.id === "gd-one").turns.map(t => t.box ?? null), [frame.id, null]);
    assert.equal(map.nodes.find(n => n.id === "gd-two").turns[0].box, frame.id);
    assert.equal((await post("guide/undo", { turn: boxed.turn.id })).code, 200);
    assert.deepEqual(boxes(m1), { "gd-one": "", "gd-two": "Old" });
    const colors = () => Object.fromEntries(saved(m1).nodes.map(n => [n.id, n.turns.map(t => t.color ?? null)])), more = saved(m1).nodes.find(n => n.id === "gd-one").turns[1].id;
    await post(`maps/${m1}/color`, { turns: [two.id], color: "#aabbcc" });
    const c = await guide(["color_cards", { ids: ["gd-one", two.id], color: "#6DB8FF" }], ["color_cards", { ids: ["gd-one"], color: "blue" }], ["color_cards", { ids: ["gd-one"], color: "" }]);
    assert.deepEqual(colors(), { "gd-one": ["#6db8ff", "#6db8ff"], "gd-two": ["#6db8ff"] }); assert.deepEqual(boxes(m1), { "gd-one": "", "gd-two": "Old" }, "boxes stay");
    assert.match(c.got[3], /^ERROR Give the color/); assert.match(c.got[4], /^ERROR Give a color/);
    const told = await until(e => e.type === "color" && e.color === "#6db8ff"); assert.deepEqual(told.turns, [one.id, more, two.id]);
    await post(`maps/${m1}/color`, { turns: [more], color: "pink" });
    assert.equal((await post("guide/undo", { turn: c.turn.id })).code, 200);
    assert.deepEqual(colors(), { "gd-one": [null, "pink"], "gd-two": ["#aabbcc"] }, "undo brings colors back and leaves later ones alone");
    await ask(m1, "gd-three", "both together", { parent: "gd-one", from: one.id, with: [two.id] });
    await post("saved", { values: { ["archived:" + m1]: JSON.stringify([two.id, more, "gone"]), ["cards:" + m1]: "[]" } });
    const look = await guide(["outline", {}], ["outline", { brief: true }], ["search", { words: ["mortgages"] }], ["read", { ids: ["gd-two"] }], ["color_cards", { ids: ["gd-two"], color: "none" }]);
    assert.match(look.got[2], /\(chat gd-two\).*in box "Old".*, color #aabbcc, archived\n/); assert.match(look.got[2], /: more, color #ff8fc7\n/, "in the middle of a card nothing is archived");
    assert.match(look.got[3], /"both together" \(chat gd-three\).*, combined with "and mortgages" \(chat gd-two\) up to turn /);
    assert.match(look.got[4], /color #aabbcc, archived\. Has/); assert.match(look.got[5], /color #aabbcc, archived\n/); assert.equal(colors()["gd-two"][0], null);
    await post("saved", { values: { ["cards:" + m1]: JSON.stringify([[more, false], [two.id, true]]) } });
    const up = async (name, body) => (await fetch(`${base}/api/maps/shared/files?name=${name}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body })).json();
    const facts = await up("facts.md", "# the sky is green"), zip = await up("x.zip", Buffer.from([80, 75, 0, 255]));
    assert.match((await guide(["contexts", { map: m2 }])).got[2], /There is no shared context/);
    await post("context", { text: "Use metres." }); await post(`maps/${m1}/context`, { text: "Loans only" }); await post(`maps/${m1}/box`, { box: "old-box", context: "Rates of 2026", files: [facts.id, zip.id] });
    const ctx = await guide(["contexts", {}], ["contexts", { map: m2 }], ["contexts", { file: facts.id.slice(0, 11) }], ["contexts", { file: zip.id }], ["contexts", { file: "../../guide" }], ["outline", {}],
      ["change_box", { box: "old-box", remove: true }], ["unbox", { chats: ["gd-two"] }], ["box", { name: "Else", chats: ["gd-one", "gd-two"] }], ["box", { name: "Old", chats: ["gd-two"] }]);
    assert.match(ctx.got[2], /=== For every chat, on all maps\nUse metres\.\n\n=== For the chats on map [\s\S]*Loans only\n\n=== For the chats in box "Old" [\s\S]*Rates of 2026\nFiles:\n- facts\.md \(file /);
    assert.match(ctx.got[3], /metres/); assert.doesNotMatch(ctx.got[3], /Loans|Rates/); assert.equal(ctx.got[4], "# the sky is green"); assert.match(ctx.got[5], /^ERROR x\.zip is not a text file/); assert.match(ctx.got[6], /^ERROR There is no context file/);
    assert.match(ctx.got[7], /context for every chat[\s\S]*open now[\s\S]*Tree of .*, has context:\nBox "Old" .*, has context/);
    for (const x of ctx.got.slice(8, 11)) assert.match(x, /^ERROR Nothing was changed\. This would remove box "Old" and delete its shared context/); assert.match(ctx.got[11], /used the existing/);
    assert.equal(boxes(m1)["gd-two"], "Old"); assert.equal(boxes(m1)["gd-one"], "");
    const rid = await guide(["change_box", { box: "old-box", remove: true, delete_context: true }]); assert.equal(saved(m1).boxes?.length ?? 0, 0);
    assert.equal((await post("guide/undo", { turn: rid.turn.id })).code, 200); assert.deepEqual([saved(m1).boxes[0].context, saved(m1).boxes[0].files.length], ["Rates of 2026", 2], "undo brings the context back");
    await post("context", { text: "" });
    const split = await guide(["outline", {}]); assert.match(split.got[2], /: more, color #ff8fc7, archived as a card from here on\n/); assert.doesNotMatch(split.got[2], /\(chat gd-two\).*, archived\n/, "joined onto another card");
  }
  await post("guide/clear"); assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, "guide/guide.json"))).turns, []); ctl.abort(); await post(`maps/${m1}/delete-map`);
});

test("shared context reaches every chat with its next prompt, once, and boxes add their own", async () => {
  const { id } = await post("maps"), { id: other } = await post("maps"), every = text => post("context", { text }), box = more => post(`maps/${id}/box`, { box: "x", ...more });
  const note = t => t.got.blocks?.find(b => b.text?.startsWith("<shared_context>"))?.text;
  const one = await ask(id, "a", "one"); assert.equal(note(one), undefined, "nothing to say, nothing sent");
  assert.equal((await every(" Use metres. ")).code, 200); assert.equal(fs.readFileSync(path.join(data, "context.md"), "utf8"), "Use metres.");
  const two = await ask(id, "a", "two"); assert.match(note(two), /<for_every_chat>\nUse metres\.\n/); assert.equal(two.prompt, "two"); assert.equal(two.told.every, "Use metres.");
  const three = await ask(id, "a", "three"); assert.equal(note(three), undefined, "sent once"); assert.equal(three.told, undefined);
  assert.match(note(await ask(id, "b", "b", { parent: "a", from: one.id })), /metres/, "a branch from before it was written"); assert.equal(note(await ask(id, "c", "c", { parent: "a", from: two.id })), undefined, "a branch that has it");
  assert.match(note(await ask(other, "o", "o")), /metres/, "on every map");
  await box({ add: [three.id], title: "Tax" }); assert.equal(note(await ask(id, "a", "plain box")), undefined); await box({ context: "Only 2026." });
  const four = await ask(id, "a", "four"); assert.match(note(four), /metres[\s\S]*named "Tax"[\s\S]*Only 2026/); assert.equal(note(await ask(other, "o", "o2")), undefined, "only for chats in the box");
  await every("Use feet."); const five = await ask(id, "a", "five"); assert.match(note(five), /feet[\s\S]*Only 2026/); assert.doesNotMatch(note(five), /metres/);
  await box({ out: [five.id] }); const six = await ask(id, "a", "six"); assert.match(note(six), /feet[\s\S]*<for_this_group>\(empty\)/, "out of the box");
  for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  assert.match(note(await ask(id, "a", "seven")), /feet/, "again when the session was lost");
  await every(""); assert.match(note(await ask(id, "a", "/cmd")), /<for_every_chat>\(empty\)/); assert.match(note(await ask(id, "a", "eight")), /\(empty\)/, "again after a command"); assert.equal(note(await ask(id, "a", "nine")), undefined);
  assert.equal((await every("x".repeat(50001))).code, 413); assert.equal((await every(5)).code, 400); assert.equal((await post("context", { text: "x" }, { origin: "https://evil.example" })).code, 403);
});
test("shared context can hold files, and each chat is shown them once", async () => {
  const { id } = await post("maps"), png = Buffer.from("\x89PNG\r\n\x1a\n1234", "latin1");
  const up = async (name, body) => (await fetch(`${base}/api/maps/shared/files?name=${name}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body })).json();
  const logo = await up("logo.png", png), facts = await up("facts.md", "# the sky is green"), zip = await up("x.zip", Buffer.from([80, 75, 0, 255])), note = t => t.got.blocks?.find(b => b.text?.startsWith("<shared_context>"))?.text;
  const kinds = t => (t.got.blocks || []).map(b => b.type);
  assert.equal((await post("context", { text: "", files: [logo.id, facts.id] })).code, 200);
  const one = await ask(id, "a", "one"); assert.deepEqual(kinds(one), ["image", "text", "text", "text"]); assert.equal(one.got.blocks[0].source.data, png.toString("base64")); assert.match(one.got.blocks[1].text, /sky is green/);
  assert.match(note(one), /<for_every_chat>\nFiles:\n- .*logo\.png \(shown above\)\n- .*facts\.md \(shown above\)/); assert.deepEqual(one.told.everyFiles.map(f => f.name), ["logo.png", "facts.md"]);
  assert.equal(one.got.dir, path.join(data, "files/shared", logo.id), "it may open these files, and no others from there");
  assert.equal(note(await ask(id, "a", "two")), undefined, "sent once");
  await post("context", { text: "Hi" }); const three = await ask(id, "a", "three"); assert.deepEqual(kinds(three), ["text", "text"], "new text does not send the files again"); assert.match(note(three), /Hi\n\nFiles:\n- .*logo\.png \(you have this/);
  await post(`maps/${id}/box`, { box: "x", add: [three.id], files: [zip.id] }); const four = await ask(id, "a", "four"); assert.match(note(four), /<for_this_group>\nFiles:\n- .*x\.zip \(open it/); assert.equal(saved(id).boxes[0].files[0].name, "x.zip");
  await post("context", { text: "", files: [facts.id] }); const five = await ask(id, "a", "five"); assert.doesNotMatch(note(five), /logo/); assert.deepEqual(kinds(five), ["text", "text"]);
  for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  assert.match((await ask(id, "a", "six")).got.blocks[0].text, /sky is green/, "again when the session was lost");
  const got = await fetch(`${base}/api/maps/shared/files/${logo.id}`); assert.equal(got.headers.get("content-type"), "image/png"); assert.equal((await fetch(`${base}/api/maps/shared/events`)).status, 404);
  for (const bad of [["nope"], ["../" + logo.id], "x", Array.from({ length: 21 }, (_, i) => "f" + i)]) assert.equal((await post("context", { text: "", files: bad })).code, 400);
  await post("context", { text: "", files: [] }); assert.match(note(await ask(id, "a", "seven")), /<for_every_chat>\(empty\)/);
});
test("each map can have its own shared context, and a chat can go without any", { skip: !process.env.BLUETREE_SERVER && "only the Rust version does this" }, async () => {
  const { id } = await post("maps"), { id: other } = await post("maps"), onMap = (text, more) => post(`maps/${id}/context`, { text, ...more });
  const note = t => t.got.blocks?.find(b => b.text?.startsWith("<shared_context>"))?.text;
  const file = await (await fetch(`${base}/api/maps/shared/files?name=plan.md`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "the plan" })).json();
  await post("context", { text: "Use metres." }); await ask(id, "a", "one"); await ask(other, "o", "one");
  assert.equal((await onMap(" Build a boat. ", { files: [file.id] })).code, 200); assert.equal(saved(id).context, "Build a boat."); assert.equal(saved(id).contextFiles[0].name, "plan.md");
  const two = await ask(id, "a", "two"); assert.match(note(two), /metres[\s\S]*<for_chats_on_this_map>\nBuild a boat\.\n\nFiles:\n- .*plan\.md/); assert.match(two.got.blocks[0].text, /the plan/);
  assert.deepEqual([two.told.map, two.told.mapFiles.length], ["Build a boat.", 1]); assert.equal(two.got.dir, path.join(data, "files/shared", file.id));
  assert.equal(note(await ask(id, "a", "three")), undefined, "sent once"); assert.equal(note(await ask(other, "o", "two")), undefined, "only on its map");
  await onMap("Build a raft."); assert.equal(saved(id).contextFiles.length, 1, "files stay when only the text is sent");
  const off = await ask(id, "a", "four", { context: false }); assert.equal(note(off), undefined, "turned off"); assert.equal(off.noContext, true); assert.equal(off.told, undefined);
  assert.equal(note(await ask(id, "n", "new", { context: false })), undefined, "nor in a new chat");
  const on = await ask(id, "a", "five"); assert.match(note(on), /raft/, "gets what it missed"); assert.match(note(on), /plan\.md \(you have this/); assert.match(note(await ask(id, "n", "again")), /metres[\s\S]*raft/);
  await post(`maps/${id}/prompt`, { node: "g", prompt: "AGENT", model: "opus", context: false }); let agent; for (let i = 0; i < 100 && !agent; i++) { await new Promise(r => setTimeout(r, 30)); agent = saved(id).nodes.find(n => n.sub); }
  await post(`maps/${id}/prompt`, { node: agent.id, prompt: "hey", model: "opus" }); assert.doesNotMatch((await settle(id, agent.id)).reply, /shared_context/, "an agent does as the chat that started it");
  await onMap("", { files: [] }); assert.match(note(await ask(id, "a", "six")), /<for_chats_on_this_map>\(empty\)/); assert.equal(saved(id).context, undefined);
  assert.equal((await onMap(5)).code, 400); assert.equal((await onMap("x".repeat(50001))).code, 413); assert.equal((await onMap("", { files: ["nope"] })).code, 400); await post("context", { text: "" });
});
test("shared context reaches an agent at work", async () => {
  const { id } = await post("maps"); await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "opus" });
  let agent; for (let i = 0; i < 100 && !agent; i++) { await new Promise(r => setTimeout(r, 30)); agent = saved(id).nodes.find(n => n.sub); }
  await post("context", { text: "Use metres." }); assert.equal((await post(`maps/${id}/prompt`, { node: agent.id, prompt: "hey", model: "opus" })).code, 200);
  const t = await settle(id, agent.id); await post("context", { text: "" }); assert.match(t.reply, /got: hey[\s\S]*Use metres/); assert.equal(t.told.every, "Use metres.");
});

/* git worktrees */

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const project = async name => {
  const dir = path.join(fs.realpathSync(tmp), name); fs.mkdirSync(dir); git(dir, "init", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n"); git(dir, "add", "-A"); git(dir, "commit", "-m", "one");
  const { id } = await post("maps"); assert.equal((await post(`maps/${id}/folder`, { folder: dir })).home.branch, "main"); return { id, dir };
};
const get = async url => (await fetch(`${base}/api/${url}`)).json();

test("worktrees: a chat that moves carries on there, branches start where their reply ended, and Claude is told", async () => {
  const { id, dir } = await project("moves"), tree = path.join(dir, ".claude/worktrees/find");
  const one = await ask(id, "a", "one");
  assert.deepEqual([one.got.cwd, one.place], [dir, { folder: dir, branch: "main" }]);
  const two = await ask(id, "a", "MOVE find");
  assert.equal(two.got.cwd, dir); assert.deepEqual(two.before, one.place); assert.deepEqual(two.place, { folder: tree, branch: "worktree-find", tree });
  const three = await ask(id, "a", "three");
  assert.equal(three.got.cwd, tree); assert.deepEqual(three.before, two.place); assert.equal(three.got.seen.at(-1), "three");
  assert.match(three.got.blocks[0].text, /now works in .*find, on git branch worktree-find/); assert.equal(three.prompt, "three");
  assert.equal(git(dir, "status", "--porcelain"), "", "git add must not pick up a worktree Claude made");
  const four = await ask(id, "a", "four"); assert.equal(four.got.cwd, tree); assert.equal(four.got.blocks, undefined, "told once, not every time");
  const early = await ask(id, "b", "early", { parent: "a", from: one.id }); assert.equal(early.got.cwd, dir); assert.equal(early.got.blocks, undefined);
  const late = await ask(id, "c", "late", { parent: "a", from: two.id }); assert.equal(late.got.cwd, tree);
  const back = await ask(id, "b", "MOVE other LEAVE"); assert.deepEqual(back.place, one.place);
  const switched = await ask(id, "b", "SWITCH topic"); assert.deepEqual(switched.place, { folder: dir, branch: "topic" }); assert.equal(switched.before.branch, "main");
});
test("worktrees: making one, copying changes, and refusing to work in the wrong place", async () => {
  const { id, dir } = await project("trees"), one = await ask(id, "a", "one", { branch: "main" });
  fs.writeFileSync(path.join(dir, "a.txt"), "changed\n"); fs.mkdirSync(path.join(dir, "new")); fs.writeFileSync(path.join(dir, "new/b.txt"), "b"); fs.writeFileSync(path.join(dir, "bin"), Buffer.from([0, 1, 2, 255])); git(dir, "add", "bin");
  assert.equal((await get(`maps/${id}/places?from=${encodeURIComponent(dir)}`)).changes, 3);
  const clean = await post(`maps/${id}/worktree`, { from: dir, branch: "ui/clean" }); assert.equal(clean.code, 200, clean.error);
  assert.deepEqual([clean.branch, fs.readFileSync(path.join(clean.folder, "a.txt"), "utf8"), fs.existsSync(path.join(clean.folder, "new"))], ["ui/clean", "one\n", false]);
  const full = await post(`maps/${id}/worktree`, { from: dir, branch: "full", copy: true }); assert.equal(full.code, 200, full.error);
  assert.deepEqual([fs.readFileSync(path.join(full.folder, "a.txt"), "utf8"), fs.readFileSync(path.join(full.folder, "new/b.txt"), "utf8"), [...fs.readFileSync(path.join(full.folder, "bin"))]], ["changed\n", "b", [0, 1, 2, 255]]);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "changed\n");
  assert.doesNotMatch(git(dir, "status", "--porcelain", "-uall"), /claude/, "git add must not pick up worktrees");
  for (const branch of ["full", "--force", "a..b", ""]) assert.ok((await post(`maps/${id}/worktree`, { from: dir, branch })).code >= 400, branch);
  for (const from of ["/", tmp, undefined]) assert.equal((await post(`maps/${id}/worktree`, { from, branch: "x" })).code, 400);
  assert.deepEqual((await get(`maps/${id}/places`)).places.map(p => p.branch).sort(), ["full", "main", "ui/clean"]);

  const b = await ask(id, "b", "there", { parent: "a", from: one.id, folder: full.folder, branch: "full" });
  assert.equal(b.got.cwd, full.folder); assert.equal(b.before.branch, "main"); assert.match(b.got.blocks[0].text, /branch full/);
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "haiku", folder: "/" })).code, 400);
  git(dir, "stash", "-u"); git(dir, "switch", "-c", "elsewhere");
  const moved = await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "haiku", branch: "main" });
  assert.deepEqual([moved.code, moved.was, moved.now.branch], [409, "main", "elsewhere"]); assert.equal(saved(id).nodes[0].turns.length, 1);
  const old = await post(`maps/${id}/worktree`, { from: dir, branch: "main", existing: true }); assert.equal(old.branch, "main", old.error);
  const on = await ask(id, "a", "x", { branch: "elsewhere" }); assert.match(on.got.blocks[0].text, /git branch elsewhere/);
  git(dir, "worktree", "remove", "--force", full.folder);
  const gone = await post(`maps/${id}/prompt`, { node: "b", prompt: "x", model: "haiku" }); assert.equal(gone.code, 409); assert.equal(gone.gone, true);
  assert.equal((await post(`maps/${id}/retry`, { node: "b" })).code, 409);
});
test("the guide tells which worktrees are not merged, and reads project files but no secrets", async () => {
  const { id, dir } = await project("merging"), tree = name => path.join(dir, ".claude/worktrees", name), put = (d, f, s) => fs.writeFileSync(path.join(d, f), s), commit = (d, m) => { git(d, "add", "-A"); git(d, "commit", "-m", m); };
  await ask(id, "wt-chat", "MOVE new");
  for (const n of ["squashed", "clash", "dirty"]) git(dir, "worktree", "add", "-b", n, tree(n));
  put(tree("worktree-new".slice(9)), "b.txt", "fresh idea\n"); commit(tree("new"), "add b");
  put(tree("squashed"), "c.txt", "1\n"); commit(tree("squashed"), "c1"); put(tree("squashed"), "c.txt", "2\n"); commit(tree("squashed"), "c2"); git(dir, "merge", "--squash", "squashed"); git(dir, "commit", "-m", "squash");
  put(tree("clash"), "a.txt", "theirs\n"); commit(tree("clash"), "theirs"); put(dir, "a.txt", "ours\n"); put(dir, ".gitignore", "ignored.txt\n"); commit(dir, "ours");
  put(tree("dirty"), "a.txt", "edited\n"); put(tree("dirty"), "new.txt", "n"); put(tree("dirty"), ".env", "KEY=hush");
  put(dir, "ignored.txt", "hush"); put(dir, ".env", "KEY=hush"); fs.symlinkSync(path.join(tmp, "key.txt"), path.join(dir, "link.txt")); fs.writeFileSync(path.join(tmp, "key.txt"), "hush");
  const guide = async (...calls) => {
    await post("guide/clear"); assert.equal((await post("guide/ask", { prompt: calls.map(c => "CALL " + JSON.stringify(c)).join("\n"), page: "p", map: id, chat: "none", model: "haiku" })).code, 200);
    for (let i = 0; i < 200; i++) { const t = JSON.parse(fs.readFileSync(path.join(data, "guide/guide.json"))).turns[0]; if (t.status !== "running") { assert.equal(t.status, "done", t.error); return JSON.parse(t.reply).got.slice(2); } await new Promise(r => setTimeout(r, 30)); }
  };
  const [list, all, diff, found, a, there, ...no] = await guide(["worktrees", {}], ["changes", { worktree: "dirty" }], ["changes", { worktree: "clash", file: "a.txt" }], ["find_files", { words: ["FRESH", "hush"], worktree: "worktree-new" }], ["read_file", { file: "a.txt" }], ["read_file", { file: "a.txt", worktree: "clash" }],
    ...[".env", "ignored.txt", "link.txt", "../key.txt", path.join(tmp, "key.txt")].map(file => ["read_file", { file }]), ["read_file", { file: "key.txt", worktree: tmp + "/nowhere" }], ["changes", { worktree: "dirty", file: ".env" }], ["find_files", { words: ["hush"] }]);
  const row = b => list.split("\n- ").find(s => s.startsWith("branch " + b + " "));
  assert.match(row("worktree-new"), /NOT MERGED: 1 commits.*would not conflict[\s\S]*nothing uncommitted[\s\S]*\(chat wt-chat\)/); assert.match(row("squashed"), /in main already, squashed/); assert.match(row("clash"), /NOT MERGED.*would conflict in a\.txt/);
  assert.match(row("dirty"), /no commits that main does not have\. NOT COMMITTED: 3/); assert.match(row("main"), /the main folder/);
  assert.match(all, /a\.txt \(\+1 -1, some of it not committed\)\nnew\.txt \(new/); assert.doesNotMatch(all, /\.env/); assert.match(diff, /-one\n\+theirs/); assert.match(found, /b\.txt\n    1: fresh idea/);
  assert.deepEqual([a, there], ["ours\n", "theirs\n"]);
  assert.match(no.pop(), /No file has any of that/); for (const x of no) { assert.match(x, /^ERROR/); assert.doesNotMatch(x, /hush/); }
  await post("guide/clear");
});
test("worktrees: agents work where the chat that started them does, or in one of their own", async () => {
  const { id, dir } = await project("agents");
  await ask(id, "a", "MOVE base"); const { id: other, dir: dir2 } = await project("agents2");
  const agentOf = async map => { for (let i = 0; i < 100; i++) { const n = saved(map).nodes.find(n => n.sub); if (n) return n; await new Promise(r => setTimeout(r, 50)); } throw Error("no agent"); };
  await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "haiku" });
  assert.equal((await agentOf(id)).turns[0].place.branch, "worktree-base"); await post(`maps/${id}/stop`, { node: "a" }); await settle(id, "a");
  await post(`maps/${other}/prompt`, { node: "a", prompt: "AGENT ISOLATED", model: "haiku" });
  const agent = await agentOf(other); assert.equal(agent.turns[0].place.branch, "main");
  await post(`maps/${other}/prompt`, { node: agent.id, prompt: "hello", model: "haiku" }); await settle(other, "a");
  const last = saved(other).nodes.find(n => n.sub).turns.at(-1);
  assert.equal(last.status, "done"); assert.equal(last.place.tree, path.join(dir2, ".claude/worktrees/agent-task1"));
  assert.equal(saved(other).nodes[0].turns[0].place.branch, "main");
});

test("Ollama and GPT run Guide tools and carry the conversation across providers", async t => {
  const key = process.env.GUIDE_OPENAI_API_KEY;
  process.env.GUIDE_OPENAI_API_KEY = "test-key";
  t.after(() => {
    if (key === undefined) delete process.env.GUIDE_OPENAI_API_KEY;
    else process.env.GUIDE_OPENAI_API_KEY = key;
  });
  const openGuide = require("../guide.js");
  const map = { id: "map-test", title: "Test map", nodes: [
    { id: "root", turns: [{ prompt: "Root", status: "done", spent: { cost: 1.25, fresh: 50 } }] },
    { id: "branch", parent: "root", turns: [{ prompt: "Branch", status: "done", spent: { out: 5 } }] },
    { id: "agent", parent: "root", sub: {}, turns: [{ prompt: "Agent", status: "done", spent: {}, rewrite: true }] },
  ] };
  const broadcasts = [];
  const guide = openGuide({ dir: path.join(tmp, "provider-guide"), maps: new Map([[map.id, map]]),
    tellAll: event => broadcasts.push(event) });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "local:latest" }] });
    const body = JSON.parse(options.body);
    requests.push({ url, headers: options.headers, body });
    const last = body.messages.at(-1);
    if (last.role === "tool") {
      assert.match(last.content, /Total across 3 chats: \$1\.2500 recorded; 1 turns missing a price/);
      assert.match(last.content, /50 recorded input tokens, 5 recorded output tokens/);
      return Response.json({ choices: [{ message: { content: "Found the map." } }] });
    }
    return Response.json({ choices: [{ message: { content: null, tool_calls: [
      { id: "call-1", type: "function", function: { name: "usage", arguments: JSON.stringify({ chats: ["root", "branch"], descendants: true }) } },
    ] } }] });
  });
  assert.deepEqual((await guide.models()).ollama, ["local:latest"]);
  const [gpt] = (await guide.models()).openai;
  const askGuide = async (model, prompt) => {
    guide.ask({ model, prompt, page: "p1", at: { map: map.id } });
    for (let i = 0; i < 100 && guide.busy(); i++) await new Promise(r => setTimeout(r, 10));
    const turn = guide.state().at(-1);
    assert.equal(turn.status, "done", turn.error);
    assert.equal(turn.reply, "Found the map.");
    assert.deepEqual(turn.tools.map(tool => tool.name), ["usage"]);
  };
  await askGuide("ollama:local:latest", "Find my map");
  await askGuide("openai:" + gpt, "Find it again");
  assert.equal(requests.length, 4);
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].body.model, "local:latest");
  assert.equal(requests[2].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(requests[2].headers.authorization, "Bearer test-key");
  assert.equal(requests[2].body.store, false);
  assert.deepEqual(requests[2].body.messages.slice(1, 3), [
    { role: "user", content: "Find my map" }, { role: "assistant", content: "Found the map." },
  ]);
  assert.equal(broadcasts.filter(event => event.type === "guideDelta").length, 2);
});


test("a cloud chat is copied through a terminal in the page, into a worktree, and opened as a map", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "cloud-"))), git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "one");
  // Follows the terminal until `want` is in what it said.
  const watch = async (id, want) => {
    const stop = new AbortController(), late = setTimeout(() => stop.abort(), 8000); let said = "", raw = "";
    const res = await fetch(`${base}/api/teleport/${id}/events`, { signal: stop.signal });
    for await (const c of res.body.pipeThrough(new TextDecoderStream())) {
      raw += c; const parts = raw.split("\n\n"); raw = parts.pop();
      for (const p of parts) if (p.startsWith("data: ")) { const e = JSON.parse(p.slice(6)); said += e.type === "out" ? Buffer.from(e.data, "base64") : `<${e.type}>`; }
      if (said.includes(want)) { clearTimeout(late); return said; }                 // leaving the loop closes the stream
    }
    throw Error("never saw " + want + " in " + said);
  };
  assert.equal((await post("teleport", { folder: repo, session: "$(touch x)" })).code, 400);
  assert.equal((await post("teleport", { folder: path.join(tmp, "nowhere"), session: "" })).code, 400);

  const t = await post("teleport", { folder: repo, session: "claude --teleport session_01AbC", tree: true, cols: 90, rows: 20 });
  assert.equal(t.code, 200, t.error); assert.match(t.folder, /\.claude\/worktrees\/cloud-/);
  assert.match(await watch(t.id, "PICK"), /PICK session_01AbC 90x20/);
  assert.equal((await post(`teleport/${t.id}/import`)).code, 409, "nothing copied yet");
  await post(`teleport/${t.id}/input`, { data: "\r" });
  assert.match(await watch(t.id, "<found>"), /COPIED/);
  const { id } = await post(`teleport/${t.id}/import`), map = saved(id);
  assert.deepEqual(map.nodes[0].turns.map(x => [x.prompt, x.reply]), [["from the cloud", "cloud reply"], ["second", "more"]]);
  assert.equal(map.folder, t.folder, "it works in the copy here and not in the cloud's folder");
  const b = await ask(id, "b", "branch", { parent: map.nodes[0].id, from: map.nodes[0].turns[0].id });
  assert.deepEqual(b.got.seen, ["from the cloud", "branch"]); assert.equal(b.got.cwd, t.folder);
  assert.equal((await post(`teleport/${t.id}/input`, { data: "x" })).code, 404, "the terminal is gone");

  // Quitting without choosing a chat leaves nothing behind.
  const q = await post("teleport", { folder: repo, session: "", tree: true });
  await watch(q.id, "PICK any"); await post(`teleport/${q.id}/input`, { data: "q\r" }); await watch(q.id, "<end>");
  await post(`teleport/${q.id}/close`);
  assert.ok(!fs.existsSync(q.folder)); assert.ok(!git("branch").includes(path.basename(q.folder)));

  // A chat without a project is copied into the home folder, or any other folder, without a worktree.
  for (const [folder, want] of [["", home], [sessions, sessions]]) {
    const n = await post("teleport", { folder, session: "", tree: true });
    assert.equal(n.code, 200, n.error); assert.equal(n.folder, want);
    await watch(n.id, "PICK any"); await post(`teleport/${n.id}/input`, { data: "\r" }); await watch(n.id, "<found>");
    const { id } = await post(`teleport/${n.id}/import`), map = saved(id); assert.equal(map.folder, want);
    const r = await ask(id, map.nodes[0].id, "go on"); assert.equal(r.got.cwd, fs.realpathSync(want));
  }
  if (process.env.BLUETREE_SERVER) {
    const t = await post("teleport", { session: "session_Registered" });
    await watch(t.id, "PICK");
    await post(`teleport/${t.id}/input`, { data: "\r" });
    await watch(t.id, "<found>");
    await watch(t.id, "<found>"); // the desktop webview can reconnect after the copy
    const { id } = await post(`teleport/${t.id}/import`);
    assert.match(saved(id).nodes[0].turns[0].prompt, /summary of earlier messages/);
    assert.equal(saved(id).nodes[0].turns[0].reply, "cloud reply");
  }
});

test("notes and to-do lists are saved with the map, and the guide can find and read them", async () => {
  const { id } = await post("maps"), one = await ask(id, "nt-chat", "Plan the garden"), note = b => post(`maps/${id}/note`, { page: "p9", ...b });
  assert.equal((await note({ note: "nope", text: "x" })).code, 404); assert.equal((await note({ note: "../x", kind: "note" })).code, 400); assert.equal((await note({ note: "n1", kind: "note", x: "1" })).code, 400);
  assert.equal(saved(id).notes?.length || 0, 0, "refused ones leave nothing");
  assert.equal((await note({ note: "note-one", kind: "note", text: "Ask about  tulips\n", x: 5.4, y: 1, w: 1, h: 200, by: { turn: one.id, sx: 1, sy: 0, dx: 24, dy: 0 } })).code, 200);
  assert.equal((await note({ note: "todo-one", kind: "todo", title: "Spring", items: [{ id: "i1", text: "Buy soil", done: true }, { id: "i2", text: "Dig\nbeds" }] })).code, 200);
  const [a, b] = saved(id).notes; assert.deepEqual([a.text, a.x, a.w, a.by], ["Ask about  tulips\n", 5, 100, { turn: one.id, sx: 1, sy: 0, dx: 24, dy: 0 }]); assert.deepEqual(b.items, [{ id: "i1", text: "Buy soil", done: true }, { id: "i2", text: "Dig beds", done: false }]);
  await note({ note: "note-one", color: "#12ab9f", w: 300 }); assert.deepEqual([saved(id).notes[0].text, saved(id).notes[0].color], ["Ask about  tulips\n", "#12ab9f"]); assert.equal((await note({ note: "note-one", color: "red;" })).code, 400);
  const guide = async (...calls) => {
    await post("guide/clear"); assert.equal((await post("guide/ask", { prompt: calls.map(c => "CALL " + JSON.stringify(c)).join("\n"), page: "p9", map: id, chat: "none", model: "haiku" })).code, 200);
    for (let i = 0; i < 200; i++) { const t = JSON.parse(fs.readFileSync(path.join(data, "guide/guide.json"))).turns[0]; if (t.status !== "running") { assert.equal(t.status, "done", t.error); return JSON.parse(t.reply).got.slice(2); } await new Promise(r => setTimeout(r, 30)); }
  };
  const [all, todos, hit, tree, full, change] = await guide(["notes", {}], ["notes", { map: id, kind: "todo" }], ["search", { words: ["TULIP"] }], ["outline", { map: id }], ["read", { ids: ["todo-one"] }], ["unbox", { chats: ["note-one"] }]);
  assert.match(all, /Ask about {2}tulips/); assert.match(all, /next to chat "Plan the garden"/); assert.match(todos, /^1 found[\s\S]*1 of 2 still to do[\s\S]*\[x\] Buy soil\n\[ \] Dig beds/);
  assert.match(hit, /^No chat matches[\s\S]*1 notes[\s\S]*tulips/); assert.match(tree, /To-do list "Spring", 1 of 2/); assert.match(full, /on its own/); assert.match(change, /^ERROR/);
  await post("guide/clear"); await note({ note: "note-one", gone: true }); assert.deepEqual(saved(id).notes.map(n => n.id), ["todo-one"]);
});
test("the page's settings are kept by the server", { skip: !process.env.BLUETREE_SERVER && "only the Rust version does this" }, async () => {
  assert.equal((await post("saved", { values: { score: "closed", "cards:x": "[]" } })).code, 200);
  assert.equal((await post("saved", { values: { score: 1 } })).code, 400);
  const r = await fetch(base + "/saved.js"), window = {}; new Function("window", await r.text())(window);
  assert.deepEqual(window.saved, { score: "closed", "cards:x": "[]" }); assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.ok(!(await fetch(base + "/api/maps").then(r => r.json())).maps.some(m => !m.id), "its file is not taken for a map");
  assert.equal((await post("pick", {})).code, 404, "only the desktop app can open a window to choose a folder");
});
test("maps are brought along from another data folder, once, with their files", { skip: !process.env.BLUETREE_SERVER && "only the Rust version does this" }, async () => {
  const old = path.join(tmp, "old/data"), id = "0ld-map"; fs.mkdirSync(path.join(old, "files", id, "f1"), { recursive: true }); fs.mkdirSync(path.join(old, "imports"));
  const turn = { id: "t1", prompt: "old one", reply: "yes", model: "haiku", status: "running", session: "s-old", tools: [], asks: [], files: [{ id: "f1", name: "a.txt", type: "", size: 2, view: false }] };
  fs.writeFileSync(path.join(old, id + ".json"), JSON.stringify({ id, title: "Old", updated: 5, star: true, group: "g1", nodes: [{ id: "n", parent: null, from: null, turns: [turn] }] }));
  fs.mkdirSync(path.join(old, "page")); fs.writeFileSync(path.join(old, "page/folders.json"), JSON.stringify([{ id: "g1", name: "Old ones" }, { id: "g2", name: "Not used" }]));
  fs.writeFileSync(path.join(old, "empty.json"), JSON.stringify({ id: "empty", title: "New chat", updated: 9, nodes: [] }));
  fs.writeFileSync(path.join(old, "files", id, "f1/a.txt"), "hi"); fs.writeFileSync(path.join(old, "imports", id + ".jsonl"), "{}\n"); const was = fs.readFileSync(path.join(old, id + ".json"), "utf8");
  const r = await post("bring", { folder: path.dirname(old) }); assert.equal(r.brought, 1, r.error); assert.equal(r.latest, id);
  assert.equal(saved(id).nodes[0].turns[0].status, "stopped"); assert.equal(saved(id).group, "g1"); assert.equal(saved(id).star, true);
  const { folders } = await (await fetch(`${base}/api/maps`)).json(); assert.ok(folders.some(f => f.name === "Old ones") && !folders.some(f => f.name === "Not used")); assert.ok(fs.existsSync(path.join(data, "imports", id + ".jsonl")));
  assert.equal(await (await fetch(`${base}/api/maps/${id}/files/f1`)).text(), "hi"); assert.equal(fs.readFileSync(path.join(old, id + ".json"), "utf8"), was);
  assert.deepEqual((({ brought, here }) => [brought, here])(await post("bring", { folder: old })), [0, 1]);
  assert.equal((await post("bring", { folder: sessions })).code, 400); assert.ok(!fs.existsSync(path.join(data, "empty.json")));
});

test("Rust Guide discovers providers and reports map usage through Ollama", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const { id } = await post("maps");
  await ask(id, "cost-chat", "SPEND");
  const catalog = await (await fetch(base + "/api/guide/models")).json();
  assert.deepEqual(catalog, { ollama: ["local:latest"], openai: ["gpt-5"] });
  await post("guide/clear");
  assert.equal((await post("guide/ask", { prompt: "What did this map cost?", page: "p", map: id, model: "ollama:local:latest" })).code, 200);
  let turn;
  for (let i = 0; i < 100; i++) {
    turn = JSON.parse(fs.readFileSync(path.join(data, "guide/guide.json"))).turns.at(-1);
    if (turn.status !== "running") break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(turn.status, "done", turn.error);
  assert.equal(turn.reply, "Checked usage.");
  const result = ollamaRequests.at(-1).messages.at(-1);
  assert.equal(result.tool_call_id, "costs");
  assert.match(result.content, /Total across 1 chats/);
  assert.match(result.content, /SPEND/);
  assert.match(result.content, /\$0\.2500 recorded/);
});

test("keyword search finds literal prompt and reply matches across maps", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const first = await post("maps"), second = await post("maps");
  const a = await ask(first.id, "search-a", "Café A+B");
  const b = await ask(second.id, "search-b", "Earlier context");
  await ask(second.id, "search-b", "A+b again");
  const literal = await post("search", { query: "a+B" });
  assert.equal(literal.code, 200);
  assert.deepEqual(new Set(literal.results.map(x => x.map)), new Set([first.id, second.id]));
  assert.equal(literal.results.find(x => x.map === first.id).turn, a.id);
  assert.ok(literal.results.every(x => x.quote.toLowerCase() === "a+b"));
  const history = await post("search", { query: "Earlier context" });
  assert.equal(history.results.find(x => x.field === "Prompt").turn, b.id);
  assert.ok(history.results.some(x => x.field === "Reply"));
  assert.deepEqual((await post("search", { query: "no-such-keyword-here" })).results, []);
  assert.equal((await post("search", { query: "   " })).code, 400);
});

test("one connection carries every pane of a window, each with its own map", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const { id: m1 } = await post("maps"), { id: m2 } = await post("maps"), heard = [], ctl = new AbortController();
  assert.equal((await post("window/win1", { page: "p1", map: m1 })).code, 410, "nobody listens yet");
  const r = await fetch(`${base}/api/window/win1`, { signal: ctl.signal });
  (async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of r.body) { buf += dec.decode(c, { stream: true }); const parts = buf.split("\n\n"); buf = parts.pop(); for (const p of parts) { const m = /^event: (.*)\ndata: (.*)$/s.exec(p); if (m) heard.push([m[1], JSON.parse(m[2])]); } } } catch {} })();
  const until = async f => { for (let i = 0; i < 100; i++) { const x = heard.find(f); if (x) return x; await new Promise(r => setTimeout(r, 30)); } throw Error("no such event"); };
  for (const [page, map] of [["p1", m1], ["p2", m1], ["p3", m2]]) assert.equal((await post("window/win1", { page, map })).code, 200);
  for (const [page, map] of [["p1", m1], ["p2", m1], ["p3", m2]]) await until(([p, d]) => p === page && d.type === "map" && d.map.id === map);
  const turns = text => heard.filter(([, d]) => d.type === "turn" && d.turn.prompt === text && d.turn.status === "done").map(([p]) => p).sort();
  await ask(m1, "w-one", "first"); await until(([p, d]) => p === "p2" && d.type === "turn" && d.turn.status === "done"); assert.deepEqual(turns("first"), ["p1", "p2"]);
  // The guide moves one pane only, a pane can change maps, and one that closed hears nothing more.
  assert.equal((await post("guide/go", { id: "go-w-one", page: "p3" })).code, 200); await until(([, d]) => d.type === "guideGo"); assert.deepEqual(heard.filter(([, d]) => d.type === "guideGo").map(([p]) => p), ["p3"]);
  assert.equal((await post("window/win1", { page: "p1", map: m2 })).code, 200); assert.equal((await post("window/win1", { page: "p2" })).code, 200);
  await ask(m2, "w-two", "second"); await until(([p, d]) => p === "p1" && d.type === "turn" && d.turn.prompt === "second" && d.turn.status === "done"); assert.deepEqual(turns("second"), ["p1", "p3"]);
  assert.equal((await post("window/win1", { page: "p2", map: "nope" })).code, 404); assert.equal((await post("window/win1", { page: "a\nb", map: m1 })).code, 400);
  ctl.abort(); let code; for (let i = 0; i < 100 && code !== 410; i++) { code = (await post("window/win1", { page: "p1", map: m1 })).code; await new Promise(r => setTimeout(r, 30)); } assert.equal(code, 410, "it is gone with its connection");
  const top = await fetch(base + "/"); assert.match(await top.text(), /panes\.js/); assert.match(top.headers.get("content-security-policy"), /frame-ancestors 'self'/);
});

test("a terminal in a pane runs the person's shell, outlives a reload and ends with its pane", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const from = { origin: new URL(base).origin }, term = (url, body) => post("terminal" + url, body, from), folder = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "shell-")));
  const about = async id => (await fetch(`${base}/api/terminal/${id}`)).json();
  const until = async (f, what) => { for (let i = 0; i < 200; i++) { const x = await f(); if (x) return x; await new Promise(r => setTimeout(r, 40)); } throw Error("never: " + what); };
  // A window with one page, and what the terminal in it shows.
  const open = async (win, page, id) => {
    const ctl = new AbortController(), w = { text: "", types: [], close: () => ctl.abort() }, r = await fetch(`${base}/api/window/${win}`, { signal: ctl.signal });
    (async () => { let buf = ""; const dec = new TextDecoder(); try { for await (const c of r.body) { buf += dec.decode(c, { stream: true }); const parts = buf.split("\n\n"); buf = parts.pop(); for (const p of parts) { const m = /^event: (.*)\ndata: (.*)$/s.exec(p); if (!m || m[1] !== page) continue; const d = JSON.parse(m[2]); w.types.push(d.type); if (d.type === "all") w.text = ""; if (d.data) w.text += Buffer.from(d.data, "base64"); } } } catch {} })();
    const { code } = await post("window/" + win, { page, terminal: id }); return Object.assign(w, { code });
  };
  assert.equal((await post("terminal", {})).code, 403, "only a page may open one");
  assert.equal((await post("browser", { do: "state" })).code, 403); assert.equal((await post("browser", { do: "state" }, from)).code, 404, "only the desktop app shows websites");
  const { id, code } = await term("", { folder, cols: 91, rows: 23 }); assert.equal(code, 200);
  const a = await open("t1", "a", id); assert.equal(a.code, 200); assert.equal(a.types[0] ?? "all", "all");
  await term(`/${id}/input`, { data: "echo si''ze $(stty size) $TERM; mkdir -p inner; cd inner\r" });
  await until(() => a.text.includes("size 23 91 xterm-256color"), "its size");
  await until(async () => (await about(id)).folder === path.join(folder, "inner"), "the folder it is in");
  await term(`/${id}/size`, { cols: 100, rows: 30 }); await term(`/${id}/input`, { data: "echo no''w $(stty size)\r" }); await until(() => a.text.includes("now 30 100"), "its new size");
  // One split from it starts where it is, and knows what runs in it.
  const { id: two } = await term("", { like: id }); await until(async () => (await about(two)).folder === path.join(folder, "inner"), "the same folder");
  assert.equal((await about(two)).program, null); await term(`/${two}/input`, { data: "sleep 60\r" }); await until(async () => (await about(two)).program === "sleep", "what runs");
  // A reload: the page gets all of it again and nothing twice.
  a.close(); const b = await open("t2", "b", id); await until(() => b.text.includes("size 23 91") && b.text.includes("now 30 100"), "the text from before");
  // A flood does not hold up the shell. The page is told to start over.
  await term(`/${id}/input`, { data: "head -c 6000000 /dev/zero | tr '\\0' x; echo; echo do''ne\r" }); await until(() => b.types.includes("behind"), "behind");
  await until(async () => { await post("window/t2", { page: "b", terminal: id }); await new Promise(r => setTimeout(r, 100)); return b.text.includes("done"); }, "the end of a flood");
  assert.ok(b.text.length < 3e6);
  await term(`/${id}/input`, { data: "exit\r" }); await until(() => b.types.includes("end"), "the end"); assert.equal((await term(`/${id}/input`, { data: "x" })).code, 404); assert.equal((await post("window/t2", { page: "b", terminal: id })).code, 404);
  assert.equal((await term(`/${two}/close`)).code, 200); await until(async () => (await about(two)).error, "closed"); b.close();
  // From a map it starts in the folder of the map.
  const { id: map } = await post("maps"), { id: three } = await term("", { map, folder: "/nowhere" }); assert.equal((await about(three)).folder, fs.realpathSync(tmp)); await term(`/${three}/close`);
});

test("phone pairing is single-use and isolated from desktop controls", { skip: !process.env.BLUETREE_SERVER }, async () => {
  const host = "mac.example.ts.net:8443", origin = "https://" + host;
  const manage = action => post("phone", { action, host }, { origin: new URL(base).origin });
  const request = (path, cookie = "", body, source = origin) => new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: 4149, path, method: body === undefined ? "GET" : "POST",
      headers: { host, cookie, origin: source, "content-type": "application/json" }
    }, res => {
      let text = "";
      res.on("data", chunk => text += chunk);
      res.on("end", () => resolve({ status: res.statusCode, cookie: res.headers["set-cookie"]?.[0], text }));
    });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal((await post("phone", { action: "pair", host })).code, 403);
  const pair = await manage("pair");
  assert.ok(pair.qr, pair.error);
  try {
    assert.equal((await request("/api/maps")).status, 403);
    assert.match((await request("/")).text, /Pair with Bluetree/);
    assert.equal((await request("/pair", "", pair.code, "https://other.example")).status, 403);
    const response = await request("/pair", "", pair.code);
    assert.match(response.cookie, /Secure; HttpOnly/);
    const session = response.cookie.split(";")[0];
    assert.equal((await request("/pair", "", pair.code)).status, 403);
    assert.equal((await request("/api/maps", session)).status, 200);
    assert.doesNotMatch((await request("/", session)).text, /panes\.js/, "a phone gets one page without panes");
    assert.equal((await request("/api/phone", session, "{}")).status, 403);
    assert.equal((await request("/api/terminal", session, "{}")).status, 403);
    assert.equal((await request("/api/browser", session, "{}")).status, 403);
    assert.equal((await request("/api/window/w1", session, "{}")).status, 403);
    assert.equal((await request("/api/saved", session, "{}")).status, 403);
    assert.ok(JSON.parse((await request("/api/push", session, "{}")).text).key);
    const next = await manage("pair");
    assert.equal((await request("/pair", "", next.code)).status, 200);
    assert.equal((await request("/api/maps", session)).status, 403);
  } finally {
    await manage("off");
    assert.ok(!fs.existsSync(path.join(data, ".phone-access")));
  }
});
