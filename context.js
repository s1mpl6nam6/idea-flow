// What the person wants chats to know: text and files for every chat, and for each box. It travels with a prompt, since
// Claude Code keeps the instructions a chat began with, and only when it differs from what that chat was last given.
const { createHash } = require("node:crypto");
const mark = (text, files) => text || files.length ? createHash("sha1").update([text, ...files.map(f => f.id)].join("\0")).digest("hex").slice(0, 12) : "";

// `knows` = { every, box, files }: marks of the versions a chat already has, and the files it was given at any time.
// `show` gets the files it was not given yet, and returns a line on each and on the ones it has.
// Returns what it knows from now on and, if something is new, `told` (for the page) and `note` (for Claude).
module.exports = function news(knows, every, box, show) {
  const text = box?.context || "", files = box?.files || [], had = knows?.files || [], now = { every: mark(every.text, every.files), box: mark(text, files), files: had };
  if (now.every === (knows?.every || "") && now.box === (knows?.box || "")) return { knows: now };
  const all = [...every.files, ...files], fresh = all.filter(f => !had.includes(f.id)), lines = show(fresh, all.filter(f => had.includes(f.id)));
  now.files = [...had, ...fresh.map(f => f.id)];
  const part = (tag, text, files) => text || files.length ? `<${tag}>\n${[text, files.length && `Files:\n${files.map(f => lines.get(f.id)).join("\n")}`].filter(Boolean).join("\n\n")}\n</${tag}>` : `<${tag}>(empty)</${tag}>`;
  return { knows: now, told: { every: every.text, everyFiles: every.files, box: text, boxFiles: files, title: box?.title || "" }, note: `<shared_context>
The person keeps notes in Idea flow that several of their chats share. This is the current version, complete. It replaces every earlier <shared_context> in this chat, and where it differs from what was said before, go by this one. Files that are no longer listed do not count any more. Apply it from now on without remarking on it, and pass on what matters when you give an agent instructions.
${part("for_every_chat", every.text, every.files)}
${box ? `This chat is in a group${box.title ? ` named ${JSON.stringify(box.title)}` : ""}:\n` : ""}${part("for_this_group", text, files)}
</shared_context>` };
};
