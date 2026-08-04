'use strict';

/*
 * Per-op validation of a model-produced edit batch, against the same scene
 * digest the model was shown.
 *
 * This is the real contract — `ops-schema.js` only guarantees well-formed JSON
 * with a known `op` value. Everything that would otherwise blow up inside the
 * planner's class layer (unknown catalog types make `Catalog.factoryElement`
 * throw, unknown ids make `setIn` write garbage) is caught here first.
 *
 * Runs in both the browser (before applying) and the server (before returning),
 * so a malformed response never reaches the plan.
 */

const { OP_NAMES, PLACES, SIDES, MOVE_ROOM_MODES, MAX_OPS } = require('./ops-schema');

const SELECTED = 'selected';
const ROOM_PREFIX = 'room:';
const ROOM_AT_PREFIX = 'room@';

const isNum = v => typeof v === 'number' && isFinite(v);
const isPoint = v => v && typeof v === 'object' && isNum(v.x) && isNum(v.y);
const isDelta = v => v && typeof v === 'object' && isNum(v.dx) && isNum(v.dy);
const isRect = v =>
  v && typeof v === 'object' && isNum(v.x) && isNum(v.y) && isNum(v.width) && isNum(v.height);
const isAnchor = v =>
  v && typeof v === 'object' && typeof v.ref === 'string' && PLACES.indexOf(v.place) !== -1;
const isStr = v => typeof v === 'string' && v.length > 0;

/**
 * Build the lookup tables the validator needs from a scene digest.
 */
function indexDigest(digest) {
  const d = digest || {};
  const list = k => (Array.isArray(d[k]) ? d[k] : []);

  const rooms = new Map();
  const roomsByName = new Map();
  list('rooms').forEach(r => {
    rooms.set(r.id, r);
    const key = String(r.name || '').trim().toLowerCase();
    if (key) {
      if (roomsByName.has(key)) roomsByName.set(key, null); // ambiguous
      else roomsByName.set(key, r.id);
    }
  });

  const walls = new Map();
  list('walls').forEach(w => walls.set(w.id, w));
  const items = new Map();
  list('items').forEach(i => items.set(i.id, i));
  const openings = new Map();
  list('openings').forEach(o => openings.set(o.id, o));

  const catalog = d.catalog || {};
  const types = new Set();
  const itemTypes = new Set();
  const openingTypes = new Set();
  const wallTypes = new Set();
  const collect = (arr, set) =>
    (Array.isArray(arr) ? arr : []).forEach(e => {
      const t = typeof e === 'string' ? e : e && e.type;
      if (t) {
        set.add(t);
        types.add(t);
      }
    });
  collect(catalog.items, itemTypes);
  collect(catalog.openings, openingTypes);
  collect(catalog.walls, wallTypes);

  const selection = d.selection || {};
  const selCount =
    (selection.rooms || []).length +
    (selection.walls || []).length +
    (selection.items || []).length +
    (selection.openings || []).length;

  return {
    rooms, roomsByName, walls, items, openings,
    types, itemTypes, openingTypes, wallTypes,
    selection, selCount,
    canvas: Array.isArray(d.canvas) ? d.canvas : [3000, 2000]
  };
}

function kindOfId(id, ix) {
  if (ix.rooms.has(id)) return 'room';
  if (ix.walls.has(id)) return 'wall';
  if (ix.items.has(id)) return 'item';
  if (ix.openings.has(id)) return 'opening';
  return null;
}

/**
 * Resolve a `target` string to { kind, id } or an error string.
 * Exported so the apply engine resolves targets exactly the way validation did.
 */
function resolveTargetRef(ref, ix, expectedKind) {
  if (!isStr(ref)) return { error: 'target is missing' };

  if (ref === SELECTED) {
    if (!ix.selCount) return { error: 'nothing is selected, so "selected" cannot be resolved' };
    const order = expectedKind
      ? [expectedKind]
      : ['room', 'item', 'wall', 'opening'];
    const bucket = { room: 'rooms', item: 'items', wall: 'walls', opening: 'openings' };
    for (const kind of order) {
      const ids = ix.selection[bucket[kind]] || [];
      if (ids.length) return { kind, id: ids[0] };
    }
    return { error: `the current selection contains no ${expectedKind || 'usable element'}` };
  }

  // "room@X,Y" — whichever room encloses that point. Generated layouts use this
  // so an opening never depends on a name having been applied yet.
  if (ref.indexOf(ROOM_AT_PREFIX) === 0) {
    const parts = ref.slice(ROOM_AT_PREFIX.length).split(',');
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (!isNum(x) || !isNum(y)) return { error: `malformed point reference "${ref}"` };
    return { kind: 'room', at: { x, y } };
  }

  if (ref.toLowerCase().indexOf(ROOM_PREFIX) === 0) {
    const name = ref.slice(ROOM_PREFIX.length).trim().toLowerCase();
    if (!ix.roomsByName.has(name)) return { error: `no room named "${ref.slice(ROOM_PREFIX.length)}"` };
    const id = ix.roomsByName.get(name);
    if (id === null) return { error: `more than one room is named "${ref.slice(ROOM_PREFIX.length)}"` };
    return { kind: 'room', id };
  }

  const kind = kindOfId(ref, ix);
  if (!kind) return { error: `unknown id "${ref}" — ids must come from the scene digest` };
  if (expectedKind && kind !== expectedKind) {
    return { error: `"${ref}" is a ${kind}, but this operation needs a ${expectedKind}` };
  }
  return { kind, id: ref };
}

