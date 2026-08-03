'use strict';

/*
 * The edit-operation vocabulary shared by the browser and the server.
 *
 * Written as CommonJS on purpose: `server/` is plain Node and `src/ai/` is
 * babel-compiled ESM. CommonJS is the one dialect both can consume directly,
 * so the schema and the validator have exactly one definition.
 *
 * SHAPE NOTE 1: ops are modelled as ONE flat object with an `op` enum and every
 * other field optional, rather than a discriminated union of per-op shapes.
 * Structured-output schemas across model versions have had patchy support for
 * `oneOf`/`anyOf`, and a flat object costs nothing since `validate-ops.js`
 * enforces the per-op contract far more precisely than a schema could.
 *
 * SHAPE NOTE 2 — why this schema is so terse: Gemini compiles a responseSchema
 * into a constrained decoder, and rejects anything that "produces a constraint
 * that has too many states for serving". Long `description` strings, deeply
 * nested objects and array length limits all inflate that state count, and an
 * earlier, chattier version of this file failed every request with
 * INVALID_ARGUMENT. So:
 *
 *   - no `description` fields (all that guidance lives in the system
 *     instruction, where it costs nothing structurally)
 *   - no `maxItems` on the ops array
 *   - coordinates are flat scalars (atX/atY) rather than nested {x, y} objects
 *
 * Keep it that way. Field documentation belongs in server/gemini.js.
 */

const OP_NAMES = [
  'create_room',
  'move_room',
  'resize_room',
  'update_room',
  'delete_room',
  'add_wall',
  'add_opening',
  'add_item',
  'move',
  'rotate',
  'resize_wall',
  'delete',
  'duplicate'
];

const PLACES = ['nw', 'n', 'ne', 'w', 'center', 'e', 'sw', 's', 'se'];
const SIDES = ['north', 'south', 'east', 'west'];
const MOVE_ROOM_MODES = ['auto', 'walls', 'items'];
const APPLY_MODES = ['atomic', 'best_effort'];

const MAX_OPS = 25;

const num = { type: 'number' };
const str = { type: 'string' };

const OP = {
  type: 'object',
  propertyOrdering: [
    'op', 'target', 'targets', 'elementType', 'name',
    'atX', 'atY', 'dx', 'dy',
    'anchorRef', 'anchorPlace', 'anchorMargin', 'anchorAlign',
    'rectX', 'rectY', 'rectW', 'rectH',
    'ax', 'ay', 'bx', 'by',
    'side', 'offset', 'distance', 'rotation',
    'width', 'height', 'mode', 'property', 'value'
  ],
  properties: {
    op: { type: 'string', enum: OP_NAMES },

    target: str,
    targets: { type: 'array', items: str },
    elementType: str,
    name: str,

    atX: num,
    atY: num,
    dx: num,
    dy: num,

    anchorRef: str,
    anchorPlace: { type: 'string', enum: PLACES },
    anchorMargin: num,
    anchorAlign: { type: 'string', enum: ['inside', 'outside'] },

    rectX: num,
    rectY: num,
    rectW: num,
    rectH: num,

    ax: num,
    ay: num,
    bx: num,
    by: num,

    side: { type: 'string', enum: SIDES },
    offset: num,
    distance: num,
    rotation: num,
    width: num,
    height: num,

    mode: { type: 'string', enum: MOVE_ROOM_MODES },
    property: str,
    value: str
  },
  required: ['op']
};

/*
 * `message` is generated before `ops` on purpose — it lets the model state its
 * reading of the request before committing to operations, which measurably
 * improves op quality without a separate reasoning pass.
 */
const RESPONSE_SCHEMA = {
  type: 'object',
  propertyOrdering: ['message', 'ops'],
  properties: {
    message: str,
    ops: { type: 'array', items: OP }
  },
  required: ['message', 'ops']
};

/**
 * Expand the flat wire format into the nested shape the validator and apply
 * engine work with.
 *
 * The flattening exists purely to keep Gemini's decoder happy; everything
 * downstream is easier to read and test with real point/rect objects, so the
 * translation happens here at the boundary, once.
 */
function expandOp(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const op = {};

  // Carry across anything that is already in final form.
  ['op', 'target', 'targets', 'elementType', 'name', 'side', 'offset',
    'distance', 'rotation', 'width', 'height', 'mode', 'property', 'value', 'note']
    .forEach(key => {
      if (raw[key] !== undefined) op[key] = raw[key];
    });

  const has = (...keys) => keys.some(k => typeof raw[k] === 'number');

  if (has('atX', 'atY')) op.at = { x: raw.atX, y: raw.atY };
  if (has('dx', 'dy')) op.by = { dx: raw.dx || 0, dy: raw.dy || 0 };
  if (has('ax', 'ay')) op.a = { x: raw.ax, y: raw.ay };
  if (has('bx', 'by')) op.b = { x: raw.bx, y: raw.by };

  if (has('rectX', 'rectY', 'rectW', 'rectH')) {
    op.rect = { x: raw.rectX, y: raw.rectY, width: raw.rectW, height: raw.rectH };
  }

  if (typeof raw.anchorRef === 'string' && typeof raw.anchorPlace === 'string') {
    op.anchor = { ref: raw.anchorRef, place: raw.anchorPlace };
    if (typeof raw.anchorMargin === 'number') op.anchor.margin = raw.anchorMargin;
    if (typeof raw.anchorAlign === 'string') op.anchor.align = raw.anchorAlign;
  }

  // Already-nested input passes through untouched, so callers that build ops
  // directly (the blueprint tracer, the tests) need no translation.
  ['at', 'by', 'a', 'b', 'rect', 'anchor'].forEach(key => {
    if (raw[key] !== undefined && op[key] === undefined) op[key] = raw[key];
  });

  return op;
}

const expandOps = ops => (Array.isArray(ops) ? ops.map(expandOp) : ops);

module.exports = {
  OP_NAMES,
  PLACES,
  SIDES,
  MOVE_ROOM_MODES,
  APPLY_MODES,
  MAX_OPS,
  OP,
  RESPONSE_SCHEMA,
  expandOp,
  expandOps
};
