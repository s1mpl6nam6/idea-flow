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
    const d2 = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-")); fs.mkdirSync(d2, { recursive: true });
    const line = (type, uuid, parentUuid, content) => JSON.stringify({ type, uuid, parentUuid, cwd: "/home/user/repo", message: { role: type, model: "claude-opus-9", content } });
    fs.writeFileSync(path.join(d2, id + ".jsonl"), [line("user", "u1", null, "from the cloud"), line("assistant", "a1", "u1", [{ type: "text", text: "cloud reply" }]), line("user", "u2", "a1", "second"), line("assistant", "a2", "u2", [{ type: "text", text: "more" }])].join("\n") + "\n");
    console.log("COPIED"); setInterval(() => {}, 1000);
  });
  return;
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
const say = text => out({ type: "assistant", parent_tool_use_id: "tool1", agent_id: "task1", message: { model: "claude-haiku-9", content: [{ type: "text", text }] } });
const endAgent = (status = "completed") => {
  const d = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "p", id, "subagents"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "agent-task1.jsonl"), JSON.stringify({ type: "user", isSidechain: true, agentId: "task1", cwd: isolated, message: { content: "AGENT CONTEXT" } }) + "\n");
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
  if (prompt.includes("FAIL")) { out({ type: "result", is_error: true, result: "Plan limit reached" }); process.exit(1); }
  if (prompt.includes("BASH")) return ask("Bash", { command: "ls" }, [{ type: "addDirectories", directories: ["/"] }, RULE]);
  if (prompt.includes("QUESTION")) return ask("AskUserQuestion", { questions: [{ question: "Red?", options: [{ label: "Yes" }, { label: "No" }] }] });
  if (prompt.includes("PLAN")) return ask("ExitPlanMode", { plan: "do it" });
  finish();
}).on("close", () => process.exit(0));
