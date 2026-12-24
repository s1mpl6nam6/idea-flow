#!/usr/bin/env node
// Stands in for the Claude CLI in tests. Its "reply" is the full list of prompts in its context, plus its flags.
const { execFileSync } = require("child_process"), git = (...args) => execFileSync("git", args, { stdio: "ignore" });
const fs = require("fs"), path = require("path"), { randomUUID } = require("crypto");
const dir = process.env.FAKE_SESSIONS, a = process.argv, get = f => a.includes(f) ? a[a.indexOf(f) + 1] : null;
const from = get("--resume"), out = o => console.log(JSON.stringify(o)), id = randomUUID();
if (a.includes("--teleport")) {                    // a picker that needs a terminal and a key press, then copies a chat
  if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error("requires an interactive terminal"); process.exit(1); }
  console.log(`PICK ${get("--teleport") || "any"} ${process.stdout.columns}x${process.stdout.rows}`);
  process.stdin.once("data", d => {
    if (String(d).startsWith("q")) process.exit(0);
    const registered = get("--teleport") === "session_Registered";
    const d2 = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", registered ? "another-project" : process.cwd().replace(/[^a-zA-Z0-9]/g, "-")); fs.mkdirSync(d2, { recursive: true });
    const line = (type, uuid, parentUuid, content) => JSON.stringify({ type, uuid, parentUuid, cwd: "/home/user/repo", message: { role: type, model: "claude-opus-9", content } });
    const history = [line("user", "u1", null, "from the cloud"), line("assistant", "a1", "u1", [{ type: "text", text: "cloud reply" }]), line("user", "u2", "a1", "second"), line("assistant", "a2", "u2", [{ type: "text", text: "more" }])];
    const compact = { ...JSON.parse(history[0]), isCompactSummary: true };
    fs.writeFileSync(path.join(d2, id + ".jsonl"), (registered ? [JSON.stringify(compact), history[1]] : history).join("\n") + "\n");
    if (registered) {
      const registry = path.join(process.env.CLAUDE_CONFIG_DIR, "sessions");
      fs.mkdirSync(registry, { recursive: true });
      fs.writeFileSync(path.join(registry, process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId: id, startedAt: Date.now() }));
    }
    console.log("COPIED"); setInterval(() => {}, 1000);
  });
  return;
}
if (get("--output-format") === "json") {               // summarizing a chat to combine it: answers with what it was given
  const text = fs.readFileSync(0, "utf8"); if (text.includes("NOSUM") && !fs.existsSync(path.join(dir, "retry"))) { fs.writeFileSync(path.join(dir, "retry"), ""); console.log(JSON.stringify({ type: "result", is_error: true, result: "limit" })); process.exit(1); }
  if (text.includes("HANG")) return setTimeout(() => {}, 60000);
  return console.log(JSON.stringify({ type: "result", is_error: false, result: "SUMMARY of " + text.length, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 3 } }));
}
let seen = [];
if (from?.endsWith(".jsonl")) seen = fs.readFileSync(from, "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(e => e.type === "user").map(e => e.message.content);
else if (from) {
  if (!fs.existsSync(path.join(dir, from))) { console.error("No conversation found with session ID: " + from); process.exit(1); }
  seen = JSON.parse(fs.readFileSync(path.join(dir, from)));
}
const keep = () => fs.writeFileSync(path.join(dir, id), JSON.stringify(seen));
const finish = answer => {
  keep();
  const text = JSON.stringify({ cwd: process.cwd(), blocks, dir: get("--add-dir"), seen, answer, model: get("--model"), mode: get("--permission-mode"), agent: get("--agent"), effort: get("--effort"),
    snapshot: get("--system-prompt-snapshot"), tools: get("--tools"), key: !!process.env.ANTHROPIC_API_KEY, forked: a.includes("--fork-session") });
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  out({ type: "result", is_error: false, result: text });
};
const ask = (tool_name, input, permission_suggestions = []) => out({ type: "control_request", request_id: "ask1", request: { subtype: "can_use_tool", tool_name, input, permission_suggestions } });
const RULE = { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "localSettings" };
let agent = false, isolated, blocks;
const used = (input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens, thinking_tokens = 0) => ({ input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens, output_tokens_details: { thinking_tokens } });
const say = text => out({ type: "assistant", parent_tool_use_id: "tool1", agent_id: "task1", message: { id: "am1", usage: used(1, 0, 900, 2), model: "claude-haiku-9", content: [{ type: "text", text }] } });
const endAgent = (status = "completed") => {
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "p", id, "subagents"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "agent-task1.jsonl"), JSON.stringify({ type: "user", isSidechain: true, agentId: "task1", cwd: isolated, message: { content: "AGENT CONTEXT" } }) + "\n"
    + JSON.stringify({ type: "assistant", isSidechain: true, agentId: "task1", cwd: isolated, message: { id: "am1", usage: used(1, 0, 900, 60, 10), content: [] } }) + "\n");
  fs.writeFileSync(path.join(d, "agent-task1.meta.json"), JSON.stringify({ toolUseId: "tool1", agentType: "Explore", description: "Look around" }));
  out({ type: "system", subtype: "task_notification", task_id: "task1", status, summary: "s" });
  if (status === "completed") { agent = false; finish("agent done"); }
};
require("readline").createInterface({ input: process.stdin }).on("line", l => {
  const m = JSON.parse(l);
  if (m.type === "control_response") return finish(m.response.response);
  if (m.type === "control_request") {
    if (m.request.subtype === "background_tasks") return;
    if (m.request.subtype === "stop_task") return endAgent("stopped");
    if (m.request.subtype === "interrupt") { keep(); out({ type: "result", is_error: true, subtype: "error_during_execution" }); return; }
    if (m.request.subtype === "get_usage") return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { rate_limits: { five_hour: { utilization: 34 }, seven_day: { utilization: 26 } } } } });
    const response = m.request.subtype === "initialize"
      ? { models: [{ value: "opus", displayName: "Opus" }], agents: [{ name: "reviewer", description: "r" }], commands: [{ name: "ping", description: "p" }], account: { email: "secret@example.com" } }
      : { mcpServers: [{ name: "demo", status: "connected", tools: [1, 2], config: { env: { TOKEN: "secret" } } }] };
    return out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
  }
  if (Array.isArray(m.message.content)) blocks = m.message.content;
  const prompt = blocks ? blocks.at(-1).text : m.message.content;
  if (agent && prompt.includes("<message>")) {                 // the chat is asked to pass something on to its agent
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "send1", name: "SendMessage", input: { to: "task1", message: "x" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "send1", content: "queued" }] } });
    out({ type: "result", is_error: false, result: "passed on" });
    say("got: " + /<message>\n([\s\S]*)\n<\/message>/.exec(prompt)[1]); return endAgent();
  }
  seen.push(prompt);
  out({ type: "system", subtype: "init", session_id: id });
  // The guide: calls the tools listed in the prompt, as CALL [name, input] lines, and answers with what they returned.
  if (get("--mcp-config")) return (async () => {
    const { url } = JSON.parse(fs.readFileSync(get("--mcp-config"))).mcpServers.map; let n = 0;
    const rpc = async (method, params) => (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) })).json()).result;
    const got = [(await rpc("initialize", {})).serverInfo.name, (await rpc("tools/list")).tools.map(t => t.name).join()];
    for (const [, call] of prompt.matchAll(/^CALL (.*)$/gm)) {
      const [name, input] = JSON.parse(call); out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + n, name: "mcp__map__" + name, input }] } });
      const r = await rpc("tools/call", { name, arguments: input }); got.push((r.isError ? "ERROR " : "") + r.content[0].text);
    }
    keep(); out({ type: "result", is_error: false, result: JSON.stringify({ got, seen, tools: get("--tools"), url }) });
  })();
  if (prompt.includes("SLOW")) return;
  // Moving in the middle of a prompt: into a new worktree and back out of it, or onto another branch in place.
  const step = (name, tool_use_result) => {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: name, name, input: {} }] } });
    out({ type: "user", tool_use_result, message: { content: [{ type: "tool_result", tool_use_id: name, content: "ok" }] } });
  };
  const tree = /MOVE ([\w-]+)/.exec(prompt)?.[1], home = process.cwd(), to = tree && path.join(home, ".claude/worktrees", tree);
  if (tree) { git("worktree", "add", "-b", "worktree-" + tree, to); step("EnterWorktree", { worktreePath: to, worktreeBranch: "worktree-" + tree }); }
  if (prompt.includes("LEAVE")) step("ExitWorktree", { worktreePath: to, restoredCwd: home });
  const other = /SWITCH ([\w-]+)/.exec(prompt)?.[1]; if (other) { git("switch", "-c", other); step("Bash", { stdout: "" }); }
  if (prompt.includes("PAUSE")) return;
  if (prompt.includes("AGENT")) {
    if (prompt.includes("ISOLATED")) { isolated = path.join(home, ".claude/worktrees/agent-task1"); git("worktree", "add", "-b", "worktree-agent-task1", isolated); }
    agent = true;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool1", name: "Agent", input: { description: "Look around" } }] } });
    out({ type: "system", subtype: "task_started", task_id: "task1", tool_use_id: "tool1", task_type: "local_agent", subagent_type: "Explore", description: "Look around", prompt: "look" });
    say("on it");
    out({ type: "result", is_error: false, result: "started" });
    return;
  }
  // Shows things: a picture a tool gave back, one Claude only read, an artifact, and files and source in the reply.
  if (prompt.includes("SHOW")) {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", image = [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }];
    fs.writeFileSync("my chart.svg", '<svg viewBox="0 0 300 100"><rect width="300" height="100" fill="teal"/></svg>');
    fs.writeFileSync("page.html", "<!doctype html><title>Counter</title><button onclick='this.textContent=+this.textContent+1'>0</button>");
    for (const [name, input, content] of [["mcp__shots__take", {}, image], ["Read", { file_path: "a.png" }, image], ["Artifact", { file_path: "page.html" }, "published"]]) {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: name, name, input }] } });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: name, content }] } });
    }
    const text = "Here:\n\n![Chart](<my chart.svg>)\n\n![Again](my%20chart.svg) ![Gone](gone.png) ![Secret](key.txt) ![Web](https://example.com/x.png)\n\n```md\n![no](page.html)\n```\n\n"
      + "```svg\n<svg viewBox=\"0 0 200 80\"><script>parent.hacked=1</script><circle cx=\"40\" cy=\"40\" r=\"30\" fill=\"tomato\"/></svg>\n```\n\n"
      + "```html\n<!doctype html><title>Demo</title><body><button id=b>0</button><p id=o></p><script>b.onclick=()=>b.textContent=+b.textContent+1;try{parent.document;o.textContent='LEAK'}catch{o.textContent='walled off'}</script>\n```\n\n"
      + "```html\n<div>just code</div>\n```\n\nThe end.";
    keep(); out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    out({ type: "assistant", message: { content: [{ type: "text", text }] } });
    return out({ type: "result", is_error: false, result: text });
  }
  // Two calls to the model, each reported more than once with the final counts last, as Claude Code does.
  if (prompt.includes("SPEND")) for (const [n, read, write, output] of [[1, 100, 1000, 50], [2, 1100, 30, 200]]) {
    out({ type: "stream_event", event: { type: "message_start", message: { id: "m" + n, model: "claude-x", usage: used(2, read, write, 5) } } });
    for (let i = 0; i < 2; i++) out({ type: "assistant", message: { id: "m" + n, usage: used(2, read, write, 5), content: [] } });
    out({ type: "stream_event", event: { type: "message_delta", usage: used(2, read, write, output, 20) } });
    if (n === 2) out({ type: "result", is_error: false, result: "x", total_cost_usd: 9, modelUsage: { "claude-x": { contextWindow: 5000 } }, model_usage_since_last_result: { "claude-x": { costUSD: 0.25 } } });
  }
  if (prompt.includes("FAIL")) { out({ type: "result", is_error: true, result: "Plan limit reached" }); process.exit(1); }
  if (prompt.includes("BASH")) return ask("Bash", { command: "ls" }, [{ type: "addDirectories", directories: ["/"] }, RULE]);
  if (prompt.includes("QUESTION")) return ask("AskUserQuestion", { questions: [{ question: "Red?", options: [{ label: "Yes" }, { label: "No" }] }] });
  if (prompt.includes("PLAN")) return ask("ExitPlanMode", { plan: "do it" });
  finish();
}).on("close", () => process.exit(0));
