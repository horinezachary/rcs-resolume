# Resolume Arena module

A Rack Control Surface module; see README.md. Built like the other module repos (rcs-PixelHue, rcs-Pixera): SDK
linked from a rack-control-surface checkout, signed releases on every merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real Resolume

A Resolume computer on a show is live equipment: what it plays is on the LED walls. Reading from it is fine
(GET, and WebSocket subscribe/unsubscribe/get). **Ask Zac before sending any command to a real Resolume** (any
POST such as a column or clip connect or a layer clear, and any WebSocket `trigger` or `set`). Develop against the
simulator (`src/sim`, `npm run sim`); `scripts/read-check.ts` is the read-only check for a real one.

Resolume is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on. Column triggers, PREV,
NEXT and the deck act on one press (Zac's decision); clips, Clear, Bypass, Solo and CLEAR ALL ask first.
