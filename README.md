# Idea flow

Branching chats with Claude. It runs on your computer and sends prompts through the Claude Code CLI you are signed in to, so it uses your Claude plan and not an API key.

## Start

You need Node 20 or newer and [Claude Code](https://code.claude.com/docs). Run `claude` once and sign in with your plan. Then, from this folder:

    node server.js ~/some/project

Open http://localhost:4141. The folder is what Claude can look at. Leave it out to use the current one.

It opens on one conversation, read from top to bottom. Where the talk split, links under the reply take you down the other branches. "Map" shows everything as cards.

On the map, a card is one chat until you change it. Click a card, or shift-click several, then:

- "Split into turns" gives each turn in the selected cards its own card. "Split card here", under a turn in an open card, splits at that one place.
- "Join into one" shows a line of cards as a single chat, including a chat and a branch that follows from it. If the first chat also went on another way, that part gets its own card.
- "Reset" goes back to one card per chat for the chats you selected.

This only changes how the map looks, and is remembered in your browser. Replying on the last card of a chat carries it on. Replying on an earlier piece starts a branch from there.

## Status

On the map, a label under a card shows where it stands:

- **Working:** Claude or one of its agents is busy.
- **Waiting for you:** it needs an answer or your permission.
- **Completed** or **Failed:** it finished and you have not looked at it yet. Clicking the card, or having the chat open in front of you, clears the label.
- **No label:** normal.

## Boxes

A box is a named frame around cards on the map.

- **Make one:** press "Draw box" and drag over the cards, or select cards and press "Box". Then type a name. A card counts as inside when its middle is. Shift-drag over the canvas selects cards without making a box.
- **Outline** and **Text**, shown when you point at the box, color its frame and its name.
- **Change what is in it:** drag a corner. Cards that would join are outlined and cards that would leave fade. When you let go, the box fits itself to its cards and moves the others outside. "Take out of box" does the same for selected cards.
- **It follows its cards.** Opening, closing or adding chats resizes it. New prompts and branches from a chat in a box start in the same box.
- **Minimize** (−) shrinks it to its name. Arrows lead from it to any chats that follow from it but are not inside. A dot shows if a chat inside is working, needs you or finished. Click it to open it again.
- **Remove box** leaves the chats alone.

A chat is in one box at a time, and boxes do not nest. They are saved with the map. Claude does not see them.

## Keyboard commands

Press Ctrl+A, let go, then press the key of a command, as in tmux (a terminal program where one shortcut makes the next key a command). This also works while you are typing. Esc cancels.

### Moving through the tree

| After Ctrl+A | Goes to |
| --- | --- |
| ↑ or `k` | the chat this one branched from |
| ↓ or `j` | a chat that branched from this one: the one you came up from, or else the leftmost |
| ← or `h`, → or `l` | the next chat on the same level |

After a move you can keep pressing these keys without Ctrl+A, as long as you do not pause (0.7 seconds). In a text field only the arrow keys do this, so you can start typing.

On the map, Enter opens the selected card. Going down from a folded card unfolds it. A minimized box or an archived card counts as one step, and Enter opens it. On the full page, the same keys change which chat you read.

### Going to a box

`s` lists the boxes on the map, also from the full page. Move with the arrow keys or `j` and `k` and press Enter, or press the number of one of the first nine. Esc closes the list and puts you back where you were.

The map then shows that box, opened if it was minimized, with one of its cards selected. Enter opens the card, or if it is already open you can type in it right away.

Ctrl+A no longer goes to the start of the line in text fields (or selects all, on Windows and Linux). Press it twice for that.

## Worktrees

A git worktree is a second copy of the project folder with its own git branch, so chats can work on different branches at the same time. This needs a map whose folder is in a git project.

- **On the map,** cards that work in the same worktree lie on a rounded, hatched area with the name of its branch. Areas draw and update themselves. The main folder has none.
- **Works in,** next to "Options", says where the next prompt will run. Click it to choose another worktree or make a new one. Making one can copy changes you have not committed. Files git ignores, such as `node_modules` or `.env`, do not come along.
- **Every prompt has its own place.** The next prompt starts where the one before it ended, and a branch from an older reply starts where that reply ended.
- **Claude can move by itself,** for example when you ask it to work in a new worktree. The chat then goes on in a new card, and the prompt shows the move, such as `main → search`. Claude is asked to enter a worktree and leave the branch of a shared folder alone.
- **Agents** work where the chat that started them does, unless Claude gave them a worktree of their own.
- **Before a prompt is sent,** you are asked what to do if its folder is gone or is on another branch than the prompt box says.
- **+1** on "Works in" means another chat is working in the same place right now, and the two may change the same files.

New worktrees go in `.claude/worktrees/` in the project, where Claude Code puts its own. That folder is added to `.git/info/exclude`, a list of ignored files that stays on your computer. Idea flow never deletes a worktree. Use `git worktree remove <folder>` for that.

A move with a plain `cd` to another worktree is not noticed. Chats you import start in the folder they began in.

### Archive

Select one or more cards on the map and press "Archive". Each card and everything under it shrinks to one small button with its title and the number of cards tucked inside. Click the button to bring them back. Its dot shows if something inside is working, needs you, or finished without being looked at.

Archiving only changes the map. The chats keep running and Claude's context stays the same. The browser remembers what is archived, so another browser shows every card.

## Attachments

Use the paperclip, paste into the prompt box, or drop files on the page or on a card on the map. A prompt can have up to 20 files of up to 50 MB each.

- Claude sees images, PDFs up to 10 MB and text files up to 60 kB directly. Large images are shown to it at 2,000 pixels.
- For every file Claude also gets the path of the full copy, so it can open other types with its tools or copy a file into your project. With tools set to "None", it cannot open those.
- Files are copied to `data/files/`. Deleting a chat deletes its files.

## Colors and highlights

- **Cards:** on the map, click a card, or shift-click several, and press "Color". New turns in a chat take the color of the turn before them. Splitting a card keeps its color on every piece, and a joined card shows the color of its first turn.
- **Text:** select part of a prompt or a reply and pick a color. Click a highlight to change its color or remove it. Where a highlight overlaps a passage you branched from, clicking opens the branch, so select the text to change the highlight there.

The picker shows the 8 colors you used last, newest first. "More" opens a palette of 30, and below it you can mix any color or type its code. Dark and light colors are adjusted on cards and behind text so the words stay readable. Recent colors are remembered in your browser.

Both are saved with the map. Claude does not see them. Running a reply again with "Try again" removes the highlights on the old reply.

## Command line

`--port 5000` changes the port. `--allow-skip-permissions` adds a "Skip all checks" choice, which lets Claude run anything without asking. Anything after `--` goes straight to `claude`. If the server cannot find Claude Code, set `CLAUDE_BIN` to its full path.

## Everything from Claude Code

Each chat runs the real Claude Code in the folder you chose, so your settings, CLAUDE.md, agents, skills, slash commands, hooks, plugins and MCP servers all load as they do in the terminal. Type `/` for commands. "Options" sets the model, permissions, agent, effort, tools and folder for a chat, and lists the MCP servers it can reach.

- When Claude needs permission, has a question or has a plan to approve, it asks inside the chat.
- To add an MCP server, use `claude mcp add` in a terminal and press Refresh. To sign in to one, run `claude` and then `/mcp`.
- Only open folders you trust. MCP servers a project defines start by themselves.

## Agents Claude starts

Every agent gets its own dashed card, joined to the chat that started it. You can open it while it works and see its instructions, steps, replies and permission requests. "Stop agent" stops that one only.

You can message an agent while it works. Claude Code has no direct line to a running agent, so the chat that started it is asked to pass your words on. That costs that chat one short turn, the agent reads the message after its current step, and it sees it as coming from its coordinator and not from you.

Once it has finished, your next message carries on with the agent directly, with its full context. The chat that started it does not hear about that.

A chat counts as busy until its agents are done. Agents in imported chats show up as cards too.

Chats that work in the same folder can overwrite each other's changes to a file. Give them [worktrees](#worktrees) to keep them apart.

## Importing Claude Code chats

"Import" lists the chats Claude Code has saved on this computer. The one you pick is copied into a new map as a single card, and the original is never changed. Branching from an earlier message gives Claude the real transcript up to that point, including files it had read. Messages you had rewound are left out. Imported chats keep working in the folder they came from.

## Overhead

Measured with Sonnet, Claude Code 2.1.357, no CLAUDE.md or MCP servers. Your own CLAUDE.md files and MCP servers add to these. Each agent Claude starts has a context of its own and uses your plan as well.

| Tools, under Options | Tokens before your first message |
| --- | --- |
| None | 3,400 |
| Read files and search the web | 7,100 |
| Everything (default) | 21,000, the same as Claude Code itself |

Idea flow itself adds 66 tokens, a short note about how replies are displayed, and in a git project about 35 more about worktrees. Each prompt also takes about a second to start. A branch reuses the prompt cache of the chat it came from. Switching model does not, so the new model reads the whole history afresh once.

## How separate contexts work

Claude Code saves each reply as a session. The next prompt runs `claude -p --resume <session> --fork-session`, which copies the history up to that reply into a new session. Every reply is therefore a snapshot that any number of branches can start from, with any model. A branch knows what came before it and nothing from its siblings.

Claude Code deletes old sessions after a while. When one is missing, the server sends the saved text of the conversation in its place, so old maps keep working.

## Files

- `server.js`: runs Claude, saves maps to `data/`, only answers pages opened from this computer
- `files.js`: keeps attached files and turns them into what Claude is given
- `worktrees.js`: finds, makes and tells apart git worktrees
- `sessions.js`: finds and reads saved Claude Code chats
- `public/app.js`: the reading page, cards, layout, camera, replay
- `public/text.js`: Markdown, formulas, quotes
- `public/sample.js`: what you see when `public/index.html` is opened without the server
- `public/vendor/`: KaTeX 0.16.11, marked 15.0.12, DOMPurify 3.5.2, Instrument Sans
- `npm test`: server tests, using a stand-in for Claude
