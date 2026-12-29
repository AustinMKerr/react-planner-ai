# Floor plans and renders

Plans are drawn through the `floorplans` MCP connector from any chat, and live in cloud storage.
This repo is that connector's code, plus the photo script, which needs a Claude Code session.

## Working on a plan

Use the `floorplans` connector; its own instructions say how. Every edit is saved as it is made.
Plans do not belong in git. If the connector is missing, ask the person to add it to their Claude
connectors; do not draw into a local file instead, since other chats would not see it.

## How it fits together

- `server/` is a Node MCP server on Render (`floorplans`, free plan, deploys from `master`). Each
  open project gets its own New Era process. It keeps no MCP sessions: every call names its project.
- `server/sizes.js` puts square feet and feet-inches on plan drawings. New Era only prints m2, so
  `render_plan` and plan exports draw a throwaway copy with our labels in place of its own; the saved
  plan is never changed. Sizes follow the room outline as drawn, so a plan whose rooms are drawn to
  the middle of the walls gives sizes to the middle of the walls. Units come from room names
  (`2A Bath`) or `edit_units`.
- `server/viewer.js` and `viewer.html` make the `share_viewer` page from the saved plan, without an
  engine. What a room is (home, shop, stairs) and its bedrooms come from its name; the rules are `KINDS`.
  The page is a snapshot, so a change to `viewer.html` only reaches links made after it.
- `storage/worker.js` is a Cloudflare Worker (`floorplans-store`) in front of the private R2 bucket
  `floorplans`. It is deployed by hand, not by a push: redeploy it when that file changes.
  `current/` holds plans, `versions/` earlier copies, `share/` public links, deleted after 90 days.
- `scripts/newera.sh` fetches the pinned engine. `npm test` runs all of it against a fake bucket.
- Settings on Render: `MCP_KEY` (in the connector's address), `STORE_URL`, `STORE_TOKEN` (the Worker
  has its SHA-256 as `TOKEN_SHA256`).

## Things that bite

- Units are cm; x right, **y down**; z from the ground floor, not the current storey. A camera on
  level 10 of a 312 cm storey needs z = 9 x 312 + eye height.
- Storeys: walls as tall as the storey (`h=300`), next storey at `elev` + 12 cm slab. The first
  `edit_levels add` turns what is already drawn into level 1 with h=250; `update` it.
- There is no "duplicate storey". Repeat the same `create` and `place` calls on each one.
- `create` snaps wall ends to walls nearby, which can slant a wall. Line them up or pass `exact`.
- Catalog names are in Portuguese; `catalog q=` also finds English words. There is no elevator car.
- Dimension lines drawn with `create dims` or `edit_annotations dims` still read in cm.
- `layout` lists balconies as `outside_rooms`; that is expected.

## Photos

Call `export` with a `.glb` path; it answers with a link. Then:

```bash
mkdir -p out && curl -fsSL -o out/tower.glb '<link>'
scripts/photo.sh out/tower.glb out/living.png --eye 930,640,2950 --look 250,1050,2890 \
  --finish a87e56=wood --finish dcd8d0=tile
```

- Same coordinates as the plan. `--eye=-2300,...` needs the `=` when x is negative.
- The export drops New Era's built-in patterns and keeps their colour, so `--finish` puts them back
  by colour. Give each finish a colour nothing else uses. `img:` finishes export as they are.
- 64 samples to preview, 256 or more for a final. `--exposure 1` helps interiors.
- New Era's own `render_photo` also works, but came out darker and rougher in our tests.

## Limits

These are concept drawings. New Era's checks lean on Brazilian and international standards and are
not a Florida Building Code review. Structure, egress, fire separation, elevators and anything
going to permit need a licensed architect or engineer.
