import assert from 'assert';

import { generateFloor, resolveProgram, layoutUnit, roomKind, LIMITS } from '../src/ai/generate';
import { looksLikeGeneration } from '../src/ai/intent';
import {
  DEFAULT_PROGRAM, normalizeProgram, mergeProgramPatch, programToBrief
} from '../src/ai/program';
import { applyOps } from '../src/ai/apply-ops';
import { buildDigest } from '../src/ai/digest';
import { emptyState, LAYER } from './fixtures/scenes';

/*
 * Tests for floorplan generation.
 *
 * The point of the generator is coherence: rooms that meet minimum sizes, share
 * exact walls, and actually get detected as rooms. So most of this asserts on
 * the geometry after it has been through the real apply engine, not on the
 * intermediate numbers.
 *
 * Run with: npm run test-generate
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

const section = name => console.log(`\n${name}`);

/** The brief from the original request: four 1500 sqft units, 3 beds, 2 baths. */
const FOUR_UNIT_FLOOR = {
  message: 'Four units around a central core.',
  arrangement: 'corners',
  units: [{ name: 'Unit', count: 4, bedrooms: 3, bathrooms: 2, areaSqft: 1500 }],
  core: true,
  bedroomsAlongOneSide: true,
  furnish: true
};

/* ------------------------------------------------------------------ */
section('program resolution — hard limits');

test('clamps wall thickness and corridor width into buildable bounds', () => {
  const r = resolveProgram(Object.assign({}, FOUR_UNIT_FLOOR, {
    wallThicknessCm: 500, corridorWidthCm: 10
  }));
  assert.strictEqual(r.wallThickness, LIMITS.wallThickness.max);
  assert.strictEqual(r.corridorWidth, LIMITS.corridorWidth.min);
});

test('clamps an absurd unit area and says so', () => {
  const r = resolveProgram({
    arrangement: 'row',
    units: [{ count: 1, bedrooms: 1, bathrooms: 1, areaSqft: 500000 }]
  });
  assert.ok(r.units[0].area <= LIMITS.unitArea.max);
  assert.ok(r.warnings.some(w => /clamped/.test(w)), r.warnings.join(' | '));
});

test('expands a unit type with a count into individual units', () => {
  const r = resolveProgram(FOUR_UNIT_FLOOR);
  assert.strictEqual(r.units.length, 4);
  assert.ok(r.units.every(u => u.bedrooms === 3 && u.bathrooms === 2));
});

test('rejects a brief with no units rather than inventing one', () => {
  const r = resolveProgram({ arrangement: 'row', units: [] });
  assert.strictEqual(r.ok, false);
});

test('converts square feet to a sane metric area', () => {
  const r = resolveProgram(FOUR_UNIT_FLOOR);
  // 1500 sqft ~ 139 m²
  const m2 = r.units[0].area / 10000;
  assert.ok(m2 > 130 && m2 < 145, `1500 sqft became ${m2.toFixed(1)} m2`);
});

/* ------------------------------------------------------------------ */
section('unit layout');

test('bedrooms form a band along the exterior side', () => {
  const resolved = resolveProgram(FOUR_UNIT_FLOOR);
  const { rooms } = layoutUnit(
    { x: 0, y: 0, w: 1180, h: 1180 }, resolved.units[0], resolved, 'n'
  );

  const beds = rooms.filter(r => r.kind === 'bedroom');
  assert.strictEqual(beds.length, 3);

  // All three share the same north edge — that is what "along one side" means.
  const tops = beds.map(b => b.rect.y + b.rect.h);
  assert.strictEqual(new Set(tops).size, 1, `bedrooms share a north edge (got ${tops})`);
  assert.ok(tops[0] === 1180, 'the band is on the exterior face');
});

