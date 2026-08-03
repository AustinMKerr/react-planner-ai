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
 * Coordinates are IMAGE PIXELS with y increasing DOWNWARD, because that is how
 * the model sees the picture. trace.js converts to centimetres and flips y.
 *
 * SHAPE NOTE — why this is so terse: Gemini compiles a responseSchema into a
 * constrained decoder and rejects anything that "produces a constraint that has
 * too many states for serving". Long descriptions, nested objects inside arrays
 * and array length limits all inflate that count. So rectangles are flat
 * scalars, polygons are a flat [x0,y0,x1,y1,...] number list rather than an
 * array of point objects, and all guidance lives in the system instruction
 * instead of in `description` fields.
 */

const num = { type: 'number' };
const str = { type: 'string' };

const ROOM = {
  type: 'object',
  propertyOrdering: ['name', 'shape', 'x', 'y', 'w', 'h', 'points'],
  properties: {
    name: str,
    shape: { type: 'string', enum: ['rect', 'polygon'] },
    // Top-left corner plus size, in image pixels.
    x: num,
    y: num,
    w: num,
    h: num,
    // Flat x,y pairs, polygons only.
    points: { type: 'array', items: num }
  },
  required: ['name', 'shape']
};

const OPENING = {
  type: 'object',
  propertyOrdering: ['type', 'room', 'side', 'offset'],
  properties: {
    type: str,
    room: str,
    side: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
    offset: num
  },
  required: ['type', 'room', 'side']
};

const ITEM = {
  type: 'object',
  propertyOrdering: ['type', 'room', 'x', 'y', 'rotation'],
  properties: {
    type: str,
    room: str,
    x: num,
    y: num,
    rotation: num
  },
  required: ['type', 'room']
};

const SCALE = {
  type: 'object',
  propertyOrdering: ['source', 'pixelsPerCm', 'ax', 'ay', 'bx', 'by', 'lengthCm', 'label'],
  properties: {
    source: {
      type: 'string',
      enum: ['dimension-annotation', 'scale-bar', 'estimate', 'none']
    },
    pixelsPerCm: num,
    // A measurement actually read off the drawing: its two pixel endpoints and
    // the real length printed against it.
    ax: num,
    ay: num,
    bx: num,
    by: num,
    lengthCm: num,
    label: str
  },
  required: ['source']
};

const TRACE_SCHEMA = {
  type: 'object',
  propertyOrdering: ['message', 'confidence', 'scale', 'rooms', 'openings', 'items'],
  properties: {
    message: str,
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    scale: SCALE,
    rooms: { type: 'array', items: ROOM },
    openings: { type: 'array', items: OPENING },
    items: { type: 'array', items: ITEM }
  },
  required: ['message', 'confidence', 'rooms']
};

/**
 * Expand the flat wire format into the nested shape `src/ai/trace.js` works
 * with. Done once at the boundary so the geometry code stays readable.
 */
function expandDescription(raw) {
  if (!raw || typeof raw !== 'object') return { rooms: [] };

  const out = {
    message: typeof raw.message === 'string' ? raw.message : '',
    confidence: raw.confidence || 'medium',
    rooms: [],
    openings: [],
    items: []
  };

  const s = raw.scale;
  if (s && typeof s === 'object') {
    out.scale = { source: s.source, note: s.label ? `read "${s.label}" off the drawing` : undefined };
    if (typeof s.pixelsPerCm === 'number') out.scale.pixelsPerCm = s.pixelsPerCm;
    if (typeof s.lengthCm === 'number' &&
        [s.ax, s.ay, s.bx, s.by].every(v => typeof v === 'number')) {
      out.scale.reference = {
        a: { x: s.ax, y: s.ay },
        b: { x: s.bx, y: s.by },
        lengthCm: s.lengthCm,
        label: s.label
      };
    }
  }

  (Array.isArray(raw.rooms) ? raw.rooms : []).forEach(room => {
    if (!room || !room.name) return;
    if (room.shape === 'polygon' && Array.isArray(room.points) && room.points.length >= 6) {
      const polygon = [];
      for (let i = 0; i + 1 < room.points.length; i += 2) {
        polygon.push({ x: room.points[i], y: room.points[i + 1] });
      }
      out.rooms.push({ name: room.name, shape: 'polygon', polygon });
      return;
    }
    if ([room.x, room.y, room.w, room.h].every(v => typeof v === 'number')) {
      out.rooms.push({
        name: room.name,
        shape: 'rect',
        rect: { x: room.x, y: room.y, width: room.w, height: room.h }
      });
    }
  });

  (Array.isArray(raw.openings) ? raw.openings : []).forEach(o => {
    if (o && o.type && o.room && o.side) out.openings.push(o);
  });

  (Array.isArray(raw.items) ? raw.items : []).forEach(item => {
    if (!item || !item.type || !item.room) return;
    const entry = { type: item.type, room: item.room };
    if (typeof item.x === 'number' && typeof item.y === 'number') {
      entry.at = { x: item.x, y: item.y };
    }
    if (typeof item.rotation === 'number') entry.rotation = item.rotation;
    out.items.push(entry);
  });

  return out;
}

module.exports = {
  TRACE_SCHEMA,
  expandDescription
};