function checkAnchorRef(anchor, ix) {
  // "viewport" is what the user is currently looking at. It matters most on an
  // empty plan, where "scene" has no extent and anything placed relative to it
  // lands off screen.
  if (anchor.ref === 'scene' || anchor.ref === 'viewport') return null;
  const r = resolveTargetRef(anchor.ref, ix, 'room');
  return r.error ? `anchor.ref: ${r.error}` : null;
}

function inCanvas(pt, ix) {
  const pad = 10000; // generous: the canvas is a soft guide, not a hard clip
  return (
    pt.x >= -pad && pt.y >= -pad && pt.x <= ix.canvas[0] + pad && pt.y <= ix.canvas[1] + pad
  );
}

/** Any of `at` / `by` / `anchor` present? */
function hasPlacement(op) {
  return isPoint(op.at) || isDelta(op.by) || isAnchor(op.anchor);
}

function validateOne(op, ix) {
  const errs = [];
  const push = m => errs.push(m);

  if (!op || typeof op !== 'object') return ['op is not an object'];
  if (OP_NAMES.indexOf(op.op) === -1) return [`unknown op "${op.op}"`];

  // Shape checks on any field that is present at all.
  if (op.at !== undefined && !isPoint(op.at)) push('at must be {x, y} numbers');
  if (op.by !== undefined && !isDelta(op.by)) push('by must be {dx, dy} numbers');
  if (op.rect !== undefined && !isRect(op.rect)) push('rect must be {x, y, width, height} numbers');
  if (op.a !== undefined && !isPoint(op.a)) push('a must be {x, y} numbers');
  if (op.b !== undefined && !isPoint(op.b)) push('b must be {x, y} numbers');
  if (op.anchor !== undefined) {
    if (!isAnchor(op.anchor)) push(`anchor must be {ref, place} with place one of ${PLACES.join('/')}`);
    else {
      const e = checkAnchorRef(op.anchor, ix);
      if (e) push(e);
    }
  }
  if (op.side !== undefined && SIDES.indexOf(op.side) === -1) push(`side must be one of ${SIDES.join('/')}`);
  if (op.offset !== undefined && (!isNum(op.offset) || op.offset < 0 || op.offset > 1)) {
    push('offset must be a number between 0 and 1');
  }
  if (op.rotation !== undefined && !isNum(op.rotation)) push('rotation must be a number');
  if (op.distance !== undefined && !isNum(op.distance)) push('distance must be a number');
  if (op.width !== undefined && (!isNum(op.width) || op.width <= 0)) push('width must be a positive number');
  if (op.height !== undefined && (!isNum(op.height) || op.height <= 0)) push('height must be a positive number');
  if (op.mode !== undefined && MOVE_ROOM_MODES.indexOf(op.mode) === -1) {
    push(`mode must be one of ${MOVE_ROOM_MODES.join('/')}`);
  }
  if (op.at && !inCanvas(op.at, ix)) push('at is far outside the drawing canvas');
  if (op.a && !inCanvas(op.a, ix)) push('a is far outside the drawing canvas');
  if (op.b && !inCanvas(op.b, ix)) push('b is far outside the drawing canvas');
  if (errs.length) return errs;

  const needTarget = kind => {
    const r = resolveTargetRef(op.target, ix, kind);
    if (r.error) push(r.error);
    return r;
  };
  const needType = (set, label) => {
    if (!isStr(op.elementType)) return push(`elementType is required for ${op.op}`);
    if (!set.has(op.elementType)) {
      push(`"${op.elementType}" is not a ${label} in the catalog — use one of the listed types`);
    }
  };

  switch (op.op) {
    case 'create_room':
      if (!isRect(op.rect)) push('create_room requires rect {x, y, width, height}');
      else if (op.rect.width <= 1 || op.rect.height <= 1) push('create_room rect is degenerate');
      if (op.elementType !== undefined) needType(ix.wallTypes, 'wall type');
      break;

    case 'move_room': {
      needTarget('room');
      if (!hasPlacement(op)) push('move_room requires one of by, at, or anchor');
      break;
    }

    case 'resize_room': {
      needTarget('room');
      if (!isRect(op.rect) && !isNum(op.width) && !isNum(op.height)) {
        push('resize_room requires rect, or width and/or height');
      }
      break;
    }

    case 'update_room': {
      needTarget('room');
      if (!isStr(op.name) && !(isStr(op.property) && isStr(op.value))) {
        push('update_room requires name, or property and value');
      }
      break;
    }

    case 'delete_room':
      needTarget('room');
      break;

    case 'add_wall':
      if (!isPoint(op.a) || !isPoint(op.b)) push('add_wall requires endpoints a and b');
      else if (Math.abs(op.a.x - op.b.x) < 1 && Math.abs(op.a.y - op.b.y) < 1) {
        push('add_wall endpoints are the same point');
      }
      if (op.elementType !== undefined) needType(ix.wallTypes, 'wall type');
      break;

    case 'add_opening': {
      needType(ix.openingTypes, 'door or window type');
      const r = resolveTargetRef(op.target, ix);
      if (r.error) push(r.error);
      else if (r.kind === 'room') {
        if (op.side === undefined) push('add_opening on a room requires side');
      } else if (r.kind !== 'wall') {
        push('add_opening target must be a wall id or a room (with side)');
      }
      break;
    }

    case 'add_item':
      needType(ix.itemTypes, 'furniture type');
      if (!isPoint(op.at) && !isAnchor(op.anchor)) push('add_item requires at or anchor');
      break;

    case 'move': {
      const refs = Array.isArray(op.targets) && op.targets.length ? op.targets : [op.target];
      refs.forEach(ref => {
        const r = resolveTargetRef(ref, ix);
        if (r.error) push(r.error);
        else if (r.kind === 'opening') push('move an opening with move_opening semantics: use offset, not a position');
      });
      if (!hasPlacement(op)) push('move requires one of by, at, or anchor');
      break;
    }

    case 'rotate':
      needTarget('item');
      if (!isNum(op.rotation)) push('rotate requires rotation in degrees');
      break;

    case 'resize_wall': {
      needTarget('wall');
      const hasEnds = isPoint(op.a) && isPoint(op.b);
      if (!hasEnds && !(isNum(op.distance) && op.distance > 0)) {
        push('resize_wall requires both a and b, or a positive distance');
      }
      break;
    }

    case 'delete': {
      const refs = Array.isArray(op.targets) && op.targets.length ? op.targets : [op.target];
      if (!refs.length || refs.every(r => r === undefined)) push('delete requires target or targets');
      refs.forEach(ref => {
        const r = resolveTargetRef(ref, ix);
        if (r.error) push(r.error);
      });
      break;
    }

    case 'name_room':
      if (!isPoint(op.at)) push('name_room requires at {x, y}');
      if (!isStr(op.name)) push('name_room requires name');
      break;

    case 'duplicate':
      needTarget('item');
      if (!isPoint(op.at) && !isDelta(op.by)) push('duplicate requires at or by');
      break;

    default:
      push(`unhandled op "${op.op}"`);
  }

  return errs;
}

/**
 * @param {Array} ops
 * @param {Object} digest scene digest the ops were generated against
 * @returns {{ok: boolean, errors: Array<{index: number, op: string, message: string}>}}
 */
function validateOps(ops, digest) {
  const errors = [];

  if (!Array.isArray(ops)) {
    return { ok: false, errors: [{ index: -1, op: null, message: 'ops must be an array' }] };
  }
  if (ops.length > MAX_OPS) {
    return {
      ok: false,
      errors: [{ index: -1, op: null, message: `too many ops (${ops.length} > ${MAX_OPS})` }]
    };
  }

  const ix = indexDigest(digest);

  ops.forEach((op, index) => {
    validateOne(op, ix).forEach(message => {
      errors.push({ index, op: op && op.op, message });
    });
  });

  return { ok: errors.length === 0, errors };
}

module.exports = {
  ROOM_AT_PREFIX,
  validateOps,
  indexDigest,
  resolveTargetRef,
  SELECTED,
  ROOM_PREFIX
};
