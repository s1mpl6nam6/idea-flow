#!/usr/bin/env node
// Stands in for `codex app-server` in tests. Its "reply" is every prompt in its thread, plus the settings it was given.
const fs = require("fs"), path = require("path"), { randomUUID } = require("crypto");
const dir = process.env.FAKE_SESSIONS, out = o => console.log(JSON.stringify(o)), note = (method, params) => out({ method, params });
const fileOf = id => path.join(dir, "codex-" + id + ".json"), load = id => JSON.parse(fs.readFileSync(fileOf(id))), keep = t => fs.writeFileSync(fileOf(t.id), JSON.stringify(t));
let thread = null, setup = {}, turn = null, waiting = null, asks = 0, roots = [], used = 0;
const item = (when, x) => note("item/" + when, { threadId: thread.id, turnId: turn.id, item: x });
const spend = (inputTokens, cachedInputTokens, outputTokens) => { used += inputTokens + outputTokens; const u = { totalTokens: used, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 5 };
  note("thread/tokenUsage/updated", { threadId: thread.id, turnId: turn.id, tokenUsage: { total: u, last: { ...u, totalTokens: inputTokens + outputTokens }, modelContextWindow: 258400 } }); };
const end = (status, error) => { keep(thread); note("turn/completed", { threadId: thread.id, turn: { id: turn.id, status, error: error ? { message: error } : null } }); turn = null; };
const reply = answer => {
  const text = JSON.stringify({ seen: thread.turns.map(t => t.prompt), id: thread.id, answer, setup, input: turn.input, params: turn.params, roots, cwd: process.cwd(), keys: [process.env.OPENAI_API_KEY, process.env.CODEX_API_KEY, process.env.BLUETREE_OPENAI_KEY] });
  for (const delta of [text.slice(0, 40), text.slice(40)]) note("item/agentMessage/delta", { threadId: thread.id, turnId: turn.id, itemId: "m1", delta });
  item("completed", { type: "agentMessage", id: "m1", text }); end("completed");
};
const ask = (method, params) => { waiting = method; out({ id: asks++, method, params: { threadId: thread.id, turnId: turn.id, itemId: "i1", ...params } }); };
const begin = (prompt, params) => { turn = { id: randomUUID(), prompt, input: params.input, params: { ...params, input: undefined } }; thread.turns.push({ id: turn.id, prompt }); keep(thread); note("turn/started", { threadId: thread.id, turn: { id: turn.id } }); };
const METHODS = {
  initialize: () => ({}), "config/read": () => ({ config: { mcp_servers: { demo: {}, off: { enabled: false } } } }), "thread/name/set": () => ({}),
  "account/read": () => ({ account: { type: "chatgpt", email: "secret@example.com", planType: "plus" }, requiresOpenaiAuth: true }),
  "account/rateLimits/read": () => ({ rateLimits: { limitId: "codex", primary: { usedPercent: 4, windowDurationMins: 300 }, secondary: { usedPercent: 2, windowDurationMins: 10080 } } }),
  "model/list": () => ({ data: [["gpt-6.3-astra", false], ["gpt-6-luna", false], ["gpt-old", true]].map(([model, hidden]) => ({ model, hidden, displayName: model.toUpperCase(), description: "", isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] })) }),
  "mcpServerStatus/list": () => ({ data: [{ name: "demo", tools: { a: {}, b: {} }, authStatus: "unsupported" }, { name: "off", tools: {}, authStatus: "unsupported" }] }),
  "skills/extraRoots/set": p => { roots = p.extraRoots; return {}; },
  "thread/start": p => { setup = p; thread = { id: randomUUID(), turns: [] }; keep(thread); return { thread: { id: thread.id } }; },
  "thread/resume": p => { if (!fs.existsSync(fileOf(p.threadId))) throw Error("no rollout found for thread id " + p.threadId); setup = p; thread = load(p.threadId); return { thread: { id: thread.id } }; },
  "thread/fork": p => { if (!fs.existsSync(fileOf(p.threadId))) throw Error("no rollout found for thread id " + p.threadId); setup = p; const from = load(p.threadId), at = from.turns.findIndex(t => t.id === p.lastTurnId); if (at < 0) throw Error("bad turn");
    thread = { id: randomUUID(), turns: from.turns.slice(0, at + 1) }; keep(thread); return { thread: { id: thread.id } }; },
  "turn/interrupt": () => { setImmediate(() => end("interrupted")); return {}; },
  "turn/steer": p => { thread.steered = p.input[0].text; return {}; },
  "thread/compact/start": () => { setImmediate(() => { begin("COMPACTED", {}); item("completed", { type: "contextCompaction", id: "c1" }); end("completed"); }); return {}; },
  "review/start": p => { setImmediate(() => { begin("REVIEW", { target: p.target }); reply(); }); return {}; },
  "turn/start": p => { setImmediate(() => work(p)); return { turn: {} }; },
};
function work(p) {
  const prompt = p.input.at(-1).text; begin(prompt, p);
  if (prompt.includes("GUIDE_USAGE") && setup.dynamicTools?.some(t => t.name === "usage")) return ask("item/tool/call", { tool: "usage", arguments: {} });
  if (prompt.includes("SLOW")) return;
  if (prompt.includes("FAIL")) return end("failed", "You've hit your usage limit.");
  if (prompt.includes("SPEND")) { spend(1000, 600, 100); note("thread/tokenUsage/updated", { threadId: thread.id, turnId: "earlier", tokenUsage: { total: { totalTokens: 1 }, last: { totalTokens: 9, inputTokens: 9, outputTokens: 9 } } }); spend(300000, 0, 10); }
  if (prompt.includes("STEPS")) {
    item("started", { type: "commandExecution", id: "c1", command: "/bin/zsh -lc \"echo \\\"hi\\\"\"", status: "inProgress" }); item("completed", { type: "commandExecution", id: "c1", command: "/bin/zsh -lc \"echo \\\"hi\\\"\"", status: "completed", aggregatedOutput: "hi\n", exitCode: 0 });
    item("completed", { type: "fileChange", id: "f1", status: "completed", changes: [{ path: path.join(process.cwd(), "a.js"), kind: { type: "update" }, diff: "-1\n+2" }, { path: path.join(process.cwd(), "b.js"), kind: { type: "add" }, diff: "new" }] });
    item("completed", { type: "mcpToolCall", id: "p1", server: "shots", tool: "take", status: "completed", arguments: {}, result: { content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" }] } });
  }
  if (prompt.includes("TEAM")) {                             // an agent goes on after the answer, and then Codex says one more thing
    note("turn/started", { threadId: "other", turn: { id: "x" } }); note("item/agentMessage/delta", { threadId: "other", turnId: "x", itemId: "z", delta: "NOT FOR YOU" });
    note("item/agentMessage/delta", { threadId: thread.id, turnId: turn.id, itemId: "m0", delta: "Started it." }); const now = thread; end("completed");
    return setTimeout(() => { note("turn/completed", { threadId: "other", turn: { id: "x", status: "completed" } }); thread = now; begin("WAKE", {}); note("item/agentMessage/delta", { threadId: thread.id, turnId: turn.id, itemId: "m9", delta: "It is done." }); end("completed"); }, 150);
  }
  if (prompt.includes("COMMAND")) return ask("item/commandExecution/requestApproval", { command: "/bin/zsh -lc 'npm test'", reason: "why", proposedExecpolicyAmendment: ["npm", "test"] });
  if (prompt.includes("PEEK")) return ask("item/commandExecution/requestApproval", { command: "/bin/zsh -lc 'cat note.txt | head -5'" });
  if (prompt.includes("BLIND")) return end("failed", "Multimodal data provided, but model does not support multimodal requests.");
  if (prompt.includes("EDIT")) { item("started", { type: "fileChange", id: "i1", status: "inProgress", changes: [{ path: path.join(process.cwd(), "a.js"), kind: { type: "update" }, diff: "-1\n+2" }] }); return ask("item/fileChange/requestApproval", {}); }
  if (prompt.includes("QUESTION")) return ask("item/tool/requestUserInput", { questions: [{ id: "q1", header: "h", question: "Red?", options: [{ label: "Yes" }] }] });
  if (prompt.includes("MCPASK")) return ask("mcpServer/elicitation/request", { serverName: "demo", mode: "form", message: "Run it?", requestedSchema: { type: "object", properties: {} } });
  reply();
}
if (process.argv[2] === "app-server") require("readline").createInterface({ input: process.stdin }).on("line", l => {
  const m = JSON.parse(l);
  if (!m.method) { if (waiting === "item/fileChange/requestApproval" && asks < 2 && m.result.decision === "accept") return ask("item/fileChange/requestApproval", {}); return setTimeout(() => reply(thread.steered ? { ...m.result, steered: thread.steered } : m.result), 60); }
  if (m.id == null) return;
  try { if (!METHODS[m.method]) throw Error("unknown method " + m.method); out({ id: m.id, result: METHODS[m.method](m.params) }); } catch (e) { out({ id: m.id, error: { code: -32600, message: e.message } }); }
}).on("close", () => process.exit(0));
