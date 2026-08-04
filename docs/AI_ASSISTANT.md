# AI assistant

Natural-language editing of a floorplan: *"move this bedroom to the other corner"*,
*"add a desk against the north wall"*, *"put a window in the north wall"*.

## The core guarantee: the model never regenerates the plan

The model is **never** trusted to produce a scene, a layer, or a list of vertices. It
produces a short list of *edit operations*; code validates them and merges them into the
plan you already have. This is enforced in three independent places, each covered by a test
in `scripts/ai-op-tests.js`:

1. **The output format cannot express a plan.** The structured-output schema
   (`shared/ops-schema.js`) has exactly two fields — `message` and `ops`. There is no
   `scene`, `layers`, `vertices` or `state` key, and the model is schema-constrained, so it
   cannot add one.
2. **No operation can carry a vertex list.** The only array on an operation is `targets`, a
   list of ids that must already exist. Even `create_room` takes a four-number `rect`,
   deliberately not a polygon. A batch is capped at 25 operations.
3. **The apply path never replaces state.** `src/ai/apply-ops.js` mutates the live Immutable
   state through the planner's own class-layer statics; it never touches
   `Project.loadProject`. A test asserts that untouched elements remain *reference-identical*
   after an edit, which is proof nothing was rebuilt.

Anything the model emits that fails validation is rejected before it can reach the plan, and
`Catalog.factoryElement` — which throws on unknown types — is never reached with one.

## How a request flows

```
scene ─► digest.js ─► POST /api/ai/edit ─► Gemini (responseSchema) ─► ops[]
      ─► validate ─► resolve anchors ─► apply-ops.js ─► one history push ─► new scene
```

- **`src/ai/digest.js`** builds a compact summary of the plan (~4 KB, versus ~150 KB for the
  raw scene): rooms with polygons and names, walls with endpoints and thickness, openings,
  furniture with sizes, the current selection, the visible viewport, and the catalog
  vocabulary. Everything is derived, so it can never go stale.
- **`server/gemini.js`** sends it with a system instruction and the response schema.
- **`src/ai/apply-ops.js`** validates each operation against the digest *as it stands when
  that operation runs* — so a batch can compose, e.g. create a room and then furnish it by
  name — and applies it via `Line`, `Item`, `Hole`, `Area`, `Vertex` and `Layer`.

## The model decides intent; code decides geometry

Language models are good at "which of these nine named places did the user mean" and bad at
`400 − 180/2 − 20/2`. So *"the other corner"* becomes
`anchor: {ref: "scene", place: "se"}`, and `src/ai/resolve.js` turns that into an exact
delta using the real room and item dimensions. The model can still emit absolute `at` or a
relative `by` when the user gives explicit numbers.

## Coordinates

`+x` is east. **`+y` is north** — the 2D viewer wraps the drawing in
`translate(0, scene.height) scale(1,-1)`, so a room's north wall is the one with the largest
y. `rotation` is degrees, positive counter-clockwise, `0` being an element's as-drawn
orientation, which by convention faces north (`+y`).

## Room identity

`Layer.detectAndUpdateAreas` matches areas by comparing their vertex-ID *set*. Moving a room
by mutating its existing vertices' coordinates therefore preserves the area's id, name and
properties for free — which is why `src/ai/room-ops.js` translates vertices directly rather
than using `Vertex.endDraggingVertex` or `Group.translate`, both of which delete and recreate
lines and would mint new ids.

When topology genuinely changes (a wall added or removed), areas *are* regenerated. Names are
then carried onto the replacements by centroid containment. That match is a heuristic, so
every carry is reported in the chat rather than applied silently.

Moving a room that shares walls with its neighbours would deform them, so by default only its
furniture moves and the chat says why. Ask again with `mode: "walls"` to override.

## Undo

One prompt is one undo step, however many operations it contained: the reducer
(`src/reducers/ai-reducer.js`) pushes history exactly once. A batch that is rejected leaves
no history entry at all, so the first Ctrl+Z after a failure does something useful.

## Tracing a floorplan image

**Trace a floorplan image…** in the chat panel takes a PNG/JPEG/WEBP/GIF of a floorplan and
rebuilds it as real walls, rooms, doors and furniture.

It runs in two phases, for the same reason the chat does:

