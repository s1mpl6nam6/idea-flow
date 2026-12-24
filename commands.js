// The person's own Claude Code skills and commands, for engines that do not know them. Each is a Markdown file:
// skills/<name>/SKILL.md or commands/<name>.md, in ~/.claude, in the project's .claude, or in a plugin.
const Trees = require("./worktrees.js");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");

const home = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const json = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return {}; } };
const dirs = dir => { try { return fs.readdirSync(dir).filter(f => !f.startsWith(".")); } catch { return []; } };
const projects = folder => [...new Set([folder, Trees.where(folder).root])].map(d => path.join(d, ".claude"));

// Where plugins are: those installed and turned on, and those that came with the Claude account.
function plugins(folder) {
  const on = Object.assign({}, ...[home(), ...projects(folder)].flatMap(d => [json(path.join(d, "settings.json")).enabledPlugins, json(path.join(d, "settings.local.json")).enabledPlugins])), out = [];
  for (const [id, list] of Object.entries(json(path.join(home(), "plugins/installed_plugins.json")).plugins || {})) if (on[id] && list.at?.(-1)?.installPath) out.push([id.split("@")[0], list.at(-1).installPath]);
  const synced = path.join(home(), "plugins/synced"); for (const account of dirs(synced)) {
    // A plugin that was updated has another folder, such as figma~g2. The newest comes first, and an older one only adds what that lacks.
    const age = s => +(/~g(\d+)$/.exec(s)?.[1] || 1), all = dirs(path.join(synced, account)).filter(d => !d.endsWith(".json")).sort((a, b) => age(b) - age(a));
    for (const dir of all) out.push([dir.replace(/~g\d+$/, ""), path.join(synced, account, dir)]);
  }
  return out;
}

// Reads the top of a file: name: value lines between two ---. A value can go on over the next, indented lines.
function parse(file) {
  const s = fs.readFileSync(file, "utf8"), top = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(s), about = {};
  for (const [, k, v] of (top?.[1] || "").matchAll(/^([\w-]+):[ \t]*(.*(?:\r?\n[ \t]+.*)*)/gm)) about[k] = v.replace(/^[|>][+-]?/, "").replace(/\s+/g, " ").trim().replace(/^(["'])(.*)\1$/, "$2");
  return { about, text: top ? s.slice(top[0].length) : s };
}
// Tools that only Claude Code has. A skill that names one may not work as written somewhere else.
const CLAUDE_ONLY = /\b(AskUserQuestion|EnterPlanMode|ExitPlanMode|TodoWrite|subagent_type|(Task|Agent|Skill) tool)\b/;

const kept = new Map();                              // folder -> what was found, for a minute
function find(folder) {
  const known = kept.get(folder); if (known && Date.now() - known.at < 60000) return known.map;
  const map = new Map(), take = (name, file, root) => {
    if (map.has(name) || !fs.existsSync(file)) return;
    try { const { about, text } = parse(file); if (about["user-invocable"] !== "false") map.set(name, { name, file, root, description: about.description || "", argumentHint: about["argument-hint"] || "", claudeOnly: CLAUDE_ONLY.test(text) }); } catch {}
  };
  const scan = (dir, prefix, root) => {
    for (const name of dirs(path.join(dir, "skills"))) take(prefix + name, path.join(dir, "skills", name, "SKILL.md"), root);
    const walk = d => { for (const f of dirs(d)) { const file = path.join(d, f); if (f.endsWith(".md")) take(prefix + f.slice(0, -3), file, root); else try { if (fs.statSync(file).isDirectory()) walk(file); } catch {} } }; walk(path.join(dir, "commands"));
  };
  for (const d of [...projects(folder), home()]) scan(d, "", d);
  const synced = path.join(home(), "skills/synced");         // skills that come with the Claude account
  for (const account of dirs(synced)) for (const name of dirs(path.join(synced, account))) take(name, path.join(synced, account, name, "SKILL.md"), path.join(synced, account, name));
  for (const [name, dir] of plugins(folder)) scan(dir, name + ":", dir);
  kept.set(folder, { at: Date.now(), map }); return map;
}

const BUILT_IN = [{ name: "compact", description: "Summarize the chat so far to free up context" }, { name: "review", description: "Codex reviews the changes that are not committed, or what you write after it" }];
function list(folder) {
  const own = [...find(folder).values()].map(({ name, description, argumentHint, claudeOnly }) => ({ name, argumentHint, description: (claudeOnly ? "(uses Claude Code's own tools, may not work fully) " : "") + description }));
  return [...own, ...BUILT_IN.filter(b => !own.some(c => c.name === b.name))];
}

// "/name words" as what it stands for: { name, args } for one that Codex has itself, or { text } with the file filled in. Null if it is not a command.
function expand(folder, prompt) {
  const m = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(prompt); if (!m) return null;
  const name = m[1].replace(/^anthropic-skills:/, ""), args = (m[2] || "").trim(), c = find(folder).get(name);
  if (!c) return BUILT_IN.some(b => b.name === name) ? { name, args } : null;
  const dir = path.dirname(c.file), words = (args.match(/"[^"]*"|'[^']*'|\S+/g) || []).map(w => w.replace(/^(["'])(.*)\1$/, "$2")); let used = false;
  const text = parse(c.file).text.replace(/\$ARGUMENTS(?:\[(\d+)\])?|\$([1-9])(?![\d.,])/g, (all, i, n) => { used = true; return i ? words[+i] || "" : n ? words[n - 1] || "" : args; })
    .replaceAll("${CLAUDE_SKILL_DIR}", dir).replaceAll("${CLAUDE_PLUGIN_ROOT}", c.root).trim();
  return { text: `The person used their command /${name}. Follow these instructions, which are saved in ${c.file}. Files they mention without a full path are in ${dir} or in the project.${/!`|^@|\s@[\w./]/m.test(text) ? " Where they contain !`command`, run that command and use what it prints. Where they contain @path, read that file." : ""}${c.claudeOnly ? " They were written for Claude Code. If they name a tool you do not have, do the same with the tools you have, and ask the person directly in place of a question tool." : ""}\n\n<command name="/${name}">\n${text}\n</command>${args && !used ? `\n\nWhat the person wrote after the command: ${args}` : ""}` };
}

// Folders of skills that Codex may also pick by itself, as Claude Code does. Those of plugins are left to the / menu, since there can be hundreds.
const skillRoots = folder => [...projects(folder), home()].map(d => path.join(d, "skills")).filter(d => fs.existsSync(d));

module.exports = { expand, list, skillRoots };
