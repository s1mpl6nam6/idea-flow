# Idea flow

Branching chats with Claude and GPT. It runs on your computer and sends prompts through the Claude Code CLI and OpenAI's Codex, as you are signed in to them, so it uses your Claude and ChatGPT plans. API keys are optional.

## The desktop app

Bluetree also comes as an app with a window of its own. It has its server, written in Rust (a programming language that compiles to one program), inside, so it needs no Node and no browser. It does need [Claude Code](https://code.claude.com/docs), signed in, and Codex for GPT models.

To build it you need [Rust](https://rustup.rs) and Tauri's build tool. Tauri makes desktop apps that show their page in the system's own web view, here WebKit.

    cargo install tauri-cli --version '^2' --locked
    ./install-mac.sh

That puts Bluetree in your Applications folder. Use the script once to install a version with the update menu. After that, choose **Bluetree → Install New Version…**, pick the Bluetree source repository, and confirm the build. It builds the committed local `main` branch while you work. Merge your changes into `main` first. Rust and Tauri's build tool are still needed on the Mac that builds the update.

When **New Version Ready. Restart…** appears, restart from the prompt or the menu. If work is running, choose **Wait and Restart** to restart when it finishes, **Stop and Restart** to stop it now, or **Cancel** to decide later. The replacement opens with your existing maps. If a build fails, the prompt gives the build log location. **Bluetree → Restore Previous Version…** swaps back to the previous installed app using the same restart options.

- **First start:** it asks for the `data` folder of the version in the browser and copies your maps. The old ones stay where they are. From then on the two are separate. To do this later, press "Import" and choose the folder under "Maps from another Bluetree". Maps the app has already are left as they are, and the shared context comes along if the app has none.
- **Your data** is in `~/Library/Application Support/Bluetree`. "Show Data Folder" in the View menu opens it. Wherever this file says `data/`, the app uses that folder.
- **New chats** work in your home folder until you choose another one under "Options".
- **Closing the window** leaves chats running, and the Dock icon brings it back. Quitting stops them, and asks first.
- **While chats work,** the Mac does not go to sleep by itself. The number on the icon counts chats that wait for you or that you have not viewed yet. You get a notification when one finishes or needs you while you are in another app.
- **Links** open in your browser, and attached pictures and PDFs in a window. Other files go to your Downloads folder.
- **"Skip all checks"** needs `open -a Bluetree --args --allow-skip-permissions`.

So far it has been tried on macOS only.

### Use Bluetree on a phone

Leave Bluetree open on an awake Mac. Install [Tailscale](https://tailscale.com/download) on the Mac and phone and sign in to the same private network. Enable the Tailscale command-line tool on the Mac. Check `tailscale serve status` for an existing service on port 8443. If free, run this once and follow the link if Tailscale asks you to enable HTTPS.

    tailscale serve --bg --https=8443 http://127.0.0.1:4149

1. In Bluetree on the Mac, click the chat count at bottom left, then **Use on phone**. Paste the private address printed by Tailscale and choose **Create pairing code**. Phone access starts off. Only pair a trusted phone because it can use your plans and run commands through your chats.
2. Scan the QR code within five minutes. In Safari use Share → Add to Home Screen. In Chrome use Install app or Add to Home screen. If the icon opens a pairing screen, generate a fresh code on the Mac and enter it there. Each successful pairing replaces the previous session.
3. In the Home Screen app, tap the chat count → **Phone notifications** to opt in. Alerts say when a chat finishes, fails or needs an answer. On the map, tap **Select** to toggle several cards by touch. The phone keeps its own layout and uses the Mac's maps and project folders.
4. On the Mac, **Turn off and forget phone** closes the phone listener and removes the saved session and notification subscription. To remove the separate [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) forwarding rule, run `tailscale serve --https=8443 off`. The rule persists across restarts and forwards to whichever program uses local port 4149. Reserve that port for Bluetree.

### Working on it

    cd crates/desktop && cargo tauri dev

This opens "Bluetree Dev", an app of its own with its own maps in `~/Library/Application Support/Bluetree Dev`, so the installed one stays open and unchanged.

- **The page** (`public/`) is read from this folder every time: save, then press Cmd+R.
- **Rust code** (`crates/`): save, and it recompiles and starts again by itself. That stops chats running in it.
- **In a browser:** `cargo run -- ~/some/project` starts only the server, at http://localhost:4141. It uses the same maps as Bluetree Dev, so not both at once. `cargo run --release` uses those of the installed app. `--data` or `IDEA_FLOW_DATA` names another folder.
- **Tests:** `npm run test:rust` runs the same tests as `npm test`, against the Rust server.

The Node server below is deprecated. New features target the Rust server in the desktop app.

## Start with Node


You need Node 20 or newer and [Claude Code](https://code.claude.com/docs). Run `claude` once and sign in with your plan. Then, from this folder:

    node server.js ~/some/project

Open http://localhost:4141. The folder is what Claude can look at. Leave it out to use the current one.

It opens on one conversation, read from top to bottom. Where the talk split, links under the reply take you down the other branches. "Map" shows everything as cards.

Open **Manage current map** (⋯ beside the map selector) to rename the map or delete it. A name you set before the first prompt stays in place. Deleting a map removes its chats, boxes, notes and to-do lists from Bluetree after you confirm. Wait for any running chats on the map to finish first. Bluetree opens another map, or starts a blank one if you deleted the last map.

On the map, a card is one chat until you change it. Click a card, or shift-click several, then:

The buttons are icons in the bar on the right side of the map. Point at one to see its name.

- "Split into turns" gives each turn in the selected cards its own card. "Split card here", under a turn in an open card, splits at that one place.
- "Join into one" shows a line of cards as a single chat, including a chat and a branch that follows from it. If the first chat also went on another way, that part gets its own card.
- "Reset" goes back to one card per chat for the chats you selected.

Shift-click or Command-click a prompt or reply to toggle an open card in the selection. Selected cards can be anywhere on the map: scroll or zoom between clicks and the selection stays. Click the empty canvas to clear it.

This only changes how the map looks. The Rust server remembers it in `data/page/`, the Node one leaves that to your browser. Replying on the last card of a chat carries it on. Replying on an earlier piece starts a branch from there.

## GPT models through Codex

Codex is OpenAI's coding agent. If it is installed and signed in, its models are in the model list under "Options", next to Claude's.

    npm install -g @openai/codex
    codex login

- **Which models:** the ones Codex offers your account. New ones need a recent Codex, so if one is missing, run the install line again and press Refresh. If Codex is installed twice, by itself and in its app, the newest is used.
- **Switching in the middle of a chat** works both ways. The new model gets the prompts and replies so far as text, without the steps and files of the other one. The prompt box says so before you send. Coming back to a model that was in the chat before keeps what it knew and adds what was said since.
- **Branches, stopping, attachments, worktrees, shared context, boxes and usage** work as with Claude. Codex cannot be shown PDFs and gets their path. It does not move to another worktree by itself.
- **Your instructions:** Codex also gets `~/.claude/CLAUDE.md`, and the project's `CLAUDE.md` if there is no `AGENTS.md`.
- **Commands:** `/` lists your Claude Code skills and commands, plugins included. Their text is sent to Codex filled in. Those written for tools that only Claude Code has say so and may not work fully. `/compact` and `/review` are Codex's own, unless you have one with that name.
- **MCP servers** are those set up in Codex, with `codex mcp add`.
- **Agents that Codex starts** show as steps and get no cards of their own.
- **In the Codex app** each chat is one conversation, and so is each branch.

| Permissions | What Codex does |
| --- | --- |
| Ask first | Looks around freely. Asks before it edits, runs something that changes files, or goes online |
| Accept edits | Edits and runs commands in the folder without asking. Asks before going outside it or online |
| Plan first | Writes a plan and changes nothing. Then choose another mode and tell it to go ahead |
| Auto | As Accept edits, but a second OpenAI model answers most requests |

The guide and "Summarize them first" always use Claude.

## Models on your computer, with Ollama

[Ollama](https://ollama.com) runs language models on your own computer. Its models are in the model list under "Options", in the group "Ollama", when the Ollama app is running and Codex is installed. Codex reads files, runs commands and edits for them, but you need not be signed in to it. Requests go to Ollama and not to OpenAI, cost nothing and use none of your plans. This is in the Rust server only.

- **Which models:** those that can use tools. The others are named under the options when you choose an Ollama model. After `ollama pull`, press Refresh. Models with "Ollama's cloud" after their name run on Ollama's servers.
- **What works:** branches, stopping, switching in the middle of a chat, attachments, shared context, boxes, `/` commands and MCP servers, as with GPT models. Web search, ChatGPT apps and helper agents are off, because they are OpenAI's. A model that cannot see pictures is told that one was left out.
- **Permissions:** "Ask first" asks before each command, except plain reads such as `ls`, `cat` and `grep`. After a yes, the command can write in the project folder. If it needs more, you are asked again. There is no "Auto", since that uses an OpenAI model.
- **Effort:** for models that can think. "none" turns thinking off, which is faster.
- **Context length:** a chat needs at least 16,384 tokens, because Codex's instructions take 4,000 to 9,000. If Ollama gives a model less, the chat says so. Change it in the settings of the Ollama app.
- **Speed and quality:** the first prompt waits until the model is in memory. Small models make more mistakes, and very small ones (1B) cannot handle Codex's tools. If a model goes on without end, press Stop.
- **Another address:** set `GUIDE_OLLAMA_URL` before starting the server. The Guide uses the same one.

## API keys

Under "Options" you can add a key from Anthropic or OpenAI. Its models then appear in groups of their own in the model list. Only chats that use those are billed to the key, and they say "API key" next to the model. Nothing changes from a plan to a key by itself, also not when a plan runs out.

A key is checked with the company, then kept in your Mac's keychain, where macOS stores passwords. The page only ever gets its last four characters. Claude Code passes its key on to the commands it runs, as it does in a terminal. Codex does not.

## The list of maps

All your maps are listed down the left side of the window. Click one to open it in the pane you are in, or press Cmd (Ctrl on other systems) with the click to open it in a new pane. If you are in a terminal or on a website, it opens in the map pane you used last. What you typed on a map and did not send is still there when you come back to it, until you close or reload the window.

- **Order:** starred maps come first, then folders by name, then the other maps by when they last changed. A map in a folder is listed only there, and also under Starred if it has a star.
- **Star:** point at a map and click the star, or drag the map onto Starred.
- **Folders:** the plus beside Folders makes one. Drag maps onto it, or choose the folder in the menu of a map (the three dots, or a right-click). To take a map out, drag it onto the maps below the folders or choose None in its menu. Click a folder to fold it. Removing a folder keeps its maps. A folder here only sorts the list. It has nothing to do with the project folder a map works in.
- **Find:** type part of the name of a map or folder and press Enter for the first one. The last line of the results [searches prompts and replies](#search-chats) for the same words.
- **Marks:** a dot shows a map with a chat that waits for you (amber), failed (red) or finished and has not been viewed (green). The moving tree shows that a chat is running. A folded folder shows the mark of the maps in it.
- **Menu:** open in a new pane, star, rename, move to a folder, delete.

Hide the list with the button at its top, and show it with the first button in the top bar of a map. In a window too narrow for both, it opens over the panes and closes when you choose a map.

Press Ctrl+A, then `m`, to go to the search field of the list. Press it again to hide the list.

| In the list | What it does |
| --- | --- |
| ↑ ↓ | moves through the maps |
| Enter, Cmd+Enter | opens the map, or opens it in a new pane |
| Space | opens the map and stays in the list, to look through several |
| `s` | stars the map |
| `r` | renames the map or folder |
| `m` | opens its menu |
| ← → | folds and unfolds a folder |
| Esc | clears the search, then goes back to the pane |

Stars and folders are kept with your maps, in every window. The menu with the current map in the top bar groups maps the same way, also on a phone, which does not have the list. The Node server does not have stars or folders.

## Search chats

Select **Search** (the magnifying glass) in the top bar and enter a word or phrase. Search finds literal matches, ignoring case, in saved prompts, their [names](#names) and replies across all maps, including archived chats. Each result shows an excerpt. Select one to open the matching turn. Search runs locally without a model.

## The guide

The Guide uses its own model and sees every chat on every map and how they branch. Press the robot in the top bar ("Meta Agent"), or Ctrl+A and then `g`, and ask for example:

- "Take me to where I learned about compound interest." It opens that chat, on another map if need be, scrolls to the passage and marks it for a few seconds.
- "Move all conversations where I talked about taxes into a box named Taxes." It makes the box or uses the one with that name. A box holds chats of one map, so if chats on several maps fit, each map gets its own.
- "What did I decide about the database?" It answers with links to the chats.
- "Which worktrees are not merged yet?" It lists the ones with commits or uncommitted changes that the main branch does not have, whether merging would conflict, and the chats that worked there.
- "What is left on my to-do lists?" It reads your [notes and to-do lists](#notes-and-to-do-lists) on every map, but cannot write in them.

What to know about it:

- **It can box chats or individual prompts.** Ask it to box specified prompts without splitting the card. Each selected prompt gets a named outline inside the conversation. On the map, a card gets the box as its frame when all its prompts are in that one box, so press "Split into turns" to see the boxes of a chat that has several. Multiple prompts can share a box name and color. Ask for whole chats to box the cards on the map.
- **It can read your [shared context](#shared-context),** with the text files in it: "Which boxes have context?" It cannot change it. Before it removes a box that has context, or takes out its last chat, it asks you.
- **It can color cards.** "Make every chat about the server blue" colors those cards and leaves their boxes alone. It can also take colors away.
- **It knows which cards are archived and which chats were [combined](#combining-chats),** so you can ask for them. It cannot archive or combine. If it takes you to an archived chat, that chat comes back out of the archive.
- **"Undo changes"** under an answer puts boxes and colors back. Changes you made yourself since then stay.
- **It can read project files** when a question needs them: those in the folders your maps work in and in their worktrees. Finding and sorting chats does not use them. The panel shows each file it opens. Files that git ignores are left out, and so are common names for secrets, such as `.env` or `*.pem`.
- **What counts as merged:** it tries the merge without touching your folders. If that would change nothing, the work is merged, also when it was squashed into one commit. The main branch on your computer counts, and the one on GitHub as of your last `git fetch`.
- **It cannot change anything but boxes and card colors.** It cannot edit files, merge, write in chats or delete them, and it has no access to the web or your MCP servers.
- **It can compare chat usage.** Ask which chats cost the most on this map or across all maps, or ask for a chat and its branches. The Guide reports recorded token counts and estimates at API prices, and flags turns with missing prices.
- **It searches the text of prompts and replies,** trying related words, and reads the chats that look right. It does not see the steps Claude took or what is inside attachments. Claude Code chats have to be imported first.
- **Choose a model in the Guide panel.** Sonnet is the default and uses your Claude Code plan. The choice is saved in your browser and applies to the Guide.
- **Ollama.** Run Ollama and pull a model that supports tool calling. Installed models appear when you open the Guide. Bluetree connects to `http://127.0.0.1:11434` by default. Set `GUIDE_OLLAMA_URL` before starting the server if Ollama listens elsewhere. Choose a local model to keep the Guide's requests on your machine.
- **GPT.** The Guide offers the Codex models from regular chats when you are signed in, and the same OpenAI API-key models when you have a key saved in Bluetree settings. For direct API access, set `GUIDE_OPENAI_API_KEY` in the server environment. The picker shows `gpt-5` by default. Set `GUIDE_OPENAI_MODELS` to a comma-separated list of model IDs that support tools in Chat Completions. OpenAI bills these requests through its API. The selected provider receives the Guide conversation and any chat excerpts or file contents returned by its tools.
- It remembers what you said to it until you press "Clear".

## Shared context

Write down once what your chats should know: facts, decisions, how you like answers. Press "Context" (the book in the top bar), or Ctrl+A and then `c`. It can hold text and up to 20 files: use the button, paste, or drop them on the window.

- **Every chat, on all maps** is what all chats get, such as who you are and how you like answers.
- **This map** is for the chats on the map you have open, on top of the first, such as what the project is. The window opens on this one.
- **A box** can have its own, for the chats in it, on top of both. Choose the box under "For", or press "Context" on the box. A green dot shows where there is some.

To keep a chat small, for example with a small model, turn off "Use shared context" under Options. The chat then gets nothing new from any of the three. What it got before stays in its history. The choice is remembered for each model: turned off with Haiku, it is off in new chats with Haiku and stays on for the others. Agents that Claude starts do as the chat that started them.

After a change, each chat gets the new version with its next prompt, including old and imported chats and agents you write to. It replaces the version the chat had, and clearing it tells the chat that it is gone. The same happens when a chat is moved into, out of or between boxes with context. A chat that is working when you save gets it with your next prompt there.

It is sent only when it changed for that chat, not with every prompt. A chat is shown each file once: after a change to the text it is only reminded of the files it has. Every chat that gets an image or PDF pays for it in tokens once, so large ones add up over many chats. It is sent once more after a chat was summarised to free up space, and after a `/` command, which may not pass it on. "Sent with your shared context" above a prompt shows what went along.

Claude sees files as it does [attachments](#attachments): images, PDFs up to 10 MB and text files up to 60 kB directly, and the path for anything else. An agent that is at work gets the paths. Files are copied, so to update one, remove it and add the new version. They are kept in `data/files/shared/`, and once no chat refers to one any more, it is deleted when the server starts, at the earliest a day after it was added.

Removing a box deletes its context, and so does taking out its last chat. Deleting a map deletes the context of the map and its boxes. [The guide](#the-guide) can read shared context but does not follow it. The Node server does not have context for a map or the switch. The text for all maps is in `data/context.md`; change it in the app, because the file is read only when the server starts.

## Status

On the map, a label under a card shows where it stands:

- **Working:** the Bluetree branches grow from the stem and fade from top to bottom while a chat or agent is busy. It stays still with Reduce Motion enabled.
- **Waiting for you:** it needs an answer or your permission.
- **Completed** or **Failed:** it finished and you have not looked at it yet. Clicking the card, or having the chat open in front of you, clears the label.
- **No label:** normal.

The bottom left corner counts the chats on all your maps that are running and those that finished or failed and that you have not viewed yet. Chats that wait for you are counted there too. Click it for the list. Choose a chat to see its latest activity, even on another map. "Mark all as viewed" clears the finished ones. Agents are left out, unless one waits for you or you wrote to it yourself.

## Usage

How much of your Claude plan and your ChatGPT plan is used, of the last 5 hours and of the week, is shown for both at once: under the prompt box, and on the map in the bottom left corner. It is looked up when you open the page, every 4 minutes and after each reply, so it includes what you use outside of this app. Looking it up uses no tokens. A plan you are not signed in to is left out.

Select one or more cards on the map and a score card in the bottom right corner shows what they used. If other cards follow from them, a second column adds every branch and agent underneath. It updates while Claude works. Click its title to expand or collapse it. Bluetree remembers this choice separately for compact and large map views.

| Line | What it counts |
| --- | --- |
| Context now | How much Claude had in front of it at the end of the last turn, out of the most it can take. For several cards, the largest one, because branches share their history |
| Fed in at the start | What the first turn on the card was given: instructions, tools and everything said before it |
| Tokens in | Everything sent to Claude, split into new and from cache (sent before and remembered). Each call sends the whole context again, so this grows much faster than the context |
| Tokens out | Everything Claude wrote, thinking included |
| Calls | How often Claude was called. Every round of tool use is another call |
| At API prices | What it costs with an API key. With a plan it is covered. For GPT models it is worked out from OpenAI's price list of December 2026, in `engines/codex.js`. Models that Ollama runs on your computer cost $0. Agents are counted with the chat that started them, so an agent's own card shows "–" |

Tries that failed or were stopped count too, as far as Claude Code reported them. For turns from before this was added, the tokens are looked up in Claude Code's saved chats, without a price ("over $1.20" means some turns have none). Turns it has already deleted are listed as "without a record".

## Combining chats

Select two or more cards (Shift-click) and press **Combine**. A new chat appears that knows all of them. The chats you combine stay as they are.

They can be anywhere on the same map. The button is gray, and the text beside it says why, while one of them is still working, or when one follows from all the others: a chat already knows everything above it, so carry on in that one.

Claude Code can only carry on one session, so the new chat carries on from one of them and keeps everything in it, also the files Claude read. It gets the prompts and replies of the others as text, without the steps Claude took. It starts with the chat that has the most context, because that one would lose the most as text. **Carries on from** picks another.

Before you send, the card shows how many tokens the others add. History the chats share is not sent twice. The text goes along with the first prompt and stays in the context, like anything else in a chat.

**Summarize them first** gives Claude a summary of each of the other chats, at most about 500 words. That takes one extra call to Claude Sonnet per chat, which **Usage** counts with the first turn. Use it for long chats. Details can get lost.

Dotted lines on the map lead from the other chats to the combined one. **Combined with 2 other chats** above the first prompt shows the text Claude got.

## Boxes

A box is a named frame around cards on the map.

- **Make one:** press "Draw box" and drag over the cards, or select cards and press "Box". Then type a name. A card counts as inside when its middle is. Shift-drag over the canvas selects cards without making a box, and adds to the ones already selected.
- **The two dots,** shown when you point at the box, color its frame and its name.
- **Change what is in it:** drag a corner. Cards that would join are outlined and cards that would leave fade. When you let go, the box fits itself to its cards and moves the others outside. "Take out of box" does the same for selected cards.
- **It follows its cards.** Opening, closing or adding chats resizes it. New prompts and branches from a chat in a box start in the same box, except in a box the guide made for single prompts: a new prompt stays out of it.
- **Minimize** (−) shrinks it to its name. Arrows lead from it to any chats that follow from it but are not inside. A dot shows if a chat inside is working, needs you or finished. Click it to open it again.
- **Remove box** leaves the chats alone.

A chat is in one box at a time, and boxes do not nest. They are saved with the map. Claude does not see them, except for the [shared context](#shared-context) you give a box.

## Notes and to-do lists

At the left edge of the map are two post-its, "Note" and "To-do". Drag one onto the map and write. A click on one puts it in the nearest free space next to the selected card, and so does Ctrl+A and then `n` or `t`, also from the full page.

- **Move and resize:** drag it anywhere but in words you are editing. Drag the bottom right corner (folded on a note, marked with two lines on a list) to resize it. The words grow and shrink with the paper; what does not fit scrolls.
- **It stays with what it lies next to.** A note belongs to the nearest card or box, outlined while you drag, and moves along when the map rearranges itself. It is hidden while that card is folded away, archived or in a minimized box. A note far from everything stays where it is. If its chat is deleted, the note stays; only deleting the whole map deletes its notes.
- **To-do lists:** Enter starts the next item, and Backspace in an empty one removes it. Pasting several lines makes several items. The number and the line under the name show how many are done. While you point at the list, the color and delete buttons take the place of the number.
- **Color and delete** (×) show when you point at a note. Deleting one with words in it asks once more. [Ctrl+Z](#keyboard-commands) brings it back.

[The guide](#the-guide) can read them: ask it what is left to do, or to take you to a note. Chats do not see them. They are saved with the map.

## Panes

Split the window to see several maps, or several views of one map, at the same time. It works as in tmux (a terminal program that splits its window with a shortcut followed by a key).

| After Ctrl+A | What it does |
| --- | --- |
| `\|` | splits the pane in two, side by side |
| `-` | splits the pane in two, one above the other |
| `\` and `_` | split the same two ways, and open a [terminal](#terminals) beside or below a map, or a map beside or below a terminal |
| ↑ ↓ ← → | goes to the pane on that side. At the edge of the window it goes on at the other side |
| Alt+↑ ↓ ← → (Option on a Mac) | moves the divider beside the pane |
| `o` | goes to the next pane |
| `w` | opens a [website](#websites) in a new pane, in the desktop app |
| `z` | zooms: the pane fills the window until you press this again or go to another pane |
| `x` | closes the pane |
| Shift+`s` | lists the [sessions](#sessions) |
| `(` and `)` | go to the previous and the next session |
| `$` | renames the session |

After going to a pane or moving a divider you can repeat that without Ctrl+A, as long as you do not pause (0.7 seconds).

With several panes, Shift+arrow [moves through the tree](#moving-through-the-tree) of the pane you are in.

With the mouse, press the split button in the top bar. Once there are several panes, each has a title bar with buttons to split, zoom and close it. You can [hide the title bars](#moving-through-the-tree) with the other buttons. The keys and the dividers still work then.

- **Resize:** drag the divider between two panes. Double-click it to make both sides equal.
- **Rearrange:** drag a title bar onto the edge of another pane to put the pane there, or onto its middle to swap the two.
- **Zoom:** double-click a title bar.

In the desktop app these commands are also in the Window menu.

A new pane opens on the same map, at the chat you were on. Choose another map in the pane's own list. Each pane has its own map, view, zoom, open cards and [guide](#the-guide) panel. Changes to chats, boxes and notes appear in every pane that shows the map, and so do archived, split and joined cards. The pane with the amber border has the keyboard. The status of all chats is shown once, in the bottom left corner of the window.

Closing a pane does not stop its chats. If you wrote something there and did not send it, Bluetree asks first. Panes come back the way they were when you open the app again. A pane can be as small as 320 by 260 pixels. Panes need the desktop app or its Rust server, and a phone shows one page.

### Sessions

A session is a set of panes with a name, as in tmux. You start in one called Main. Each session has its own layout, maps, terminals and websites, and they stay open and keep running while you are in another one. Several sessions can show the same map.

Press Ctrl+A, then Shift+`s`, or the sessions button in the top bar of a map. Without a map in the window, the button is in the title bars. The Window menu of the desktop app has the commands too. As soon as there are two sessions, the button shows the name of the one you are in.

- **Create:** in the list, press `c` or click the field, type a name and press Enter. The new session has one blank pane. Press `n` there for a new map, `m` to open a map you have, `t` for a terminal or `w` for a website.
- **Switch:** click a session in the list or press its number. The arrow keys and Enter work too.
- **Rename:** the pencil in the list, or Ctrl+A `$`.
- **End:** the cross in the list. It closes the panes and terminals of the session, and asks first if a program is running or you wrote something and did not send it. Maps and chats stay. Closing the last pane ends the session too, and so does `exit` in the last terminal. The only session cannot be ended.

There is nothing to save: a session is always as you left it. After you quit Bluetree and open it again, all sessions are there. The panes of each load when you first go to it, with new shells in the same folders.

### Terminals

A pane can also be a terminal with your own shell. Press Ctrl+A, then `\` for one beside the map or `_` for one below it. These are the keys of `|` and `-` with Shift the other way around. The split menu, the title bar of a pane and the Window menu of the desktop app open one too.

- **Where it starts:** in the folder the chat works in, also when that is a [worktree](#worktrees), or else in the folder of the map.
- **From a terminal,** `|` and `-` open another terminal in the folder that one is in now.
- **The title bar** shows what is running and the folder.
- **Ctrl+A twice** sends Ctrl+A to the shell, where it goes to the start of the line. On a Mac, Cmd+← and Cmd+→ go to the start and end of the line, Cmd+Backspace deletes back to its start, and Cmd+K clears the terminal.
- **Closing:** `exit` closes the pane, and so does Ctrl+A `x`, which asks first if a program is still running. When the last pane is a terminal and closes, its [session](#sessions) ends, or a map takes its place if there is no other session.
- **A reload,** or closing the window of the desktop app, leaves shells and their programs running. The last 2 MB of what each wrote is kept, and you can scroll back 10,000 lines.
- **Quitting Bluetree** ends them, and asks first if a program is running. When you open Bluetree again, a new shell starts in the same folder.

Chats do not see your terminals. A paired phone cannot open or see them.

### Websites

In the desktop app on a Mac, a pane can also show a website, such as the app you are working on or its documentation. Press Ctrl+A, then `w`. The split menu, the title bar of a pane and the Window menu open one too. It goes beside the pane, or below it if there is more room.

- **The address bar** takes an address or words to search for, with Google or the search engine you imported. `localhost:3000` opens with http, other addresses with https.
- **Tabs:** the plus button or Cmd+T opens one. The tabs show above the address bar as soon as there are two. Cmd+W closes one, and the pane with the last one. Cmd+Shift+T brings a closed one back. Ctrl+Tab and Ctrl+Shift+Tab (or Cmd+Shift+] and Cmd+Shift+[) go through them, Cmd+1 to Cmd+8 go to one by its place, and Cmd+9 to the last. Drag a tab to move it within its pane.
- **From a website,** `|` and `-` open the same address again, and `\` and `_` a terminal.
- **With the site in use,** Ctrl+A still gives commands. Cmd+L goes to the address, Cmd+R reloads, and Cmd+[ and Cmd+] go back and forward. So does a swipe with two fingers.
- **Links for a new window** open in a new tab. Cmd+click opens any link in a tab behind this one, and Cmd+Shift+click in front. Small windows that a site opens, such as to sign you in, stay windows, with the name of the site as their title.
- **Zoom:** Cmd+plus, Cmd+minus and Cmd+0. Each site keeps its size.
- **Downloads** go to your Downloads folder, or the one you imported from Chrome.
- **Your browser:** the button at the right end of the bar opens the address there.

The sites run in WebKit, the engine of Safari, with their own cookies, so you sign in here separately or [import from Chrome](#import-from-chrome). Sites stay open when you reload Bluetree. After quitting, each pane has its tabs again, and each loads when you go to it. Chats do not see these panes, and the sites cannot reach Bluetree.

#### Import from Chrome

An empty browser pane has an "Import from Chrome" button, and the extensions menu (the puzzle piece) has the same command. Choose a profile and what to copy:

- **Cookies** keep you signed in on most sites. Chrome encrypts them with a key in your keychain (the password store of macOS), so macOS asks for your Mac password. Some sites tie a sign-in to Chrome itself, and there you sign in again. Cookies that Chrome would drop when it closes last until you quit Bluetree.
- **Settings and bookmarks:** search engine, zoom of each site, font sizes, download folder, home page and startup pages. The bookmark button in the bar has the bookmarks and those pages. Languages follow your Mac.
- **Extensions** are copied with the access to sites you gave them in Chrome. The puzzle piece opens their popups, and its Manage menu turns one off, opens its options or removes it. This needs macOS 15.4 or later. The import says which ones ask for something WebKit does not have. Extensions that work with another app on your Mac, as many password managers do, cannot reach that app from here. An extension starts with fresh data, and new versions come with the next import.

Passwords, history and open tabs are not copied. It is a copy: Chrome stays as it is, and later changes in one do not reach the other. Import again to bring in what is new, which replaces cookies, settings and bookmarks of the same name here. If macOS does not let Bluetree read Chrome's folder, turn on Bluetree in System Settings, under Privacy & Security, in Full Disk Access.

The settings and extensions are in `browser/` in the data folder. Cookies are not: they go straight to WebKit's own store.

## Keyboard commands

On the map, Ctrl+Z (or Cmd+Z) undoes the last change, and Ctrl+Shift+Z or Ctrl+Y redoes it. This covers:

- **Cards:** archiving, restoring, folding and unfolding.
- **Names:** naming, renaming and unnaming a prompt.
- **Boxes:** making, naming, coloring, minimizing and removing one, and changing which cards are in it. A removed box comes back with its name, colors, cards and [shared context](#shared-context). Edits to shared context itself are not covered.
- **Notes and to-do lists:** making, writing, ticking off, coloring, moving, resizing and deleting one. All you write before leaving a field is one step.

While you type in a note or a box name, Ctrl+Z undoes typing as usual. Undo leaves alone what was changed since in another window or by [the guide](#the-guide), which has its own "Undo changes". Each map keeps the last 100 changes until you close or reload the window, and each [pane](#panes) has its own list.

Press Ctrl+A, let go, then press the key of a command, as in tmux (a terminal program where one shortcut makes the next key a command). This also works while you are typing. Esc cancels.

### Moving through the tree

| After Ctrl+A | Goes to |
| --- | --- |
| ↑ or `k` | the chat this one branched from |
| ↓ or `j` | a chat that branched from this one: the one you came up from, or else the leftmost |
| ← or `h`, → or `l` | the next chat on the same level |

With several [panes](#panes), hold Shift with the arrow keys, since the arrows alone go to another pane. With one pane, both work.

`g` opens and closes [the guide](#the-guide). `n` adds a [note](#notes-and-to-do-lists) and `t` a to-do list. `c` opens the [shared context](#shared-context). `r` [names](#names) the selected card, or the newest prompt on the full page. `m` goes to the [list of maps](#the-list-of-maps). The keys for splitting the window are under [Panes](#panes).

`b` hides the buttons of the top bar and the map and the title bars of [panes](#panes), and shows them again. So does the button with the double arrow beside the name of the map. What stays is the list of maps, Back to chat, the status of all chats, how much of your plan is used, anything that waits for you, and the tools for cards you select. The keys of hidden buttons still work. The choice counts for every pane and is remembered.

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

Archiving only changes the map. The chats keep running and Claude's context stays the same. With the Node server, only the browser remembers what is archived, so another browser shows every card.

## Attachments

Use the paperclip, paste into the prompt box, or drop files on the page or on a card on the map. A prompt can have up to 20 files of up to 50 MB each.

- Claude sees images, PDFs up to 10 MB and text files up to 60 kB directly. Large images are shown to it at 2,000 pixels.
- For every file Claude also gets the path of the full copy, so it can open other types with its tools or copy a file into your project. With tools set to "None", it cannot open those.
- Files are copied to `data/files/`. Deleting a chat deletes its files.

## Pictures, drawings and pages

Claude can show things inside a reply. Ask for a chart, a diagram or a small interactive page, or for a file in the project to be shown.

- **What it can show:** images (PNG, JPEG, GIF, WebP), SVG drawings and HTML pages with working scripts. PDFs get a link that opens them. Images from the web are links too, because loading one tells that site you are reading the chat.
- **Code, Enlarge and Download** are under each one. "Code" is for drawings and pages only.
- **Pictures from tools,** such as screenshots, appear above the reply. Pictures Claude only opened are inside its steps.
- **Files are copied** to `data/files/` when Claude shows them, up to 50 MB each, so an old reply looks the same after the file changes or is deleted. Deleting a chat deletes the copies.
- **Pages are walled off** from Idea flow, your files and the network. They can load scripts, styles and fonts from cdnjs, jsdelivr and unpkg, and Google Fonts. They cannot save anything, and a page that needs other files next to it, such as its own `style.css`, shows without them.

Chats begun before this was added show these too, but Claude has not been told about it there. Ask it to put an `svg` or `html` code block in its reply.

## Names

A card goes by the text of its first prompt until you name it. Any prompt can have a name.

- **On the map,** select a card and press "Name", the pencil in the bar on the right side, or Ctrl+A, then `r`. This names the first prompt on the card.
- **In a chat,** point at a prompt and press "Name" above it. Click a name to change it. Ctrl+A, then `r` names the newest prompt on the full page.

The name is the title of the card, also when it is archived, and stands above the prompt in the chat. The links to branches, [search](#search-chats), the [status](#status) of all chats and [the guide](#the-guide) use it too. The prompt itself does not change. If you split a card, each piece goes by its own first prompt. To go back to the text of the prompt, press "Remove name", or save an empty one.

Names are saved with the map. Claude does not see them, except as the title of a chat you [combine](#combining-chats) with another.

## Colors and highlights

- **Cards:** on the map, click a card, or shift-click several, and press "Color", the dot in the bar on the right side. It shows the color the cards have, or a color wheel if they differ. New turns in a chat take the color of the turn before them. Splitting a card keeps its color on every piece, and a joined card shows the color of its first turn.
- **Text:** select part of a prompt or a reply and pick a color. Click a highlight to change its color or remove it. Where a highlight overlaps a passage you branched from, clicking opens the branch, so select the text to change the highlight there.

The picker shows the 8 colors you used last, newest first. "More" opens a palette of 30, and below it you can mix any color or type its code. Dark and light colors are adjusted on cards and behind text so the words stay readable. Recent colors are remembered too.

Both are saved with the map. Claude does not see them. Running a reply again with "Try again" removes the highlights on the old reply.

## Command line

`--port 5000` changes the port. `--allow-skip-permissions` adds a "Skip all checks" choice, which lets Claude run anything without asking. Anything after `--` goes straight to `claude`. If the server cannot find Claude Code or Codex, set `CLAUDE_BIN` or `CODEX_BIN` to its full path.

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

"Import" (the arrow into a tray in the top bar) lists the chats Claude Code has saved on this computer. The one you pick is copied into a new map as a single card, and the original is never changed. Branching from an earlier message gives Claude the real transcript up to that point, including files it had read. Messages you had rewound are left out. Imported chats keep working in the folder they came from.

### From the cloud

"Import" can also copy a chat from claude.ai/code. Paste its link, or leave that empty to pick from a list. If the chat worked on a git project, give the folder of your copy of it. If it had no project, leave the folder empty to use your home folder. Bluetree runs `claude --teleport` there and shows its terminal, so you answer its questions yourself. Once the chat has been copied, "Open as a map" appears.

In the desktop app, "Open as a map" can also find the transcript when Claude Code saves it under a different local project folder. The imported map still uses the folder you chose for teleport.

If the saved chat starts at a compaction boundary, Bluetree can show Claude Code's summary and the replies that follow it. Earlier messages omitted by Claude Code are unavailable.

- In a git project, Claude Code only lists cloud chats of that project, and the chat's branch has to be on GitHub.
- In a git project this happens in a new worktree by default, because it switches branches.
- Replies in the map work in the folder you gave, so without one they work in your home folder. Claude Code asks whether to trust the home folder every time.
- Replies in the map run on this computer. The secrets and settings of the cloud environment do not come along, and the chat in the cloud stays as it was.
- This works on macOS and Linux.

## Overhead

Measured with Sonnet, Claude Code 2.1.357, no CLAUDE.md or MCP servers. Your own CLAUDE.md files and MCP servers add to these. Each agent Claude starts has a context of its own and uses your plan as well.

| Tools, under Options | Tokens before your first message |
| --- | --- |
| None | 3,400 |
| Read files and search the web | 7,100 |
| Everything (default) | 21,000, the same as Claude Code itself |

Idea flow itself adds about 230 tokens, a note about how replies are displayed and how to show pictures and pages, and in a git project about 35 more about worktrees. Each prompt also takes about a second to start. A branch reuses the prompt cache of the chat it came from. Switching model does not, so the new model reads the whole history afresh once.

## How separate contexts work

Claude Code saves each reply as a session. The next prompt runs `claude -p --resume <session> --fork-session`, which copies the history up to that reply into a new session. Every reply is therefore a snapshot that any number of branches can start from, with any model. A branch knows what came before it and nothing from its siblings.

Claude Code deletes old sessions after a while. When one is missing, the server sends the saved text of the conversation in its place, so old maps keep working.

## Files

- `server.js`: saves maps to `data/`, works out what each prompt needs, only answers pages opened from this computer
- `engines/claude.js`: runs prompts through Claude Code
- `engines/codex.js`: runs prompts through Codex, and has the prices of GPT models
- `commands.js`: finds your Claude Code skills and commands and fills them in for Codex
- `keys.js`: keeps API keys in the Mac's keychain
- `files.js`: keeps attached files and what Claude shows, and turns attachments into what Claude is given
- `worktrees.js`: finds, makes and tells apart git worktrees
- `combine.js`: collects or summarizes the chats that are combined into one
- `context.js`: works out which shared context a chat has yet to be given
- `guide.js`: the guide and its tools for finding chats and changing boxes. Its talk is kept in `data/guide/`
- `notes.js`: notes and to-do lists
- `project.js`: what the guide can read of a project: unmerged worktrees and files
- `sessions.js`: finds and reads saved Claude Code chats
- `teleport.js`: runs `claude --teleport` in a terminal for the page
- `crates/server/`: the server in Rust. Its files have the names of the ones above, except: `state.rs` (what is loaded and saved, live updates), `run.rs` (starts prompts), `actions.rs` (what the person does to a map), `http.rs` (addresses and who may use them), `model.rs` (the form of a map), `trees.rs` (worktrees), `guide.md` and `guide-tools.json` (what the guide is told)
- `crates/desktop/`: the app around it: window, menus, links, downloads, first start
- `install-mac.sh`: builds the app and installs it
- `public/app.js`: the reading page, cards, layout, camera, replay
- `public/panes.html`, `public/panes.js`: the window with its sessions and panes. Each pane is a frame with `public/index.html`, and all of them share one connection for live updates
- `public/shelf.js`: the list of maps beside the panes. `crates/server/src/shelf.rs` keeps the stars and folders. The names of the folders are in `data/page/folders.json`
- `public/blank.html`, `public/blank.js`: a pane that shows nothing yet, with what it can become
- `public/store.js`: what the page remembers, such as the open map
- `public/text.js`: Markdown, formulas, quotes
- `public/guide.js`: the guide's panel
- `public/notes.js`: notes and to-do lists on the map
- `public/show.js`: pictures, drawings and pages in replies
- `public/frame.html`: where pages Claude made run, walled off from the rest
- `public/sample.js`: what you see when `public/index.html` is opened without the server
- `public/vendor/`: KaTeX 0.16.11, marked 15.0.12, DOMPurify 3.5.2, xterm.js 5.5.0, Instrument Sans
- `npm test`: server tests, using stand-ins for Claude, Codex and the keychain
