'use strict';

/*
 * Phase 1 of blueprint tracing: what the model returns when shown a floorplan
 * image.
 *
 * Note what this is NOT. The model does not emit react-planner geometry, and it
 * does not emit edit operations. It emits a *structural description* of what it
 * can see — rooms as rectangles in the image's own pixel space, which doors sit
 * on which wall, what furniture is where — and `src/ai/trace.js` turns that into
 * validated ops.
 *
 * That split is the whole reason this works. Asking a vision model for
 * "wall from (347.2, 891.6) to (612.8, 891.6)" gets you walls that *nearly*
 * meet, and react-planner finds rooms by graph cycles over shared vertices — so
 * a 3 cm gap means no room is detected at all. Describing structure and letting
 * code do the snapping, clustering and closing is the difference between
 * "usually works" and "reliably works".
 *
 * Coordinates here are IMAGE PIXELS with y increasing DOWNWARD, because that is
 * how the model sees the picture. trace.js converts to centimetres and flips y.
 */

const MAX_ROOMS = 40;
const MAX_POLYGON_POINTS = 24;

const PIXEL_POINT = {
  type: 'object',
  description: 'A point in image pixels. Origin is the top-left, y increases downward.',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' }
  },
  required: ['x', 'y']
};

const PIXEL_RECT = {
  type: 'object',
  description: 'Axis-aligned rectangle in image pixels. x,y is the TOP-LEFT corner.',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' }
  },
  required: ['x', 'y', 'width', 'height']
};

/*
 * How to convert pixels to centimetres. Read it off the drawing when possible —
 * architectural plans are covered in dimension strings, and getting this wrong
 * produces a plan that is proportionally perfect and absolutely useless.
 */
const SCALE = {
  type: 'object',
  propertyOrdering: ['source', 'pixelsPerCm', 'reference', 'note'],
  properties: {
    source: {
      type: 'string',
      enum: ['dimension-annotation', 'scale-bar', 'estimate', 'none'],
      description:
        'Where the scale came from. Use "none" if you genuinely cannot tell — do ' +
        'not guess a number, the app will ask the user instead.'
    },
    pixelsPerCm: {
      type: 'number',
      description: 'Image pixels per centimetre, when you can compute it directly.'
    },
    reference: {
      type: 'object',
      description:
        'A measurement you actually read off the drawing: the two pixel endpoints ' +
        'of the thing being measured, and its stated real length.',
      propertyOrdering: ['a', 'b', 'lengthCm', 'label'],
      properties: {
        a: PIXEL_POINT,
        b: PIXEL_POINT,
        lengthCm: { type: 'number' },
        label: { type: 'string', description: 'The text you read, e.g. "3600" or "12\'-0\\""' }
      },
      required: ['a', 'b', 'lengthCm']
    },
    note: { type: 'string', description: 'At most 15 words on how you determined this.' }
  },
  required: ['source']
};

const ROOM = {
  type: 'object',
  propertyOrdering: ['name', 'shape', 'rect', 'polygon'],
  properties: {
    name: {
      type: 'string',
      description: 'The room label from the drawing if there is one, else a sensible name.'
    },
    shape: {
      type: 'string',
      enum: ['rect', 'polygon'],
      description: 'Use "rect" whenever the room is a rectangle — it traces far more reliably.'
    },
    rect: PIXEL_RECT,
    polygon: {
      type: 'array',
      description: 'Corners in order, for non-rectangular rooms only.',
      items: PIXEL_POINT,
      maxItems: MAX_POLYGON_POINTS
    }
  },
  required: ['name', 'shape']
};

const OPENING = {
  type: 'object',
  propertyOrdering: ['type', 'room', 'side', 'offset'],
  properties: {
    type: { type: 'string', description: 'A catalog opening type, e.g. "door" or "window".' },
    room: { type: 'string', description: 'The name of the room it opens into.' },
    side: {
      type: 'string',
      enum: ['north', 'south', 'east', 'west'],
      description: 'Which wall of that room, in the FINISHED plan where north is up.'
    },
    offset: {
      type: 'number',
      description: 'Position along that wall, 0 to 1, measured west-to-east or south-to-north.'
    }
  },
  required: ['type', 'room', 'side']
};

const ITEM = {
  type: 'object',
  propertyOrdering: ['type', 'room', 'at', 'rotation'],
  properties: {
    type: { type: 'string', description: 'A catalog furniture type. Only use types you were given.' },
    room: { type: 'string' },
    at: PIXEL_POINT,
    rotation: { type: 'number', description: 'Degrees, positive counter-clockwise, 0 = facing north.' }
  },
  required: ['type', 'room']
};

const TRACE_SCHEMA = {
  type: 'object',
  propertyOrdering: ['message', 'confidence', 'scale', 'rooms', 'openings', 'items'],
  properties: {
    message: {
      type: 'string',
      description:
        'One or two sentences for the user: what you found, and anything you were ' +
        'unsure about. Say so plainly if the image is not a floorplan.'
    },
    confidence: {
      type: 'string',
      enum: ['high', 'medium', 'low'],
      description:
        'high for a clean architectural drawing; low for a photo, a perspective ' +
        'rendering, or anything you had to guess at.'
    },
    scale: SCALE,
    rooms: { type: 'array', items: ROOM, maxItems: MAX_ROOMS },
    openings: { type: 'array', items: OPENING },
    items: { type: 'array', items: ITEM }
  },
  required: ['message', 'confidence', 'rooms']
};

module.exports = {
  TRACE_SCHEMA,
  MAX_ROOMS,
  MAX_POLYGON_POINTS
};
