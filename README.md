# Floor plans and renders

Describe a building to Claude; get dimensioned floor plans, a 3D model and realistic photos.
No hosting and no subscription beyond Claude: everything runs inside the Claude Code session.

| | |
|---|---|
| ![Tower exterior](docs/exterior.png) | ![Living room](docs/living.png) |

![Floor plan](docs/plan.png)

The example above is `projects/example-tower.newera`, built by `python3 scripts/example_tower.py`.

## Use it

Open a Claude Code session on this repo and ask, for example:

> Start a 12-storey tower, 80 x 40 ft plate, two 2-bed units per floor around a stair and elevator
> core. Show me the plan, then a photo from the street.

Claude saves projects in `projects/`. To edit one by hand, open it in the free
[desktop app](https://github.com/3dneweraai/3d-new-era-ai/releases/latest) or
[browser editor](https://3dneweraai.com/app/).

## What is inside

- `scripts/newera.sh` runs [3D New Era AI](https://github.com/3dneweraai/3d-new-era-ai) (MIT or
  Apache-2.0) as an MCP server: pinned version, checksum verified, telemetry off. Linux x64.
- `scripts/photo.sh` renders photos with [Blender](https://www.blender.org) Cycles. About 1 GB on
  first use.
- `CLAUDE.md` tells Claude how to work here.

Concept drawings only, not for permit or construction.

The previous app (a react-planner fork) is in the git history before this change.
