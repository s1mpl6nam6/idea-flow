---
name: Idea flow
colors:
  canvas: "#0b2429"
  card: "#0f3037"
  well: "#0a2025"
  button: "#12363d"
  line: "#86b0b2"
  edge: "#5f8f93"
  rule: "#2b5359"
  text: "#e4efed"
  quiet: "#a3bfc0"
  selected: "#ffc861"
  link: "#83d9e0"
  good: "#86d9a3"
  bad: "#ff9f93"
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
- **Lines** are 1px. The selected card is 2.5px. Dashed means an agent or an archived card.
- **Monospace** is for readouts: counts, status, model and folder. Prompts, replies and buttons use Instrument Sans.
- **No shadows or glows** on cards. Menus that float over content have one.
- Colors people give to cards are turned into readable tints by the `--rim`, `--tint` and `--ink` rules in `public/styles.css`.
