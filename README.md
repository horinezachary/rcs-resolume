# Resolume Arena

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Resolume Arena and Avenue 7:
trigger the columns of a composition from the Stream Deck, and see every clip with its thumbnail, what is playing
on each layer and how long it has left. It talks to Resolume's own web server, so it needs nothing installed on
the Resolume computer. It has only been tried against the simulator here.

- **Clips**: the composition as Resolume lays it out, layers as rows (top layer first) and columns across, each
  clip with its thumbnail. A playing clip has a red frame, a progress bar and its time left; a connected column
  is red. Tap a column name to trigger it, tap a clip twice to trigger that clip. The decks are tabs.
- **Now playing**: a card per layer that plays, with the clip's picture and a large time-left count that turns
  amber in the last seconds (10 by default, set in Setup).
- **Layers**: opacity and master per layer, the composition master and tempo, and Bypass, Solo and Clear per
  layer (each asks for a second tap).
- **Setup**: Resolume computers by address (up to 2), Allow controls and when time left turns amber.

On a 16:9 touchscreen (1920×1080) Clips shows larger thumbnails and Now playing shows up to six cards with larger
pictures. The web view has the same pages; there the whole grid scrolls sideways inside its card, a clip opens its
detail (length, time left) and asks before it triggers, and Clear, Bypass and Solo ask with a dialog.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-10 | Columns of the selected deck. Red: connected; dark red: some layers play from it. Key 10 pages when there are more than 10 |
| 11 | The deck: press to select Resolume's next deck |
| 12 | PREV: trigger the column before the one playing |
| 13 | NEXT: trigger the column after the one playing (the first one when nothing plays) |
| 14 | CLEAR ALL: press twice within 3 seconds to clear every layer |
| 15 | Time left on the longest playing clip, amber near the end; press for Now playing |

Column keys, PREV, NEXT and the deck act on one press. PREV and NEXT skip columns with no clips and don't wrap
around. On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) columns fill every row but the bottom one and
the middle of the bottom row; the bottom row starts with the deck, PREV and NEXT and ends with CLEAR ALL and the
time. This needs controller 0.21.0 or later; older controllers show the 15-key layout.

Without Allow controls the keys show what is playing and send nothing (key 14 says VIEW ONLY).

## Resolume is the source of truth

Everything shown is read from Resolume and kept only in memory. State holds which computer the panel shows and
the column page on the keys; config holds the computer list, Allow controls (off by default) and the amber time,
so named saves carry exactly those. Starting, restoring a save, resuming after a power cut and reconnecting only
read. A command goes out only on an operator's action with Allow controls on, and what it changed shows once
Resolume reports it, not from what was asked.

Resolume's web server has no login, so the module keeps no secrets.

## What it reads and writes

Turn on the web server in Resolume: Preferences › Webserver (port 8080 by default). From Resolume's REST API and
[bitfocus/companion-module-resolume-arena](https://github.com/bitfocus/companion-module-resolume-arena).

| | |
| --- | --- |
| Reads | `GET /api/v1/product`, `GET /api/v1/composition` on connect; the WebSocket at `/api/v1`, which sends the composition again when its structure changes, with `subscribe` by parameter id for each clip's and column's connected state and name, layer bypass, solo, opacity and master, the decks, master and tempo, and the position of each playing clip; `GET .../layers/L/clips/C/thumbnail` for clips on screen; `GET /api/v1/product` every 5 s to notice a lost connection |
| Commands | `POST /api/v1/composition/columns/N/connect`, `POST .../layers/L/clips/C/connect`, `POST .../layers/L/clear` (CLEAR ALL clears each layer); WebSocket `trigger /composition/decks/N/select`, `set /composition/layers/L/bypassed` and `/solo` |

Time left is the clip's length minus its position, at normal speed: a clip slowed down or synced to the tempo
takes longer than it says. Clips loop, so time left counts to the loop point.

## Icon and colour

`assets/icon.svg` is a plain glyph (a clip grid with one clip playing), not Resolume's logo. The accent colour is a
cyan picked for this module. Resolume is a trademark of its owner. This module is not made or endorsed by Resolume.

## Development

```sh
npm install                      # links the SDK from ../rack-control-surface (or: npm run link-sdk -- <path>)
npm test
npm run sim                      # a simulated Resolume Arena on 127.0.0.1:8080
npm run dev                      # the panel simulator with this module; add 127.0.0.1 in Setup
```

The simulator (`src/sim/arena.ts`) serves the REST API and WebSocket from one model: 4 layers, deck 1 with 12
columns and deck 2 with 8, generated thumbnails and clips that loop. It acts on the commands above.
`curl 'http://127.0.0.1:8080/sim/trigger?column=2'` triggers a column as if from Resolume itself; `/sim/clip`,
`/sim/clear`, `/sim/deck`, `/sim/add-column?n=N`, `/sim/drop` (closes the WebSocket) and `/sim/down?ms=N` are
there too. `npx -y tsx scripts/read-check.ts <ip> [port]` reads a real Resolume once (GETs and subscriptions only)
and prints what the module would show.

Releases: every merge to master is a signed release (see `.github/workflows/release.yml`). The repo needs the
`RCS_SIGNING_KEY` and `RCS_SOURCE_TOKEN` secrets.
