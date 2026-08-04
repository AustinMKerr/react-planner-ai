import assert from 'assert';

import { traceToOps, resolveScale, buildCoordinateSnapper } from '../src/ai/trace';
import { applyOps } from '../src/ai/apply-ops';
import { buildDigest } from '../src/ai/digest';
import { MAX_OPS } from '../shared/ops-schema';
import { emptyState, LAYER } from './fixtures/scenes';

/*
 * Tests for blueprint tracing, with no image and no Gemini.
 *
 * The model's job is to describe structure; this covers the half that has to be
 * exactly right — scaling, the y-flip, and above all closing the gaps between
 * rooms so they are actually detected rather than left as loose lines.
 *
 * Run with: npm run test-trace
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

/*
 * Two rooms side by side, sharing a wall — and, as a real vision model would,
 * disagreeing slightly about where that shared wall is: one says x=400, the
 * other starts at x=396. Left alone that is two walls 4px apart and NEITHER
 * room closes.
 */
const TWO_ROOM_PLAN = {
  message: 'Two rooms.',
  confidence: 'high',
  scale: { source: 'dimension-annotation', pixelsPerCm: 1 },
  rooms: [
    { name: 'Living', shape: 'rect', rect: { x: 0, y: 0, width: 400, height: 300 } },
    { name: 'Kitchen', shape: 'rect', rect: { x: 396, y: 2, width: 300, height: 297 } }
  ],
  openings: [{ type: 'door', room: 'Living', side: 'south', offset: 0.5 }],
  items: [{ type: 'sofa', room: 'Living' }]
};

const CATALOG_TYPES = {
  items: new Set(['sofa', 'table']),
  openings: new Set(['door', 'window'])
};

/* ------------------------------------------------------------------ */
section('coordinate clustering');

test('near-identical edges collapse to one shared value', () => {
  const snap = buildCoordinateSnapper([0, 396, 400, 700], 25, 5);
  assert.strictEqual(snap(396), snap(400), '396 and 400 must land on the same wall');
  assert.strictEqual(snap(0), 0);
  assert.strictEqual(snap(700), 700);
});

test('genuinely distinct edges are left alone', () => {
  const snap = buildCoordinateSnapper([0, 400, 700], 25, 5);
  assert.notStrictEqual(snap(0), snap(400));
  assert.notStrictEqual(snap(400), snap(700));
});

/* ------------------------------------------------------------------ */
section('scale');

test('uses an explicit pixels-per-cm ratio', () => {
  const s = resolveScale({ scale: { source: 'scale-bar', pixelsPerCm: 2 } }, {});
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.cmPerPx, 0.5);
});

test('derives scale from a dimension read off the drawing', () => {
  const s = resolveScale({
    scale: {
      source: 'dimension-annotation',
      reference: { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, lengthCm: 360, label: '3600' }
    }
  }, {});
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.cmPerPx, 3.6);
});

test('refuses to invent a scale when the drawing has none', () => {
  const s = resolveScale({ scale: { source: 'none' } }, {});
  assert.strictEqual(s.ok, false, 'must report failure rather than guess');
});

test('a user-supplied overall width overrides everything', () => {
  const s = resolveScale(
    { scale: { source: 'scale-bar', pixelsPerCm: 2 } },
    { overallWidthCm: 1000, tracedPixelWidth: 500 }
  );
  assert.strictEqual(s.ok, true);
  assert.strictEqual(s.cmPerPx, 2);
  assert.strictEqual(s.source, 'user');
});

/* ------------------------------------------------------------------ */
section('description to ops');

test('a plan with no readable scale asks instead of guessing', () => {
  const plan = Object.assign({}, TWO_ROOM_PLAN, { scale: { source: 'none' } });
  const r = traceToOps(plan, { catalogTypes: CATALOG_TYPES });

  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.needsScale, true);
  assert.strictEqual(r.ops.length, 0);
});

