---
name: Idea flow
colors:
  canvas: "#1d2426"
  card: "#223134"
  well: "#181f21"
  button: "#27363a"
  line: "#94acae"
  edge: "#718d8f"
  rule: "#405255"
  path: "#4eb9e4"
  path-dim: "#429cc2"
  text: "#e6eeed"
  quiet: "#adbebf"
  selected: "#ffc861"
  link: "#83d9e0"
  good: "#86d9a3"
  bad: "#ff9f93"
  worktree: "#b9adea"
typography:
  reading: Instrument Sans
  labels: ui-monospace
rounded: 2px
---

# Idea flow design

The map is a technical drawing and each chat is a sheet on it. Dark only.

- **Title block.** The cell in a card's bottom right corner opens the chat and holds its turn count. The prompt box on the full page uses the same cell for Map.
- **Grid.** 24px cells with a stronger line every fifth. It is drawn on `#stage` and follows the camera, see `draw()` in `public/app.js`. The full page has no grid, so replies stay easy to read.
- **Amber** (`--lit`) marks what is selected, focused or waiting for the person. Links, quotes and running work use cyan (`--link`). The main button in a group is filled with the text color.
- **Who is talking.** What the person wrote is a filled block on the right, labelled You. Replies are plain text across the full width, labelled Claude or with the name of the GPT model. Instructions Claude wrote for an agent get a dashed outline and no fill, since the person did not write them.
- **Names** of prompts are heavier text without the `>` that stands in front of prompts. In a chat the name is above the prompt. A prompt without one shows a quiet "Name" beside "You" while it is pointed at.
- **Activity** uses the four-branch desktop tree drawn in sixteen frames. The tree and text share a cyan-to-white shimmer. Its branches grow from the stem and fade from top to bottom beside the status text while a chat or agent works. With reduced motion the icon and text stay still.
- **Surfaces** are gray with a trace of blue-green. Color belongs to lines, links and states.
- **Paths**, the lines from a chat to its branches, are blue (`--path`) and 2px. While something is selected, its own path is amber and 3px, and the others turn a deeper blue (`--path-dim`) that still reads against the grid. They keep their width on screen when zoomed out.
- **Other lines** are 1px. The selected card is 2.5px. Dashed means an agent or an archived card. Dash-dot means a worktree area.
- **Worktree areas** are the ground under cards, and boxes are frames people draw. So areas are the only thing on the map with round corners and hatching, use lavender (`--tree`), follow the cards and the lines between them, and have no buttons or handles. The git branch is written on the outline, top left. Lavender is also used where a prompt names a worktree or shows a move.
- **Post-its** are the only paper on the map: light, with dark words, so they never look like a chat. The two kinds differ in color and shape. A note is a coral sheet with a thin band along the top and a folded corner. A to-do list is a form: pale blue, with a dark header, ruled lines between items and a square corner with a resize mark. The words grow with the paper. Colors people choose become pale paper, and on a list also a dark shade for the header. The header holds the name and the count, and the line under it fills up as items get done. Color and delete appear at the top right. Finished items recede, with a check mark and a line through them. The amber outline follows the shape. What keeps its size when zoomed out (buttons, corner, outline) takes no room from the words.
- **Top bar tools** are icons in 44px squares, drawn in 1.5px lines. The bar for selected cards stands in the middle of the right side, also in low panes, where its buttons get lower (40px down to 22px), the usage card moves beside it, and only then it gets a second column. It uses the same icons without the squares around them, with the names to their left. What it has to say about the selection is above the usage card in the bottom right corner. Its Color button is a dot in the color of the cards: a ring when they have none, a color wheel when they differ. Pointing at one, or reaching it with Tab, shows its name below, with its shortcut if it has one. A green dot on the book means there is shared context.
- **Hiding buttons** leaves what tells the person where they are or what waits for them, and the way between map and chat. The title bars of panes go too, and the amber border still shows which pane has the keyboard. The button for it is beside the map's name, and its arrows point where the buttons go.
- **Panes** have 1px borders with a 6px gap between them, which is the divider. The pane with the keyboard has an amber border and an amber number. Each title bar is 28px with 16px icons. While a pane is dragged, a dashed amber area shows where it will go. With one pane there is no title bar and no border, unless that pane is a terminal.
- **The list of maps** is a 272px panel down the left side, on the surface of cards, with one line to its right. Rows are 34px with text only, so names have the room. Star and menu appear on the row that is pointed at or has the keyboard. The open map has heavier text and a 2px amber line at its left. A thin line runs down beside the maps of an open folder. While a map is dragged, a dashed amber outline shows where it goes, as with panes.
- **Sessions** are listed in a dialog in the middle of the window. Each has a small drawing of its panes, in the lines of the icons, with a mark for map, terminal or website. The drawing of the current session is amber. A blank pane has no heading, only the four things it can become, with their keys.
- **Websites** have a 44px bar with 18px icons and the address in monospace. With two tabs or more, a 34px strip lies above it: the tab in use has the color of the bar and heavier text, and long titles are cut off. The site covers the rest of the pane, on top of the page, so hints and notices of that pane take the place of the bar, and the site is hidden while a pane is dragged, a dialog is open or the import from Chrome is shown. Bookmarks and extensions open in menus of the Mac, since the page cannot draw over a site.
- **Terminals** lie on the recessed surface (`--well`), without a frame of their own. Their colors for text come from the palette, except yellow, since amber is only for what is selected. The cursor is amber, and an outline while another pane has the keyboard.
- **Monospace** is for readouts: counts, status, model, folder and git branch. Prompts, replies and buttons use Instrument Sans.
- **No shadows or glows** on cards. Menus that float over content have one.
- Colors people give to cards are turned into readable tints by the `--rim`, `--tint` and `--ink` rules in `public/styles.css`.