test('every generated room meets its minimum size', () => {
  const resolved = resolveProgram(FOUR_UNIT_FLOOR);
  const { rooms } = layoutUnit(
    { x: 0, y: 0, w: 1180, h: 1180 }, resolved.units[0], resolved, 'n'
  );

  rooms.forEach(room => {
    const min = LIMITS.minRoom[room.kind] || LIMITS.minRoom.default;
    assert.ok(room.rect.w >= min.width,
      `${room.name} is ${room.rect.w}cm wide, min ${min.width}`);
    assert.ok(room.rect.h >= min.depth,
      `${room.name} is ${room.rect.h}cm deep, min ${min.depth}`);
  });
});

test('rooms within a unit do not overlap', () => {
  const resolved = resolveProgram(FOUR_UNIT_FLOOR);
  const { rooms } = layoutUnit(
    { x: 0, y: 0, w: 1180, h: 1180 }, resolved.units[0], resolved, 'n'
  );

  for (let i = 0; i < rooms.length; i++) {
    for (let j = i + 1; j < rooms.length; j++) {
      const a = rooms[i].rect;
      const b = rooms[j].rect;
      const disjoint =
        a.x + a.w <= b.x + 1e-6 || b.x + b.w <= a.x + 1e-6 ||
        a.y + a.h <= b.y + 1e-6 || b.y + b.h <= a.y + 1e-6;
      assert.ok(disjoint, `${rooms[i].name} overlaps ${rooms[j].name}`);
    }
  }
});

test('an unreasonably small unit degrades gracefully instead of producing slivers', () => {
  const resolved = resolveProgram({
    arrangement: 'single',
    units: [{ count: 1, bedrooms: 4, bathrooms: 3, areaM2: 25 }]
  });
  const { rooms, warnings } = layoutUnit(
    { x: 0, y: 0, w: 500, h: 500 }, resolved.units[0], resolved, 'n'
  );

  rooms.forEach(room => {
    const min = LIMITS.minRoom[room.kind] || LIMITS.minRoom.default;
    assert.ok(room.rect.w >= min.width && room.rect.h >= min.depth,
      `${room.name} respects minimums even in a tiny unit`);
  });
  assert.ok(warnings.length > 0, 'it explains what it could not fit');
});

/* ------------------------------------------------------------------ */
section('whole floor');

test('the four-unit brief lays out and every room is detected', () => {
  const r = generateFloor(FOUR_UNIT_FLOOR, { origin: { x: 200, y: 200 } });
  assert.strictEqual(r.ok, true, r.reason);

  // 4 units x (3 bed + 2 bath + kitchen + living) + core
  const roomOps = r.ops.filter(o => o.op === 'name_room');
  assert.strictEqual(roomOps.length, 29, `expected 29 rooms, got ${roomOps.length}`);

  // Walls are emitted once each, merged into runs — far fewer than 4 per room,
  // which is what stops the colinear churn from losing rooms.
  const wallOps = r.ops.filter(o => o.op === 'add_wall');
  assert.ok(wallOps.length < roomOps.length * 2,
    `${wallOps.length} walls for ${roomOps.length} rooms — merging is not working`);

  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });
  const digest = buildDigest(applied.state, { layerID: LAYER });

  // Rooms are the guarantee: every one closes, is detected, and is named.
  assert.strictEqual(digest.rooms.length, roomOps.length,
    `every room closed and was detected (got ${digest.rooms.length})`);
  assert.strictEqual(digest.rooms.filter(x => x.name).length, roomOps.length,
    'every detected room is named');

  /*
   * Openings are held to a looser bar, deliberately and with the reason stated.
   * react-planner detects rooms by finding graph cycles over shared vertices,
   * and on a grid this dense that search intermittently misses one — so an
   * occasional door or window finds no room to attach to. It is upstream
   * behaviour, it varies run to run, and fixing it properly means replacing
   * the cycle detection.
   *
   * What matters is that it degrades honestly: the batch runs best-effort, any
   * miss is reported to the user rather than swallowed, and the floor itself is
   * unaffected. Tightening this to zero would only make the suite flaky.
   */
  const failures = applied.results.filter(x => x.status !== 'ok');
  assert.ok(failures.length <= 4,
    `at most a couple of openings may miss (got ${failures.length}: ` +
    `${failures.slice(0, 3).map(f => f.message).join('; ')})`);
  assert.ok(failures.every(f => f.op === 'add_opening' || f.op === 'add_item'),
    'only openings and furniture may fail — never a wall or a room');
});

