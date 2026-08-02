'use strict';

/*
 * The edit-operation vocabulary shared by the browser and the server.
 *
 * Written as CommonJS on purpose: `server/` is plain Node and `src/ai/` is
 * babel-compiled ESM. CommonJS is the one dialect both can consume directly,
 * so the schema and the validator have exactly one definition.
 *
 * SHAPE NOTE: ops are modelled as ONE flat object with an `op` enum and every
 * other field optional, rather than a discriminated union of per-op shapes.
 * Structured-output schemas across model versions have had patchy support for
 * `oneOf`/`anyOf`, and a flat object costs nothing since `validate-ops.js`
 * enforces the per-op required fields far more precisely than a schema could.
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

const POINT = {
  type: 'object',
  description: 'A point in plan coordinates (cm). +x is east, +y is NORTH.',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' }
  },
  required: ['x', 'y']
};

const DELTA = {
  type: 'object',
  description: 'A translation in cm. +dx moves east, +dy moves NORTH.',
  properties: {
    dx: { type: 'number' },
    dy: { type: 'number' }
  },
  required: ['dx', 'dy']
};

const RECT = {
  type: 'object',
  description: 'Axis-aligned rectangle. x,y is the SOUTH-WEST (minimum) corner.',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' }
  },
  required: ['x', 'y', 'width', 'height']
};

const ANCHOR = {
  type: 'object',
  description:
    'A named position relative to something, resolved to exact coordinates by the ' +
    'client. Prefer this over computing raw coordinates yourself.',
  propertyOrdering: ['ref', 'place', 'margin', 'align'],
  properties: {
    ref: {
      type: 'string',
      description: '"scene" for the whole floorplan, or a room id, or "room:<name>".'
    },
    place: {
      type: 'string',
      enum: PLACES,
      description: 'Compass position on the reference bounding box. n = north = top.'
    },
    margin: {
      type: 'number',
      description: 'Optional gap in cm to leave against the reference edge. Default 20.'
    },
    align: {
      type: 'string',
      enum: ['inside', 'outside'],
      description:
        'inside (default): the moved thing keeps itself within the reference. ' +
        'outside: centre it on the anchor point.'
    }
  },
  required: ['ref', 'place']
};

const OP = {
  type: 'object',
  description: 'A single edit operation applied to the existing floorplan.',
  propertyOrdering: [
    'op', 'target', 'targets', 'elementType', 'name',
    'at', 'by', 'anchor', 'rect', 'a', 'b',
    'side', 'offset', 'distance', 'rotation',
    'width', 'height', 'mode', 'property', 'value', 'note'
  ],
  properties: {
    op: { type: 'string', enum: OP_NAMES },

    target: {
      type: 'string',
      description:
        'What to act on: an id copied from the scene digest, the literal "selected", ' +
        'or "room:<name>". Never invent an id.'
    },
    targets: {
      type: 'array',
      description: 'Several ids, when one operation applies to a set.',
      items: { type: 'string' }
    },

    elementType: {
      type: 'string',
      description:
        'A catalog type, e.g. "wall", "door", "window", "sofa". Only types listed in ' +
        'the digest catalog exist; never invent one.'
    },
    name: { type: 'string', description: 'A human name, e.g. a room name.' },

    at: POINT,
    by: DELTA,
    anchor: ANCHOR,
    rect: RECT,
    a: POINT,
    b: POINT,

    side: {
      type: 'string',
      enum: SIDES,
      description: 'Which wall of a room to act on.'
    },
    offset: {
      type: 'number',
      description: 'Position along a wall, 0..1 from its first endpoint.'
    },
    distance: {
      type: 'number',
      description: 'A length in cm; meaning depends on the op.'
    },
    rotation: {
      type: 'number',
      description:
        'Degrees. Absolute by default; positive is counter-clockwise; 0 is the ' +
        "element's as-drawn orientation. Set property:\"relative\" to rotate BY this much."
    },
    width: { type: 'number', description: 'Width in cm (wall thickness for walls).' },
    height: { type: 'number', description: 'Depth/height in cm.' },

    mode: {
      type: 'string',
      enum: MOVE_ROOM_MODES,
      description:
        'move_room only. auto (default): move walls when the room stands alone, ' +
        'otherwise move only its furniture. walls: always move the walls. items: ' +
        'move only the furniture.'
    },

    property: { type: 'string', description: 'Property name for update_room, or "relative" for rotate.' },
    value: { type: 'string', description: 'Property value, or "withItems" for delete_room.' },
    note: { type: 'string', description: 'At most 12 words explaining this op. For debugging.' }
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
    message: {
      type: 'string',
      description:
        'One or two sentences addressed to the user, in their language. If the ' +
        'request is ambiguous or impossible, explain here and return an empty ops array.'
    },
    ops: {
      type: 'array',
      description: 'The edits to apply. Empty when answering a question or asking for clarification.',
      items: OP,
      maxItems: MAX_OPS
    }
  },
  required: ['message', 'ops']
};

module.exports = {
  OP_NAMES,
  PLACES,
  SIDES,
  MOVE_ROOM_MODES,
  APPLY_MODES,
  MAX_OPS,
  OP,
  RESPONSE_SCHEMA
};
