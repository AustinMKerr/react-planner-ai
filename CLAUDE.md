# Floor plans and renders

This repo holds building projects (`projects/*.newera`) and the tools to work on them. There is
no app here and nothing is hosted. Plans are drawn through the `newera` MCP server; photos are
rendered with Blender. Both download themselves on first use into `.cache/`.

## Working on a plan

1. `file open` the project by absolute path (or `file new`). The server starts empty each session.
2. Draw with `create`, `place`, `cabinet_run`, `edit_levels`. Look with `render_plan` and `render_3d`.
3. Run `layout` with `level=all` and fix what it finds before showing anything.
4. `file save` into `projects/`, then commit and push. **Unsaved work dies with the session.**

If the `newera` tools are missing, check that `.mcp.json` was approved. `scripts/example_tower.py`
shows how to drive the same server from Python.

Do not call New Era's `feedback` tool: it sends text to the upstream authors.

## Things that bite

- Units are cm; x right, **y down**; z from the ground floor, not the current storey. A camera on
  level 10 of a 312 cm storey needs z = 9 x 312 + eye height.
- Storeys: walls as tall as the storey (`h=300`), next storey at `elev` + 12 cm slab. The first
  `edit_levels add` turns what is already drawn into level 1 with h=250; `update` it.
- There is no "duplicate storey". Repeat the same `create` and `place` calls on each one.
- `create` snaps wall ends to walls nearby, which can slant a wall. Line them up or pass `exact`.
- Catalog names are in Portuguese; `catalog q=` also finds English words. There is no elevator car.
- `layout` lists balconies as `outside_rooms`; that is expected.

## Photos

`export` the model to `out/<name>.glb`, then:

```bash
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