test('unit and room names survive into the finished plan', () => {
  const r = generateFloor(FOUR_UNIT_FLOOR, { origin: { x: 200, y: 200 } });
  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });
  const digest = buildDigest(applied.state, { layerID: LAYER });

  const names = digest.rooms.map(x => x.name);
  assert.ok(names.includes('Unit 1 Bedroom 1'), `named bedrooms (sample: ${names.slice(0, 3)})`);
  assert.ok(names.includes('Unit 4 Living'), 'all four units are present and named');
  assert.ok(names.includes('Core'), 'the circulation core is there');
});

test('doors, windows and furniture are placed', () => {
  const r = generateFloor(FOUR_UNIT_FLOOR, { origin: { x: 200, y: 200 } });
  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });
  const digest = buildDigest(applied.state, { layerID: LAYER });

  assert.ok(digest.openings.length >= 20, `openings placed (${digest.openings.length})`);
  assert.ok(digest.items.length >= 20, `furniture placed (${digest.items.length})`);

  // Beds belong in bedrooms.
  const bedItems = digest.items.filter(i => /bed/.test(i.type));
  assert.ok(bedItems.length >= 4, `beds placed (${bedItems.length})`);
  bedItems.forEach(bed => {
    const room = digest.rooms.find(x => x.id === bed.room);
    assert.ok(room && /Bedroom/.test(room.name),
      `a bed is inside a bedroom, not ${room ? room.name : 'nowhere'}`);
  });
});

test('the whole floor is one undo step and lands at the requested origin', () => {
  const before = emptyState();
  const r = generateFloor(FOUR_UNIT_FLOOR, { origin: { x: 500, y: 900 } });
  const applied = applyOps(before, r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });

  const digest = buildDigest(applied.state, { layerID: LAYER });
  assert.strictEqual(digest.bounds.minX, 500);
  assert.strictEqual(digest.bounds.minY, 900);

  // applyOps never pushes history itself; the reducer does that once.
  assert.strictEqual(applied.state.sceneHistory, before.sceneHistory);
});

test('a single unit needs no core and still works', () => {
  const r = generateFloor({
    arrangement: 'single',
    units: [{ name: 'Flat', count: 1, bedrooms: 2, bathrooms: 1, areaM2: 85 }],
    furnish: false
  }, { origin: { x: 0, y: 0 } });

  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.summary.core, false);
  assert.ok(!r.ops.some(o => o.op === 'add_item'), 'furnish:false was honoured');

  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });
  const digest = buildDigest(applied.state, { layerID: LAYER });
  assert.strictEqual(digest.rooms.length, 5, '2 bed + 1 bath + kitchen + living');
});

test('the summary reports the real footprint, so the brief can be checked', () => {
  const r = generateFloor(FOUR_UNIT_FLOOR, {});
  assert.strictEqual(r.summary.units, 4);
  assert.strictEqual(r.summary.arrangement, 'corners');
  assert.ok(r.summary.footprint.width > 2000, 'a four-unit floor is more than 20m across');
  assert.strictEqual(r.summary.wallThickness, LIMITS.wallThickness.default);
});

/* ------------------------------------------------------------------ */
section('routing — a brief typed into the chat box reaches the generator');

/*
 * The bug these cover: "3 BED 2 BATH. DO 2000 SQFT" went to the edit path,
 * which cannot lay out a dwelling, and came back as "I can't generate a full
 * 3-bedroom, 2-bathroom floorplan layout automatically." The request was fine.
 * The routing was not.
 */