1. **The model describes structure** (`shared/trace-schema.js`) — rooms as rectangles in the
   image's own pixel space, which doors sit on which wall, what furniture is where. It does
   not emit walls, coordinates in centimetres, or operations.
2. **Code does the geometry** (`src/ai/trace.js`) — converts pixels to centimetres, flips the
   y axis, and *clusters near-identical edge coordinates* so adjoining rooms genuinely share
   a wall line before snapping everything to a grid.

That clustering step is the whole ballgame. A vision model reading two rooms side by side
reports one edge at 400px and its neighbour starting at 396px. Left alone that is two walls
4px apart, and since react-planner finds rooms by graph cycles over *shared* vertices,
neither room closes — you get lines and no floors. Collapsing them onto one line is what
makes a trace produce actual rooms.

### Scale

Getting scale wrong yields a plan that is proportionally perfect and completely the wrong
size, so the model is told to read it off the drawing — a dimension string or a scale bar —
and to report `source: "none"` rather than guess. When it can't tell, the panel asks you how
wide the plan is and rescales **locally**, with no second vision call.

### What to expect

A clean top-down architectural drawing traces well. A hand sketch is workable. A 3D
perspective rendering is a much weaker case — recovering plan geometry from perspective is
unreliable, and the model is told to report low confidence and say so.

Treat the result as a **draft you clean up**, not a CAD conversion. A trace always asks
before applying, and the whole thing is one undo step.

### The op cap

Chat batches stay capped at 25 operations — that cap is part of what stops the model emitting
a plan through conversation. A real floorplan legitimately needs far more, so the trace path
passes its own ceiling (`TRACE_MAX_OPS`). Everything else is unchanged: each operation is
still validated individually and still applied through the class layer.

## Adding furniture types

The model may only use types present in the catalog, so the way to teach it new furniture is
to add a catalog element. `demo/src/catalog/utils/furniture-factory.jsx` builds simple ones
from a spec — see `demo/src/catalog/items/bed/` for an example. Declare `width`/`depth`/
`height` in `properties` and the digest reads the real size straight from the catalog.

Mind the orientation convention documented in that factory: at rotation 0 an element's front
faces `+y`, so a bed's headboard goes at `-y` and a dresser's drawers at `+y`.

## Testing

```
npm run test-ai      # 36 headless tests: digest, validation, ops, undo semantics
```

No API key, browser or network needed — fixtures build real plans through the same class
statics the UI uses, against a stub catalog (the demo catalog can't load in Node because its
elements `require` images through webpack loaders).

## Generating a floorplan

The drawer has two panes, because these are two jobs.

**Chat** changes the plan that is already drawn. The plan is the source of truth and a
sentence is a change to it.

**New plan** starts one that does not exist yet. That is the opposite problem: there is
nothing to point at, and the decisions — how many units, how big, how many bathrooms, how
thick the walls — are a dozen values that want to be seen together and adjusted one at a
time. A chat transcript is a bad way to hold twelve numbers, so the builder holds them as
fields with real values in them, filled from a brief if you have one and from sensible
defaults if you do not.

Three ways to change anything, in increasing cost:

1. **Edit the field.** Free and instant. The layout is pure arithmetic, so the preview —
   unit count, room count, footprint, and any warnings — updates on the keystroke with no
   model call at all.
2. **Ask in a sentence.** One model call, and it returns only the fields it changes, so
   nothing you set by hand is reset behind you. See *Refinements are patches* below.
3. **Re-read the brief.** Starts the fields over.

Nothing reaches the plan until **Draw it**, and that lands as a single undo step.

Same split as everything else, and for the same reason. The model returns a **program**
(`shared/program-schema.js`): how many units, how many bedrooms and bathrooms, roughly how
big, how they are arranged, plus style handles like wall thickness and corridor width. It
returns no coordinates at all. `src/ai/generate.js` then does the geometry.

A model asked directly for ~110 room rectangles drifts — rooms overlap by a few
centimetres, corridors pinch to nothing, bedrooms come out 1.4 m wide. Those are precisely
the failures that make a plan useless, and precisely what a few dozen lines of arithmetic
prevent.

### Refinements are patches

`shared/program-schema.js` carries two shapes: the full program, and a **patch** with
nothing required but `message`. A refinement returns the patch, and `mergeProgramPatch` in
`src/ai/program.js` applies it field by field.

