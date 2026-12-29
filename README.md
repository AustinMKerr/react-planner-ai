# Floor plans and renders

Describe a building to Claude in any chat; get dimensioned floor plans, a 3D model and photos.
Plans are kept in cloud storage, so one chat can pick up where another stopped. Runs on free plans
of Render and Cloudflare.

| | |
|---|---|
| ![Tower exterior](docs/exterior.png) | ![Living room](docs/living.png) |

![Floor plan](docs/plan.png)

The example above is built by `python3 scripts/example_tower.py`.

## Use it

Add the connector once, in Claude under Settings > Connectors > Add custom connector. The address is
`https://<service>.onrender.com/mcp?key=<MCP_KEY>`. Treat it like a password: whoever has it can
change the plans. Then ask in any chat:

> Start a project called bay-tower: 12 storeys, 80 x 40 ft plate, two 2-bed units per floor around a
> stair and elevator core. Show me the plan.

> Open bay-tower and make the living rooms bigger. Keep the current one as bay-tower-a.

Plans show each room's and unit's square feet and dimensions. Name rooms after their unit (`2A Bath`),
or tell Claude which rooms make up a unit, to get the unit's total.

> Make a page of bay-tower I can send around, with bay-tower-a to compare.

That gives a link that works on a phone: spin the building in 3D, step through the floors, tap a home
for its rooms and sizes, switch between versions. Anyone with the link can open it, for 90 days.

For realistic photos, open a Claude Code session on this repo and ask for them by project name.

The free server sleeps after 15 minutes without use. The first request then takes about a minute.

## What is inside

- `server/` is the connector: one New Era process per open project, saved after every edit.
- `storage/` is the Cloudflare Worker in front of the private bucket.
- `scripts/newera.sh` runs [3D New Era AI](https://github.com/3dneweraai/3d-new-era-ai) (MIT or
  Apache-2.0): pinned version, checksum verified, telemetry off. Linux x64.
- `scripts/photo.sh` renders photos with [Blender](https://www.blender.org) Cycles. About 1 GB on
  first use.
- `CLAUDE.md` tells Claude how to work here.

Concept drawings only, not for permit or construction.

The previous app (a react-planner fork) is in the git history before this change.