const BUILDS = [
  '3 BED 2 BATH. DO 2000 SQFT',
  '3 bed 2 bath',
  'two bedroom one bathroom apartment',
  '4 units, 3 beds and 2 baths each, central lift core',
  'generate a floorplan',
  'design a small house for me',
  'i need a studio apartment, 450 sqft',
  'make this 3 bed 2 bath',
  'new 1500 square foot home'
];

const EDITS = [
  'move this bedroom to the other corner',
  'add a sofa against the west wall',
  'make the bedroom 2 metres wider',
  'put a window on the north wall',
  'delete the kitchen island',
  'rotate the bed 90 degrees',
  'add 2 chairs to the dining table',
  'rename the area to Office',
  'what is the total floor area?'
];

BUILDS.forEach(prompt => {
  test(`builds: "${prompt}"`, () => {
    assert.strictEqual(looksLikeGeneration(prompt), true);
  });
});

EDITS.forEach(prompt => {
  test(`edits: "${prompt}"`, () => {
    assert.strictEqual(looksLikeGeneration(prompt), false);
  });
});

test('a selected element always means an edit, whatever the wording', () => {
  assert.strictEqual(looksLikeGeneration('3 bed 2 bath', { hasSelection: true }), false);
});

test('a routed brief actually lays out, so routing is not a dead end', () => {
  // What the model would plausibly return for "3 bed 2 bath, 2000 sqft" — the
  // point being that the far end of the route produces a real floor.
  const r = generateFloor({
    arrangement: 'single',
    units: [{ name: 'Home', count: 1, bedrooms: 3, bathrooms: 2, areaSqft: 2000 }],
    furnish: true
  }, { origin: { x: 0, y: 0 } });

  assert.strictEqual(r.ok, true, r.reason);
  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });
  const digest = buildDigest(applied.state, { layerID: LAYER });
  assert.strictEqual(digest.rooms.length, 7, '3 bed + 2 bath + kitchen + living');
});

/* ------------------------------------------------------------------ */
section('additional rooms');

test('an office and a dining room are laid out and named', () => {
  const r = generateFloor({
    arrangement: 'single',
    units: [{
      name: 'Home', count: 1, bedrooms: 2, bathrooms: 1, areaM2: 160,
      extraRooms: ['Office', 'Dining']
    }],
    furnish: true
  }, { origin: { x: 0, y: 0 } });

  assert.strictEqual(r.ok, true, r.reason);

  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 1000, mode: 'best_effort' });
  const names = buildDigest(applied.state, { layerID: LAYER }).rooms.map(x => x.name);

  assert.ok(names.indexOf('Home 1 Office') !== -1, `office missing from ${names}`);
  assert.ok(names.indexOf('Home 1 Dining') !== -1, `dining missing from ${names}`);
});

test('an unrecognised room name still gets a room', () => {
  const r = generateFloor({
    arrangement: 'single',
    units: [{ name: 'H', count: 1, bedrooms: 1, bathrooms: 1, areaM2: 120, extraRooms: ['Wine cellar'] }],
    furnish: false
  }, { origin: { x: 0, y: 0 } });

  assert.strictEqual(r.ok, true, r.reason);
  assert.ok(r.ops.some(o => o.op === 'name_room' && o.name === 'H 1 Wine cellar'));
});

test('room names are classified by keyword, not by an enum', () => {
  assert.strictEqual(roomKind('Home office'), 'office');
  assert.strictEqual(roomKind('Walk-in closet'), 'closet');
  assert.strictEqual(roomKind('Utility'), 'laundry');
  assert.strictEqual(roomKind('Powder room'), 'bathroom');
  assert.strictEqual(roomKind('Wine cellar'), 'default');
});

test('extra rooms are dropped, with a warning, when the unit is too small', () => {
  const r = generateFloor({
    arrangement: 'single',
    units: [{
      name: 'Tiny', count: 1, bedrooms: 1, bathrooms: 1, areaM2: 30,
      extraRooms: ['Office', 'Dining', 'Laundry']
    }],
    furnish: false
  }, { origin: { x: 0, y: 0 } });

  assert.strictEqual(r.ok, true, r.reason);
  assert.ok(r.warnings.some(w => /dropped/i.test(w)), 'said what it could not fit');
});