test('the y axis is flipped: the top of the image becomes north', () => {
  const r = traceToOps(TWO_ROOM_PLAN, { catalogTypes: CATALOG_TYPES, origin: { x: 0, y: 0 } });
  assert.strictEqual(r.ok, true, r.reason);

  const living = r.ops.find(o => o.name === 'Living');
  const kitchen = r.ops.find(o => o.name === 'Kitchen');

  // Both rooms touch the top of the image, so both must reach the same maximum
  // y in the plan — if the flip were wrong they'd be at the bottom instead.
  assert.strictEqual(living.rect.y + living.rect.height, 300);
  assert.strictEqual(kitchen.rect.y + kitchen.rect.height, 300);
  assert.strictEqual(living.rect.y, 0);
});

test('scale is applied to room dimensions', () => {
  // A single room, so clustering has no neighbouring edge to average against.
  const r = traceToOps({
    message: '', confidence: 'high',
    scale: { source: 'scale-bar', pixelsPerCm: 0.5 },
    rooms: [{ name: 'Hall', shape: 'rect', rect: { x: 0, y: 0, width: 400, height: 300 } }]
  }, { catalogTypes: CATALOG_TYPES });

  const hall = r.ops.find(o => o.name === 'Hall');
  // 400px at 0.5 px/cm = 800cm, 300px = 600cm
  assert.strictEqual(hall.rect.width, 800);
  assert.strictEqual(hall.rect.height, 600);
});

test('a shared wall is averaged between the two rooms that disagree about it', () => {
  // Living ends at 400px, Kitchen starts at 396px. At 2cm/px that is 800 vs 792,
  // and both must end up on ONE line — the mean, snapped to the grid.
  const r = traceToOps(
    Object.assign({}, TWO_ROOM_PLAN, { scale: { source: 'scale-bar', pixelsPerCm: 0.5 } }),
    { catalogTypes: CATALOG_TYPES }
  );
  const living = r.ops.find(o => o.name === 'Living');
  const kitchen = r.ops.find(o => o.name === 'Kitchen');

  assert.strictEqual(living.rect.x + living.rect.width, kitchen.rect.x,
    'one shared wall, not two 8cm apart');
  assert.strictEqual(kitchen.rect.x, 795, 'mean of 792 and 800, snapped to the 5cm grid');
});

test('furniture and openings the catalog lacks are dropped, with a warning', () => {
  const plan = Object.assign({}, TWO_ROOM_PLAN, {
    items: [{ type: 'jacuzzi', room: 'Living' }],
    openings: [{ type: 'portcullis', room: 'Living', side: 'south' }]
  });
  const r = traceToOps(plan, { catalogTypes: CATALOG_TYPES });

  assert.ok(!r.ops.some(o => o.elementType === 'jacuzzi'));
  assert.ok(!r.ops.some(o => o.elementType === 'portcullis'));
  assert.strictEqual(r.warnings.length, 2, r.warnings.join(' | '));
});

test('openings and items for rooms that were skipped are dropped too', () => {
  const plan = {
    message: '', confidence: 'high',
    scale: { source: 'scale-bar', pixelsPerCm: 1 },
    rooms: [
      { name: 'Real', shape: 'rect', rect: { x: 0, y: 0, width: 400, height: 300 } },
      { name: 'Sliver', shape: 'rect', rect: { x: 500, y: 0, width: 400, height: 10 } }
    ],
    openings: [{ type: 'door', room: 'Sliver', side: 'south' }],
    items: [{ type: 'sofa', room: 'Sliver' }]
  };
  const r = traceToOps(plan, { catalogTypes: CATALOG_TYPES });

  assert.ok(r.warnings.some(w => /Sliver/.test(w)), 'the sliver was reported, not silently dropped');
  assert.ok(!r.ops.some(o => o.target === 'room:Sliver'));
  assert.ok(!r.ops.some(o => o.anchor && o.anchor.ref === 'room:Sliver'));
});

test('a non-rectangular room becomes walls, not a rect', () => {
  const plan = {
    message: '', confidence: 'medium',
    scale: { source: 'scale-bar', pixelsPerCm: 1 },
    rooms: [{
      name: 'L-Room', shape: 'polygon',
      polygon: [
        { x: 0, y: 0 }, { x: 400, y: 0 }, { x: 400, y: 200 },
        { x: 200, y: 200 }, { x: 200, y: 400 }, { x: 0, y: 400 }
      ]
    }]
  };
  const r = traceToOps(plan, { catalogTypes: CATALOG_TYPES });

  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.ops.filter(o => o.op === 'add_wall').length, 6);
  assert.strictEqual(r.ops.filter(o => o.op === 'create_room').length, 0);
});

