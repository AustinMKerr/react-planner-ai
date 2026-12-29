"""Builds projects/example-tower.newera over MCP: a sample to copy from, and a smoke test.

    python3 scripts/example_tower.py [storeys]

It talks to New Era through the command in .mcp.json, exactly as Claude does.
Every storey is the same plate (two flats around a core); the top one is furnished.
"""
import json
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
STOREY, SLAB = 300, 12
STEP = STOREY + SLAB
WOOD, TILE, CONCRETE = "wood #a87e56", "tiles #dcd8d0 60x60", "concrete #9a9a94"


class Newera:
    def __init__(self):
        server = json.loads((ROOT / ".mcp.json").read_text())["mcpServers"]["newera"]
        self.proc = subprocess.Popen([server["command"], *server["args"]], cwd=ROOT, text=True,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.id = 0
        self.request("initialize", protocolVersion="2025-06-18", capabilities={},
                     clientInfo={"name": "example-tower", "version": "1"})
        self.send({"method": "notifications/initialized"})

    def send(self, message):
        self.proc.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        self.proc.stdin.flush()

    def request(self, method, **params):
        self.id += 1
        self.send({"id": self.id, "method": method, "params": params})
        for line in self.proc.stdout:
            reply = json.loads(line)
            if reply.get("id") == self.id and "method" not in reply:
                if "error" in reply:
                    sys.exit(f"{method}: {reply['error']}")
                return reply["result"]
        sys.exit("New Era stopped answering")

    def call(self, tool, **arguments):
        result = self.request("tools/call", name=tool, arguments=arguments)
        text = "\n".join(c.get("text", "") for c in result["content"])
        if result.get("isError"):
            sys.exit(f"{tool}: {text}")
        return text

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=10)


def left(x):
    return x


def right(x):
    return 2400 - x


def plate(app, top=False):
    """One storey: walls, rooms, openings, stairs and balconies."""
    outer, inner = {"t": 20, "h": STOREY}, {"t": 12, "h": STOREY}
    walls = [
        {"pts": [[0, 0], [2400, 0], [2400, 1200], [0, 1200]], "closed": True, **outer},
        {"pts": [[1000, 0], [1000, 1200]], "t": 20, "h": STOREY},
        {"pts": [[1400, 0], [1400, 1200]], "t": 20, "h": STOREY},
        {"pts": [[1000, 450], [1400, 450]], "t": 20, "h": STOREY},
        {"pts": [[1000, 940], [1400, 940]], "t": 20, "h": STOREY},
    ]
    rooms = [
        {"name": "Stair", "at": [1200, 200], "floor_mat": CONCRETE},
        {"name": "Lobby", "at": [1200, 700], "floor_mat": TILE},
        {"name": "Elevator", "at": [1200, 1050], "floor_mat": CONCRETE},
    ]
    items = [
        {"cat": "door", "at": [1070, 450], "w": 90, "into": [1070, 600]},
        {"cat": "door-sliding", "at": [1200, 940], "w": 110},
        {"cat": "window-small", "at": [1100, 0], "elev": 150},
    ]
    if not top:
        items.append({"cat": "stairs-u", "at": [1290, 170], "facing": "+y", "w": 180, "d": 300, "h": STEP})
    solids = []
    for flat, m in (("A", left), ("B", right)):
        walls += [{"pts": [[m(0), 450], [m(1000), 450]], **inner},
                  {"pts": [[m(400), 0], [m(400), 450]], **inner},
                  {"pts": [[m(620), 0], [m(620), 450]], **inner}]
        rooms += [{"name": f"{flat} Bedroom 1", "at": [m(200), 200], "floor_mat": WOOD},
                  {"name": f"{flat} Bathroom", "at": [m(510), 200], "floor_mat": TILE},
                  {"name": f"{flat} Bedroom 2", "at": [m(800), 200], "floor_mat": WOOD},
                  {"name": f"{flat} Living Kitchen", "at": [m(500), 800], "floor_mat": WOOD}]
        items += [{"cat": "window", "at": [m(200), 0], "w": 180, "h": 150, "elev": 90},
                  {"cat": "window", "at": [m(800), 0], "w": 180, "h": 150, "elev": 90},
                  {"cat": "window-small", "at": [m(555), 0], "elev": 160},
                  {"cat": "window", "at": [m(0), 800], "w": 180, "h": 150, "elev": 90},
                  {"cat": "door", "at": [m(340), 450], "into": [m(340), 300]},
                  {"cat": "door", "at": [m(510), 450], "w": 80, "into": [m(510), 300]},
                  {"cat": "door", "at": [m(690), 450], "into": [m(690), 300]},
                  {"cat": "door", "at": [m(1000), 560], "w": 90, "into": [m(900), 560]},
                  {"cat": "french-window", "at": [m(300), 1200], "w": 300, "h": 240},
                  {"cat": "french-window", "at": [m(720), 1200], "w": 300, "h": 240},
                  {"cat": "glass-railing", "at": [m(500), 1355], "w": 900},
                  {"cat": "glass-railing", "at": [m(53), 1283], "w": 146, "angle": 90},
                  {"cat": "glass-railing", "at": [m(947), 1283], "w": 146, "angle": 90}]
        solids.append({"name": f"{flat} Balcony", "elev": -SLAB, "h": SLAB, "mat": "concrete #c8c8c2",
                       "pts": [[m(50), 1210], [m(950), 1210], [m(950), 1360], [m(50), 1360]]})
    app.call("create", walls=walls, rooms=rooms, solids=solids)
    app.call("place", items=items)