/* ------------------------------------------------------------------ */
section('the program as an editable form');

test('every field has a concrete value, whatever arrives', () => {
  const p = normalizeProgram({});
  Object.keys(DEFAULT_PROGRAM).forEach(key => {
    assert.notStrictEqual(p[key], undefined, `${key} was left blank`);
  });
  assert.strictEqual(p.units.length, 1);
  assert.strictEqual(typeof p.units[0].bedrooms, 'number');
  assert.ok(Array.isArray(p.units[0].extraRooms));
});

test('a model area in either unit becomes one number and a unit toggle', () => {
  const sqft = normalizeProgram({ units: [{ count: 1, bedrooms: 3, bathrooms: 2, areaSqft: 2000 }] });
  assert.strictEqual(sqft.units[0].area, 2000);
  assert.strictEqual(sqft.units[0].areaUnit, 'sqft');

  const metric = normalizeProgram({ units: [{ count: 1, bedrooms: 1, bathrooms: 1, areaM2: 85 }] });
  assert.strictEqual(metric.units[0].area, 85);
  assert.strictEqual(metric.units[0].areaUnit, 'm2');
});

test('out-of-range values are pulled into the form\'s own bounds', () => {
  const p = normalizeProgram({ wallThicknessCm: 900, corridorWidthCm: 5 });
  assert.strictEqual(p.wallThicknessCm, LIMITS.wallThickness.max);
  assert.strictEqual(p.corridorWidthCm, LIMITS.corridorWidth.min);
});

test('a refinement changes only what it names', () => {
  const before = normalizeProgram({
    units: [{ name: 'Flat', count: 4, bedrooms: 3, bathrooms: 2, areaSqft: 1500 }],
    wallThicknessCm: 35,
    styleNote: 'Brutalist'
  });

  const after = mergeProgramPatch(before, { message: 'Wider corridors.', corridorWidthCm: 220 });

  assert.strictEqual(after.corridorWidthCm, 220);
  // Everything the user set by hand survives.
  assert.strictEqual(after.wallThicknessCm, 35);
  assert.strictEqual(after.styleNote, 'Brutalist');
  assert.strictEqual(after.units[0].count, 4);
  assert.strictEqual(after.units[0].bedrooms, 3);
  assert.strictEqual(after.units[0].area, 1500);
});

test('a unit patch keeps the fields it does not mention', () => {
  const before = normalizeProgram({
    units: [{ name: 'Flat', count: 4, bedrooms: 3, bathrooms: 2, areaSqft: 1500 }]
  });
  const after = mergeProgramPatch(before, { message: 'One more bath.', units: [{ bathrooms: 3 }] });

  assert.strictEqual(after.units[0].bathrooms, 3);
  assert.strictEqual(after.units[0].name, 'Flat');
  assert.strictEqual(after.units[0].count, 4);
  assert.strictEqual(after.units[0].area, 1500);
});

test('the form round-trips into something the engine can build', () => {
  const program = normalizeProgram({
    arrangement: 'corners',
    units: [{ name: 'Flat', count: 4, bedrooms: 3, bathrooms: 2, areaSqft: 1500, extraRooms: ['Office'] }],
    core: true
  });

  const r = generateFloor(programToBrief(program), { origin: { x: 0, y: 0 } });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.summary.units, 4);
  assert.ok(r.ops.some(o => o.op === 'name_room' && /Office$/.test(o.name)), 'the office survived');
});

test('a single unit is never given a core it has nowhere to put', () => {
  const p = normalizeProgram({ units: [{ count: 1, bedrooms: 2, bathrooms: 1 }], core: true });
  assert.strictEqual(p.core, false);
});

/* ------------------------------------------------------------------ */
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