The reason is the same one behind edit operations against a plan. The form on screen holds
decisions the user made by hand, and "make the walls thicker" has no business resetting the
bathroom count they just corrected. A full re-read would be the easy implementation and the
wrong one.

`units` is the exception — it is replaced whole when the patch carries it, because there is
no way to address one unit on its own without element identity, and a unit is four numbers.
Each unit still keeps the fields the patch did not mention, so "give it another bathroom"
does not blank its name.

### Additional rooms

Every unit gets its bedrooms and bathrooms plus a kitchen and a living space. Anything else
— *Office*, *Dining*, *Laundry*, *Walk-in closet* — is a free-text list on the unit, chips
in the form and `extraRooms` in the schema.

They are classified by keyword rather than by an enum (`roomKind` in `generate.js`), so an
unrecognised name still gets a room; it just gets the default minimum size and no furniture.
That is the right failure — a *Wine cellar* nobody anticipated is better drawn than dropped.
The minimums are per kind, and deliberately small for the rooms that really are small: a
walk-in closet is legitimately a metre wide.

### Routing: chat hands a brief over

Nobody looks for a tab when there is a text box right there, so a build request typed into
the chat box is not answered there and not refused either — `src/ai/intent.js` recognises it
and `openBuilder` moves it to the New plan pane with the brief already read into the fields.

This was a real failure, not a hypothetical one. *"3 BED 2 BATH. DO 2000 SQFT"* went to the
edit path, which has no operation that lays out a dwelling, and came back as *"I can't
generate a full 3-bedroom, 2-bathroom floorplan layout automatically."* That was true of
that path and false of the application.

The rules are small and deliberate. Any verb that only makes sense against something already
drawn — *move*, *resize*, *delete*, *rename* — settles it as an edit immediately, as does
having something selected. Otherwise bedroom counts, bathroom counts, unit counts and floor
areas each score a point, naming a whole dwelling to create scores two, and two points
routes to the builder. *add* and *put* are pointedly **not** edit verbs: *"add a 2 bed unit"*
is a build request, and *"add a sofa"* scores nothing else so it routes to edits anyway.

A rule set will get it wrong sometimes, so being wrong is made cheap. Handing over draws
nothing — it fills in a form and waits — so a false positive costs a glance at the wrong
pane and a click back, and a false negative meets an edit path that now assumes defaults
instead of asking. Every prompt above is a test in `scripts/ai-generate-tests.js`.

### Under-specified is not ambiguous

The other half of that failure was the system instruction, which told the model to ask a
clarifying question whenever a request was ambiguous. It read *under-specified* as
*ambiguous* and asked instead of acting.

It now assumes conventional values, does the work, and states the assumption in one sentence.
The arithmetic favours it: correcting a wrong assumption costs the user one sentence, and
every reply is a single undo, whereas a question costs a whole turn before anything exists to
react to. Questions are reserved for requests naming something not in the digest, or two
readings that would both change the plan substantially.

### Hard parameters

`LIMITS` in `generate.js` is the coherence guarantee. Everything the model asks for is
clamped into it, so a bad brief yields a smaller or plainer building rather than an
unbuildable one: wall thickness 10–40 cm, corridors 110–300 cm, units 25–400 m², and a
minimum size per room type below which a room is dropped with an explanation rather than
drawn as a sliver.

### Walls once, then names

Rooms are not drawn one at a time. Four walls per room across 29 rooms is ~116 segments,
most overlapping a neighbour's, and pushing that many colinear lines through
`createAvoidingIntersections` makes the area detection intermittently lose a room. Instead
every distinct wall is emitted **once**, merged into maximal runs (~36 segments), and the
regions they enclose are labelled afterwards with `name_room`.

### A known rough edge

react-planner finds rooms by locating graph cycles over shared vertices. On a grid this
dense that search occasionally misses one, so a door or window can find no room to attach
to. It varies between runs and fixing it properly means replacing the cycle detection.

It degrades honestly rather than silently: the batch runs best-effort, every miss is
reported in the chat, the rooms themselves are unaffected, and the whole floor is still one
undo step. The tests assert the rooms exactly and allow a couple of openings to miss, with
that reasoning recorded in `scripts/ai-generate-tests.js`.