def furnish(app):
    app.call("place", items=[
        {"cat": "sofa-l", "at": [100, 1010], "facing": "+x"},
        {"cat": "rug", "at": [330, 900], "w": 300, "d": 220},
        {"cat": "coffee-table", "at": [300, 920]},
        {"cat": "armchair", "at": [440, 800], "facing": [200, 950]},
        {"cat": "floor-lamp", "at": [45, 680]},
        {"cat": "plant", "at": [510, 1130]},
        {"cat": "dining-table-6", "at": [700, 830]},
        *({"cat": "chair", "at": [x, y], "facing": f} for x in (645, 755) for y, f in ((758, "+y"), (902, "-y"))),
        {"cat": "pendant", "at": [700, 830], "elev": 160},
        {"cat": "fridge", "at": [954, 1144], "facing": "-x"},
        {"cat": "bed-queen", "at": [120, 225], "facing": "+x"},
        {"cat": "nightstand", "at": [32, 105], "facing": "+x"},
        {"cat": "bed-queen", "at": [800, 118], "facing": "+y"},
        {"cat": "toilet", "at": [441, 250], "facing": "+x"},
        {"cat": "shower", "at": [452, 56]},
        {"cat": "basin-cabinet", "at": [589, 260], "facing": "-x"},
    ])
    walls = json.loads(app.call("home"))["walls"]
    core = next(w for w in walls if w["a"][0] == w["b"][0] == 1000)
    print("kitchen:", app.call("cabinet_run", wall=core["id"], room="A Living Kitchen",
                               **{"from": 700, "to": 1105}, p={"sink": 880, "cooktop": 1000}))


def main():
    storeys = int(sys.argv[1]) if len(sys.argv) > 1 else 10
    app = Newera()
    app.call("file", action="new")
    app.call("edit_home", name="Example tower", country="us", region="fl")
    plate(app, top=storeys == 1)
    for n in range(2, storeys + 1):
        app.call("edit_levels", action="add", name=f"Level {n}", h=STOREY, elev=STEP * (n - 1))
        if n == 2:  # the first storey becomes a level of its own once there are two
            ground = json.loads(app.call("levels"))[0][0]
            app.call("edit_levels", action="update", id=ground, name="Level 1", h=STOREY)
        plate(app, top=n == storeys)
    app.call("create", solids=[{"name": "Roof", "elev": STOREY, "h": SLAB, "mat": "concrete #c8c8c2",
                               "pts": [[-10, -10], [2410, -10], [2410, 1210], [-10, 1210]]}])
    furnish(app)
    print("levels:", app.call("levels"))
    problems = json.loads(app.call("layout", level="all"))
    problems.pop("outside_rooms", None)  # balconies and their railings stand outside on purpose
    print("layout problems:", json.dumps(problems) if problems else "none")
    (ROOT / "out").mkdir(exist_ok=True)
    print(app.call("file", action="save", path=str(ROOT / "projects/example-tower.newera")))
    print(app.call("export", path=str(ROOT / "out/example-tower.glb")))
    print(app.call("export", path=str(ROOT / "out/example-tower.pdf")))
    print(app.call("export", path=str(ROOT / "docs/plan.png"), w=1600, h=1000))
    app.close()


if __name__ == "__main__":
    main()