/* ------------------------------------------------------------------ */
section('end to end: a traced plan produces real, detected rooms');

test('two adjoining rooms are actually detected after tracing', () => {
  const r = traceToOps(TWO_ROOM_PLAN, {
    catalogTypes: CATALOG_TYPES,
    origin: { x: 100, y: 100 }
  });
  assert.strictEqual(r.ok, true, r.reason);

  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 500 });
  assert.strictEqual(applied.ok, true, JSON.stringify(applied.results, null, 1));

  const digest = buildDigest(applied.state, { layerID: LAYER });

  // The whole point: the 4px disagreement about the shared wall must not stop
  // both rooms from closing.
  assert.strictEqual(digest.rooms.length, 2,
    `expected 2 detected rooms, got ${digest.rooms.length}`);

  const names = digest.rooms.map(x => x.name).sort();
  assert.deepStrictEqual(names, ['Kitchen', 'Living']);

  // And they must genuinely share the wall, not sit next to each other.
  const living = digest.rooms.find(x => x.name === 'Living');
  const kitchen = digest.rooms.find(x => x.name === 'Kitchen');
  assert.strictEqual(living.bbox[2], kitchen.bbox[0],
    'the shared wall is one line, not two');
  assert.ok(digest.walls.some(w => w.rooms.length === 2), 'a wall is shared by both rooms');
});

test('the traced plan lands at the requested origin', () => {
  const r = traceToOps(TWO_ROOM_PLAN, {
    catalogTypes: CATALOG_TYPES,
    origin: { x: 500, y: 900 }
  });
  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 500 });
  const digest = buildDigest(applied.state, { layerID: LAYER });

  assert.strictEqual(digest.bounds.minX, 500);
  assert.strictEqual(digest.bounds.minY, 900);
});

test('traced furniture and doors land in the right room', () => {
  const r = traceToOps(TWO_ROOM_PLAN, { catalogTypes: CATALOG_TYPES });
  const applied = applyOps(emptyState(), r.ops, { layerID: LAYER, maxOps: 500 });
  assert.strictEqual(applied.ok, true, JSON.stringify(applied.results, null, 1));

  const digest = buildDigest(applied.state, { layerID: LAYER });
  const living = digest.rooms.find(x => x.name === 'Living');

  assert.strictEqual(living.items.length, 1, 'the sofa went into Living');
  assert.strictEqual(living.openings.length, 1, 'the door went onto a Living wall');

  const door = digest.openings[0];
  assert.strictEqual(door.pos[1], digest.bounds.minY, 'the door is on the south wall');
});

test('a whole traced plan is one undo step', () => {
  const before = emptyState();
  const r = traceToOps(TWO_ROOM_PLAN, { catalogTypes: CATALOG_TYPES });
  const applied = applyOps(before, r.ops, { layerID: LAYER, maxOps: 500 });

  assert.ok(r.ops.length > 3, 'this really is a multi-op batch');
  assert.notStrictEqual(applied.state, before);
  // applyOps itself never pushes history — the reducer does that exactly once,
  // which is what collapses the whole trace into a single undo.
  assert.strictEqual(applied.state.sceneHistory, before.sceneHistory);
});

test('the chat cap still applies when the trace ceiling is not passed', () => {
  // Tracing raises the ceiling for itself only; an ordinary chat batch is still
  // bounded, so a runaway response cannot rewrite the whole plan in one go.
  const many = new Array(MAX_OPS + 1).fill({ op: 'delete', target: 'nope' });

  const chat = applyOps(emptyState(), many, { layerID: LAYER });
  assert.strictEqual(chat.ok, false);
  assert.ok(/too many operations/.test(chat.results[0].message), chat.results[0].message);

  // The same batch is allowed through when the trace path raises the ceiling —
  // it then fails on its own merits (an unknown target), not on the cap.
  const traced = applyOps(emptyState(), many, { layerID: LAYER, maxOps: 500 });
  assert.ok(!/too many operations/.test(traced.results[0].message), traced.results[0].message);
});

/* ------------------------------------------------------------------ */
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
