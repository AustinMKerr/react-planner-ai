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
  'duplicate',
  // Names whatever room encloses a point. Needed because a generated layout
  // draws shared walls once and then labels the regions they enclose, rather
  // than drawing each room separately.
  'name_room'
];

const PLACES = ['nw', 'n', 'ne', 'w', 'center', 'e', 'sw', 's', 'se'];
const SIDES = ['north', 'south', 'east', 'west'];
const MOVE_ROOM_MODES = ['auto', 'walls', 'items'];
const APPLY_MODES = ['atomic', 'best_effort'];

/*
 * How many operations one request may carry.
 *
 * This is NOT the "don't regenerate the plan" guarantee — that comes from the
 * output format (no field can hold a scene, a layer, or a vertex list) and from
 * validating every operation individually. The cap is a blast radius limit.
 *
 * It started at 25, which turned out to be too tight for the thing people
 * actually ask for first: "give me a floor with four units" is ~28 rooms before
 * a single door or bed, so a request like that came back as a fraction of a
 * building with no explanation. 90 covers a realistic floor; anything larger is
 * meant to be built across turns, which the system instruction asks for.
 */
const MAX_OPS = 90;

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
