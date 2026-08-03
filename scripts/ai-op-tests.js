import assert from 'assert';

import { applyOps } from '../src/ai/apply-ops';
import { buildDigest } from '../src/ai/digest';
import { validateOps } from '../shared/validate-ops';
import { RESPONSE_SCHEMA, OP, MAX_OPS, expandOp } from '../shared/ops-schema';
import {
  singleRoom, twoRoomsDetached, twoRoomsDiagonal, twoRoomsShared,
  emptyState, findAreaAt, selectArea, LAYER
} from './fixtures/scenes';

/*
 * Headless tests for the AI edit engine — no Gemini, no browser, no DOM.
 *
 * Run with:  npm run test-ai
 * (BABEL_ENV=commonjs is required because .babelrc only defines presets under
 * env.commonjs / env.es, not at the top level.)
 */

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}`);
    console.log(`       ${e && e.message}`);
    if (process.env.VERBOSE) console.log(e && e.stack);
  }
}

function section(name) {
  console.log(`\n${name}`);
}

const areaOf = (state, id) => state.getIn(['scene', 'layers', LAYER, 'areas', id]);
const itemOf = (state, id) => state.getIn(['scene', 'layers', LAYER, 'items', id]);
const holeOf = (state, id) => state.getIn(['scene', 'layers', LAYER, 'holes', id]);

/* ------------------------------------------------------------------ */
section('digest');

test('summarises a room, its walls, its items and its openings', () => {
  const { state, sofaID } = singleRoom();
  const d = buildDigest(state, { layerID: LAYER });

  assert.strictEqual(d.rooms.length, 1, 'one room');
  assert.strictEqual(d.rooms[0].name, 'Bedroom');
  assert.strictEqual(d.rooms[0].walls.length, 4, 'four walls');
  assert.strictEqual(d.rooms[0].isRect, true);
  assert.strictEqual(d.rooms[0].sharedWalls, false);
  assert.strictEqual(d.rooms[0].areaM2, 12, '400x300cm = 12 m2');
  assert.deepStrictEqual(d.rooms[0].bbox, [0, 0, 400, 300]);
  assert.strictEqual(d.walls.length, 4);
  assert.strictEqual(d.openings.length, 1);
  assert.strictEqual(d.items.length, 1);
  assert.strictEqual(d.items[0].id, sofaID);
  assert.strictEqual(d.items[0].room, d.rooms[0].id, 'sofa is inside the room');
});

test('reads item size from the catalog when declared, from the table otherwise', () => {
  const { state } = singleRoom();
  const d = buildDigest(state, { layerID: LAYER });
  const sofa = d.catalog.items.find(i => i.type === 'sofa');
  const table = d.catalog.items.find(i => i.type === 'table');

  assert.deepStrictEqual(sofa.size, [180, 60], 'sofa size comes from item-sizes.js');
  assert.deepStrictEqual(table.size, [90, 50], 'table size comes from its catalog properties');
});

test('bounds come from real geometry, not the 3000x2000 canvas', () => {
  const { state } = singleRoom();
  const d = buildDigest(state, { layerID: LAYER });
  assert.deepStrictEqual(d.bounds, { minX: 0, minY: 0, maxX: 400, maxY: 300 });
  assert.deepStrictEqual(d.canvas, [3000, 2000]);
});

test('marks rooms that share walls with a neighbour', () => {
  const { state } = twoRoomsShared();
  const d = buildDigest(state, { layerID: LAYER });
  assert.strictEqual(d.rooms.length, 2);
  assert.ok(d.rooms.every(r => r.sharedWalls), 'both rooms are welded to each other');
});

/* ------------------------------------------------------------------ */
section('the model cannot regenerate the plan');

/*
 * These are the load-bearing guarantees. The requirement is not "we ask the
 * model nicely to emit only edits" — it is that emitting a whole plan is not
 * expressible in the output format at all.
 */

test('the response schema has exactly two fields, neither of which is a scene', () => {
  const keys = Object.keys(RESPONSE_SCHEMA.properties).sort();
  assert.deepStrictEqual(keys, ['message', 'ops']);

  const forbidden = ['scene', 'layers', 'layer', 'vertices', 'lines', 'areas', 'holes', 'state', 'plan'];
  forbidden.forEach(k => {
    assert.ok(!(k in RESPONSE_SCHEMA.properties), `top level cannot carry "${k}"`);
    assert.ok(!(k in OP.properties), `an op cannot carry "${k}"`);
  });
});

test('no op field can carry a vertex list — the largest geometry is one rectangle', () => {
  // If any property were an array of points, a determined model could smuggle a
  // whole floorplan through it. The only array in an Op is `targets`, which is
  // a list of ids that must already exist.
  const arrays = Object.keys(OP.properties).filter(k => OP.properties[k].type === 'array');
  assert.deepStrictEqual(arrays, ['targets'], 'targets is the only array field');
  assert.strictEqual(OP.properties.targets.items.type, 'string');

  // Every other field is a scalar, so geometry can only ever arrive a few
  // numbers at a time. create_room takes four of them, deliberately not a
  // polygon.
  const nonScalar = Object.keys(OP.properties)
    .filter(k => k !== 'targets')
    .filter(k => OP.properties[k].type !== 'string' && OP.properties[k].type !== 'number');
  assert.deepStrictEqual(nonScalar, [], `every non-targets field is a scalar (got ${nonScalar})`);

  ['rectX', 'rectY', 'rectW', 'rectH'].forEach(k => {
    assert.strictEqual(OP.properties[k].type, 'number');
  });
});

test('the flat wire format expands to the shape the engine applies', () => {
  // Coordinates are flattened purely to stay inside Gemini's decoder budget;
  // the translation must be exact, or every anchored op silently loses its
  // placement.
  const expanded = expandOp({
    op: 'add_item', elementType: 'sofa',
    anchorRef: 'room:Study', anchorPlace: 'n', anchorMargin: 30, anchorAlign: 'inside'
  });
  assert.deepStrictEqual(expanded.anchor,
    { ref: 'room:Study', place: 'n', margin: 30, align: 'inside' });

  const rect = expandOp({ op: 'create_room', rectX: 1, rectY: 2, rectW: 3, rectH: 4 });
  assert.deepStrictEqual(rect.rect, { x: 1, y: 2, width: 3, height: 4 });

  const wall = expandOp({ op: 'add_wall', ax: 0, ay: 0, bx: 100, by: 0 });
  assert.deepStrictEqual(wall.a, { x: 0, y: 0 });
  assert.deepStrictEqual(wall.b, { x: 100, y: 0 });

  const moved = expandOp({ op: 'move', target: 'i1', dx: -50, dy: 0 });
  assert.deepStrictEqual(moved.by, { dx: -50, dy: 0 });

  // Already-nested input (the tracer, the tests) must pass through untouched.
  const nested = expandOp({ op: 'move_room', target: 'r1', by: { dx: 5, dy: 6 } });
  assert.deepStrictEqual(nested.by, { dx: 5, dy: 6 });
});

test('an expanded op is accepted by the validator end to end', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  // Exactly what the wire format would deliver for "move it south-east".
  const wire = { op: 'move_room', target: roomID, anchorRef: 'scene', anchorPlace: 'se' };
  const r = applyOps(state, [expandOp(wire)]);

  assert.strictEqual(r.ok, true, JSON.stringify(r.results));
});

test('a batch is capped, so no amount of ops adds up to a full plan', () => {
  const { state } = singleRoom();
  const many = new Array(MAX_OPS + 1).fill({ op: 'delete', target: 'whatever' });
  const r = applyOps(state, many);

  assert.strictEqual(r.ok, false);
  assert.ok(/too many operations/.test(r.results[0].message), r.results[0].message);
  assert.strictEqual(r.state, state);
});

test('applying ops never calls loadProject — edits merge into the live state', () => {
  // Project.loadProject is the one function that would replace a scene
  // wholesale. If it is ever reachable from the AI path, this fails loudly.
  const source = require('fs').readFileSync(
    require('path').join(__dirname, '..', 'src', 'ai', 'apply-ops.js'), 'utf8'
  );
  assert.ok(!/loadProject/.test(source), 'apply-ops.js must never reference loadProject');
  assert.ok(!/newProject/.test(source), 'apply-ops.js must never reference newProject');
});

test('an edit leaves untouched elements byte-identical, not rebuilt', () => {
  const { state } = twoRoomsDetached();
  const study = findAreaAt(state, 750, 150);
  const bedroom = findAreaAt(state, 200, 150);

  const studyBefore = areaOf(state, study);
  const studyWallsBefore = studyBefore.vertices.toArray()
    .map(v => state.getIn(['scene', 'layers', LAYER, 'vertices', v]));

  const r = applyOps(state, [{ op: 'move_room', target: bedroom, by: { dx: 0, dy: 400 } }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  // Immutable reference equality: the untouched room is the *same object*, so
  // nothing regenerated it behind our back.
  assert.strictEqual(areaOf(r.state, study), studyBefore, 'the other room was not rebuilt');
  studyWallsBefore.forEach(v => {
    assert.strictEqual(
      r.state.getIn(['scene', 'layers', LAYER, 'vertices', v.id]), v,
      'its vertices are the identical records'
    );
  });
});

/* ------------------------------------------------------------------ */
section('validation');

test('rejects an unknown catalog type before it can reach factoryElement', () => {
  const { state } = singleRoom();
  const d = buildDigest(state, { layerID: LAYER });
  const v = validateOps([{ op: 'add_item', elementType: 'jacuzzi', at: { x: 10, y: 10 } }], d);

  assert.strictEqual(v.ok, false);
  assert.ok(/not a furniture type/.test(v.errors[0].message), v.errors[0].message);
});

test('rejects an invented id', () => {
  const { state } = singleRoom();
  const d = buildDigest(state, { layerID: LAYER });
  const v = validateOps([{ op: 'move_room', target: 'nope', by: { dx: 1, dy: 1 } }], d);
  assert.strictEqual(v.ok, false);
  assert.ok(/unknown id/.test(v.errors[0].message), v.errors[0].message);
});

test('resolves "selected" and rejects it when nothing is selected', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  const bare = buildDigest(state, { layerID: LAYER });
  assert.strictEqual(
    validateOps([{ op: 'move_room', target: 'selected', by: { dx: 1, dy: 1 } }], bare).ok,
    false
  );

  const withSelection = buildDigest(selectArea(state, roomID), { layerID: LAYER });
  assert.strictEqual(
    validateOps([{ op: 'move_room', target: 'selected', by: { dx: 1, dy: 1 } }], withSelection).ok,
    true
  );
});

test('"viewport" is a usable anchor, so an empty plan can be built on', () => {
  // The system instruction tells the model to place new geometry inside the
  // viewport. It has to be able to SAY that — this was rejected in production
  // as an unknown id, which silently threw away every op on an empty plan.
  const state = emptyState();
  const digest = buildDigest(state, { layerID: LAYER });
  digest.viewport = { minX: 0, maxX: 800, minY: 1200, maxY: 2000 };

  const ops = [{
    op: 'create_room',
    rect: { x: 100, y: 1300, width: 400, height: 300 },
    name: 'Studio'
  }, {
    op: 'add_item',
    elementType: 'sofa',
    anchor: { ref: 'viewport', place: 'center' }
  }];

  assert.strictEqual(validateOps(ops, digest).ok, true,
    JSON.stringify(validateOps(ops, digest).errors));

  const r = applyOps(state, ops, { layerID: LAYER, digest });
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  // The sofa must land where the user is looking, not at the canvas origin.
  const after = buildDigest(r.state, { layerID: LAYER });
  const sofa = after.items[0];
  assert.ok(sofa.pos[1] > 1200 && sofa.pos[1] < 2000,
    `sofa placed inside the viewport (y=${sofa.pos[1]})`);
});

test('a whole floor of flats fits inside the op cap', () => {
  // The first thing people ask for is a building, not a nudge. Four units of
  // seven rooms is 28 create_room ops before a single door, which the original
  // cap of 25 silently truncated.
  assert.ok(MAX_OPS >= 80, `cap is ${MAX_OPS}, too small for a multi-unit floor`);

  const state = emptyState();
  const ops = [];
  for (let unit = 0; unit < 4; unit++) {
    const ox = (unit % 2) * 1200;
    const oy = Math.floor(unit / 2) * 1000;
    for (let room = 0; room < 7; room++) {
      ops.push({
        op: 'create_room',
        rect: { x: ox + (room % 4) * 280, y: oy + Math.floor(room / 4) * 400, width: 260, height: 380 },
        name: `Unit ${unit + 1} room ${room + 1}`
      });
    }
  }
  assert.strictEqual(ops.length, 28);

  const r = applyOps(state, ops, { layerID: LAYER });
  assert.strictEqual(r.ok, true, JSON.stringify(r.results.filter(x => x.status !== 'ok')));
  assert.strictEqual(buildDigest(r.state, { layerID: LAYER }).rooms.length, 28);
});

test('resolves a room by name', () => {
  const { state } = singleRoom();
  const d = buildDigest(state, { layerID: LAYER });
  assert.strictEqual(
    validateOps([{ op: 'move_room', target: 'room:Bedroom', by: { dx: 1, dy: 1 } }], d).ok,
    true
  );
});

/* ------------------------------------------------------------------ */
section('move_room — identity preservation');

test('translation keeps the room id, name, vertex ids and hole offset', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);
  const before = areaOf(state, roomID);
  const beforeVertices = before.vertices.toArray();
  const holeID = state.getIn(['scene', 'layers', LAYER, 'holes']).keySeq().first();
  const beforeOffset = holeOf(state, holeID).offset;

  const r = applyOps(state, [{ op: 'move_room', target: roomID, by: { dx: 200, dy: 0 } }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const after = areaOf(r.state, roomID);
  assert.ok(after, 'the area kept its id');
  assert.strictEqual(after.name, 'Bedroom', 'the room kept its name');
  assert.deepStrictEqual(after.vertices.toArray(), beforeVertices, 'vertex ids are unchanged');
  assert.strictEqual(holeOf(r.state, holeID).offset, beforeOffset, 'door did not slide');

  const d = buildDigest(r.state, { layerID: LAYER });
  assert.deepStrictEqual(d.rooms[0].bbox, [200, 0, 600, 300], 'room shifted 200cm east');
});

test('furniture moves with the room', () => {
  const { state, sofaID } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);
  const before = itemOf(state, sofaID);

  const r = applyOps(state, [{ op: 'move_room', target: roomID, by: { dx: 200, dy: -50 } }]);
  const after = itemOf(r.state, sofaID);

  assert.strictEqual(after.x, before.x + 200);
  assert.strictEqual(after.y, before.y - 50);
});

test('the door keeps its absolute position, not just its offset', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);
  const holeID = state.getIn(['scene', 'layers', LAYER, 'holes']).keySeq().first();
  const beforePos = buildDigest(state, { layerID: LAYER }).openings.find(o => o.id === holeID).pos;

  const r = applyOps(state, [{ op: 'move_room', target: roomID, by: { dx: 200, dy: 0 } }]);
  const afterPos = buildDigest(r.state, { layerID: LAYER }).openings.find(o => o.id === holeID).pos;

  assert.strictEqual(afterPos[0], beforePos[0] + 200);
  assert.strictEqual(afterPos[1], beforePos[1]);
});

test('"the other corner" resolves via an anchor without the model doing arithmetic', () => {
  const { state } = twoRoomsDiagonal();
  const bedroom = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'move_room', target: bedroom, anchor: { ref: 'scene', place: 'se', margin: 0 } }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const d = buildDigest(r.state, { layerID: LAYER });
  const moved = d.rooms.find(room => room.id === bedroom);
  // Plan spans x 0..900, y 0..700. A 400x300 room seated south-east sits at
  // x 500..900, y 0..300 — the model supplied no coordinates at all.
  assert.strictEqual(moved.bbox[2], 900, 'east edge is flush with the plan bounds');
  assert.strictEqual(moved.bbox[1], 0, 'south edge is flush with the plan bounds');
  assert.strictEqual(moved.name, 'Bedroom');
});

test('a welded room moves only its furniture in auto mode, and says why', () => {
  const { state } = twoRoomsShared();
  const bedroom = findAreaAt(state, 200, 150);
  const kitchen = findAreaAt(state, 550, 150);
  const kitchenBefore = areaOf(state, kitchen).vertices.toArray()
    .map(v => state.getIn(['scene', 'layers', LAYER, 'vertices', v]))
    .map(v => [v.x, v.y]);

  const r = applyOps(state, [{ op: 'move_room', target: bedroom, by: { dx: 0, dy: 400 } }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));
  assert.ok(/shares walls/.test(r.results[0].message), r.results[0].message);

  const kitchenAfter = areaOf(r.state, kitchen).vertices.toArray()
    .map(v => r.state.getIn(['scene', 'layers', LAYER, 'vertices', v]))
    .map(v => [v.x, v.y]);
  assert.deepStrictEqual(kitchenAfter, kitchenBefore, 'the neighbour was not deformed');
});

test('mode "walls" overrides the shared-wall guard', () => {
  const { state } = twoRoomsShared();
  const bedroom = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'move_room', target: bedroom, by: { dx: 0, dy: 400 }, mode: 'walls' }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));
  assert.ok(!/shares walls/.test(r.results[0].message), 'no warning when explicitly overridden');
});

test('a move that would weld onto existing geometry is refused, state untouched', () => {
  const { state } = twoRoomsDetached();
  const bedroom = findAreaAt(state, 200, 150);

  // 0..400 shifted by 600 lands its east edge exactly on the study's west wall
  // at x = 600, welding the two rooms together.
  const r = applyOps(state, [{ op: 'move_room', target: bedroom, by: { dx: 600, dy: 0 } }]);

  assert.strictEqual(r.ok, false);
  assert.ok(/weld/.test(r.results[0].message), r.results[0].message);
  assert.strictEqual(r.state, state, 'atomic rollback returns the identical state object');
});

/* ------------------------------------------------------------------ */
section('furniture');

test('add_item against the north wall lands inside the room, facing in', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'add_item', elementType: 'sofa', anchor: { ref: roomID, place: 'n', align: 'inside' } }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const d = buildDigest(r.state, { layerID: LAYER });
  const placed = d.items.find(i => i.id === r.results[0].ids[0]);

  assert.strictEqual(placed.room, roomID, 'inside the room');
  assert.strictEqual(placed.rotation, 180, 'facing south, into the room');
  // 300 (north edge) - 10 (half wall) - 30 (half depth) - 20 (margin) = 240
  assert.strictEqual(placed.pos[1], 240, 'tucked against the north wall, not overlapping it');
});

test('add_item uses the catalog-declared size for placement', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'add_item', elementType: 'table', anchor: { ref: roomID, place: 's' } }
  ]);
  const d = buildDigest(r.state, { layerID: LAYER });
  const placed = d.items.find(i => i.id === r.results[0].ids[0]);

  // table depth 50 -> 0 + 10 + 25 + 20 = 55
  assert.strictEqual(placed.pos[1], 55);
  assert.deepStrictEqual(placed.size, [90, 50]);
});

test('rotate is absolute by default and relative on request', () => {
  const { state, sofaID } = singleRoom();

  const abs = applyOps(state, [{ op: 'rotate', target: sofaID, rotation: 90 }]);
  assert.strictEqual(itemOf(abs.state, sofaID).rotation, 90);

  const rel = applyOps(abs.state, [
    { op: 'rotate', target: sofaID, rotation: 45, property: 'relative' }
  ]);
  assert.strictEqual(itemOf(rel.state, sofaID).rotation, 135);
});

test('duplicate copies type, rotation and properties', () => {
  const { state, sofaID } = singleRoom();
  const rotated = applyOps(state, [{ op: 'rotate', target: sofaID, rotation: 90 }]).state;

  const r = applyOps(rotated, [{ op: 'duplicate', target: sofaID, by: { dx: 50, dy: 0 } }]);
  const copy = itemOf(r.state, r.results[0].ids[0]);
  const original = itemOf(rotated, sofaID);

  assert.strictEqual(copy.type, original.type);
  assert.strictEqual(copy.rotation, 90);
  assert.strictEqual(copy.x, original.x + 50);
});

/* ------------------------------------------------------------------ */
section('openings');

test('add_opening picks the correct wall by compass side', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'add_opening', elementType: 'window', target: roomID, side: 'north' }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const d = buildDigest(r.state, { layerID: LAYER });
  const win = d.openings.find(o => o.type === 'window');
  assert.strictEqual(win.pos[1], 300, 'placed on the wall with the largest y');
});

test('an offset that would hang the opening off the end is clamped', () => {
  const { state } = singleRoom();
  const layer = state.getIn(['scene', 'layers', LAYER]);
  let shortWall = null;
  layer.lines.forEach(line => {
    const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
    if (Math.abs(a.x - b.x) < 1) shortWall = line.id; // the 300cm vertical wall
  });

  const r = applyOps(state, [
    { op: 'add_opening', elementType: 'door', target: shortWall, offset: 0.99 }
  ]);
  const hole = holeOf(r.state, r.state.getIn(['scene', 'layers', LAYER, 'lines', shortWall, 'holes']).last());

  // door is 80cm on a 300cm wall -> max offset is 1 - 40/300
  assert.ok(hole.offset <= 1 - 80 / 2 / 300 + 1e-9, `offset ${hole.offset} was clamped`);
  assert.ok(hole.offset < 0.99);
});

test('an opening wider than its wall is refused with a specific reason', () => {
  let { state } = singleRoom();
  state = applyOps(state, [
    { op: 'add_wall', a: { x: 1000, y: 0 }, b: { x: 1050, y: 0 } }
  ]).state;

  const d = buildDigest(state, { layerID: LAYER });
  const tiny = d.walls.find(w => w.length === 50);

  const r = applyOps(state, [
    { op: 'add_opening', elementType: 'door', target: tiny.id }
  ]);
  assert.strictEqual(r.ok, false);
  assert.ok(/only 50cm long/.test(r.results[0].message), r.results[0].message);
});

/* ------------------------------------------------------------------ */
section('topology changes');

test('create_room detects exactly one new room and names it', () => {
  const state = twoRoomsDetached().state;
  const before = state.getIn(['scene', 'layers', LAYER, 'areas']).size;

  const r = applyOps(state, [
    { op: 'create_room', rect: { x: 0, y: 500, width: 300, height: 200 }, name: 'Study' }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const after = r.state.getIn(['scene', 'layers', LAYER, 'areas']);
  assert.strictEqual(after.size, before + 1);
  const created = findAreaAt(r.state, 150, 600);
  assert.strictEqual(areaOf(r.state, created).name, 'Study');
});

test('splitting a plan with a new wall keeps the existing room names', () => {
  const { state } = singleRoom();

  const r = applyOps(state, [
    { op: 'add_wall', a: { x: 200, y: 0 }, b: { x: 200, y: 300 } }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const areas = r.state.getIn(['scene', 'layers', LAYER, 'areas']);
  assert.strictEqual(areas.size, 2, 'the room was split in two');

  const names = areas.toList().map(a => a.name).filter(Boolean).toArray();
  assert.ok(names.indexOf('Bedroom') !== -1,
    `"Bedroom" survived area regeneration (got ${JSON.stringify(names)})`);
  assert.ok(r.carried.length >= 1, 'the name carry was reported, not applied silently');
});

test('deleting a shared wall merges two rooms and carries a name across', () => {
  const { state } = twoRoomsShared();
  const d = buildDigest(state, { layerID: LAYER });
  const shared = d.walls.find(w => w.rooms.length === 2);
  assert.ok(shared, 'the fixture really does share a wall');

  const r = applyOps(state, [{ op: 'delete', target: shared.id }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const areas = r.state.getIn(['scene', 'layers', LAYER, 'areas']);
  assert.strictEqual(areas.size, 1, 'the two rooms became one');
  const name = areas.toList().first().name;
  assert.ok(name === 'Bedroom' || name === 'Kitchen', `a name was carried (got ${name})`);
});

test('resize_room keeps the room identity and does not let the door drift', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);
  const holeID = state.getIn(['scene', 'layers', LAYER, 'holes']).keySeq().first();
  const beforePos = buildDigest(state, { layerID: LAYER }).openings.find(o => o.id === holeID).pos;

  const r = applyOps(state, [
    { op: 'resize_room', target: roomID, width: 600, anchor: { ref: roomID, place: 'sw' } }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results));

  const after = areaOf(r.state, roomID);
  assert.ok(after, 'the area kept its id');
  assert.strictEqual(after.name, 'Bedroom');

  const d = buildDigest(r.state, { layerID: LAYER });
  assert.deepStrictEqual(d.rooms.find(x => x.id === roomID).bbox, [0, 0, 600, 300]);

  const afterPos = d.openings.find(o => o.id === holeID).pos;
  assert.strictEqual(afterPos[0], beforePos[0],
    'the door stayed at its absolute position despite the wall growing');
});

/* ------------------------------------------------------------------ */
section('batch semantics');

test('an empty batch returns the identical state object', () => {
  const { state } = singleRoom();
  const r = applyOps(state, []);
  assert.strictEqual(r.state, state);
  assert.strictEqual(r.ok, true);
});

test('atomic mode rolls the whole batch back when one op fails', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'move_room', target: roomID, by: { dx: 50, dy: 0 } },
    { op: 'add_item', elementType: 'jacuzzi', at: { x: 10, y: 10 } }
  ]);

  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.state, state, 'nothing was applied');
});

test('best_effort mode applies the good ops and reports the bad one', () => {
  const { state } = singleRoom();
  const roomID = findAreaAt(state, 200, 150);

  const r = applyOps(state, [
    { op: 'move_room', target: roomID, by: { dx: 50, dy: 0 } },
    { op: 'add_item', elementType: 'jacuzzi', at: { x: 10, y: 10 } }
  ], { mode: 'best_effort' });

  assert.strictEqual(r.ok, false);
  assert.notStrictEqual(r.state, state, 'the valid op was applied');
  assert.strictEqual(r.results[0].status, 'ok');
  assert.strictEqual(r.results[1].status, 'error');

  const d = buildDigest(r.state, { layerID: LAYER });
  assert.strictEqual(d.rooms.find(x => x.id === roomID).bbox[0], 50);
});

test('a multi-op batch composes, later ops seeing earlier results', () => {
  const state = twoRoomsDetached().state;

  const r = applyOps(state, [
    { op: 'create_room', rect: { x: 0, y: 500, width: 400, height: 300 }, name: 'Office' },
    { op: 'add_item', elementType: 'table', anchor: { ref: 'room:Office', place: 'center' } },
    { op: 'add_opening', elementType: 'door', target: 'room:Office', side: 'south' }
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.results, null, 2));

  const d = buildDigest(r.state, { layerID: LAYER });
  const office = d.rooms.find(x => x.name === 'Office');
  assert.ok(office, 'the room created by op 1 was addressable by name in ops 2 and 3');
  assert.strictEqual(office.items.length, 1, 'the table went into the new room');
  assert.strictEqual(office.openings.length, 1, 'the door went onto its south wall');
});

test('digest ids round-trip: every id it reports really exists', () => {
  const { state } = singleRoom();
  const r = applyOps(state, [
    { op: 'add_wall', a: { x: 200, y: 0 }, b: { x: 200, y: 300 } }
  ]);
  const d = buildDigest(r.state, { layerID: LAYER });
  const layer = r.state.getIn(['scene', 'layers', LAYER]);

  d.rooms.forEach(room => {
    assert.ok(layer.areas.has(room.id), `room ${room.id} exists`);
    room.walls.forEach(id => assert.ok(layer.lines.has(id), `wall ${id} exists`));
    room.items.forEach(id => assert.ok(layer.items.has(id), `item ${id} exists`));
  });
  d.walls.forEach(w => assert.ok(layer.lines.has(w.id)));
  d.items.forEach(i => assert.ok(layer.items.has(i.id)));
  d.openings.forEach(o => assert.ok(layer.holes.has(o.id)));
});

/* ------------------------------------------------------------------ */
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
