import { Layer, Line, Hole, Item, Area, Vertex } from '../class/export';
import * as GeometryUtils from '../utils/geometry';
import { Map as IMap } from 'immutable';

import { validateOps, indexDigest, resolveTargetRef } from '../../shared/validate-ops';
import { MAX_OPS } from '../../shared/ops-schema';
import { buildDigest, wallsOfRoom, areaPolygon, itemFootprint } from './digest';
import { translateRoom, snapshotAreas, preserveAreaIdentity, bboxOfPolygon } from './room-ops';
import {
  anchorReferenceBBox,
  resolveAnchorPoint,
  resolvePlacementDelta,
  resolveItemPlacement
} from './resolve';

/**
 * Merges a batch of model-produced edit operations into an existing plan.
 *
 * Pure: takes and returns the react-planner `State` record, pushes no history
 * (the reducer does that once, so one prompt collapses into one undo step) and
 * touches neither selection nor mode.
 *
 * Default semantics are ATOMIC. Geometry edits interact — a batch that moves a
 * room and then fails to add its door leaves a plan the user did not ask for
 * and cannot describe. Immutable state makes the rollback free: return the
 * input. `best_effort` is available for when partial progress is preferable.
 */

const DEFAULT_WALL_TYPE = 'wall';
const DEFAULT_THICKNESS = 20;

const ok = (index, op, message, extra) =>
  Object.assign({ index, op: op && op.op, status: 'ok', message }, extra);
const bad = (index, op, message) => ({ index, op: op && op.op, status: 'error', message });

/* ------------------------------------------------------------------ *
 * small state-level helpers
 * ------------------------------------------------------------------ */

const layerOf = (state, layerID) => state.getIn(['scene', 'layers', layerID]);

function wallThickness(line) {
  const t = line && line.getIn(['properties', 'thickness', 'length']);
  return typeof t === 'number' ? t : DEFAULT_THICKNESS;
}

function roomBBox(layer, area) {
  return bboxOfPolygon(areaPolygon(layer, area));
}

/**
 * The smallest detected area containing a point, or null.
 *
 * Falls back to a bounding-box test when no polygon strictly encloses the
 * point. `ContainsPoint` is a strict ray cast, so a point that lands exactly on
 * an edge — which happens to a room centre whenever a wall passes through it —
 * reads as outside. Without the fallback, generated layouts intermittently lost
 * the odd door or window for no visible reason.
 */
function areaContaining(state, layerID, x, y) {
  const layer = layerOf(state, layerID);
  if (!layer) return null;

  let found = null;
  let foundSize = Infinity;
  let loose = null;
  let looseSize = Infinity;

  layer.areas.forEach(area => {
    const polygon = areaPolygon(layer, area);
    if (polygon.length < 3) return;

    const b = bboxOfPolygon(polygon);
    const size = (b[2] - b[0]) * (b[3] - b[1]);

    const flat = [];
    polygon.forEach(([px, py]) => flat.push(px, py));

    if (GeometryUtils.ContainsPoint(flat, x, y)) {
      if (size < foundSize) {
        foundSize = size;
        found = area.id;
      }
      return;
    }

    if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && size < looseSize) {
      looseSize = size;
      loose = area.id;
    }
  });

  return found || loose;
}


/**
 * Apply recorded room names to whichever areas now enclose their points.
 *
 * Run after every topology change, not only at the end: a later operation may
 * target a room BY NAME ("add a door to room:Unit 3 Bedroom 3"), and that only
 * resolves once the name has actually landed on the area.
 */
function flushNames(state, layerID, pending) {
  let next = state;
  const claimed = new Set();

  pending.forEach(({ x, y, name }) => {
    const areaID = areaContaining(next, layerID, x, y);
    if (!areaID || claimed.has(areaID)) return;
    claimed.add(areaID);
    next = next.setIn(['scene', 'layers', layerID, 'areas', areaID, 'name'], name);
  });

  return next;
}

/**
 * Which wall of a room faces a compass direction.
 *
 * Furthest-midpoint alone is not enough: shared walls get split at every
 * intersection, so a room's north side is often several segments and the
 * extreme one can be a 15 cm stub with no room for a door. Take everything on
 * that side, then prefer the LONGEST of them.
 */
function wallOnSide(layer, area, side) {
  const axis = side === 'north' || side === 'south' ? 'y' : 'x';
  const sign = side === 'north' || side === 'east' ? 1 : -1;
  const SIDE_TOLERANCE = 2;

  const candidates = [];
  let extreme = -Infinity;

  wallsOfRoom(layer, area).forEach(lineID => {
    const line = layer.lines.get(lineID);
    if (!line) return;
    const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
    if (!a || !b) return;

    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const score = sign * mid[axis];
    const length = GeometryUtils.pointsDistance(a.x, a.y, b.x, b.y);
    candidates.push({ line, score, length });
    if (score > extreme) extreme = score;
  });

  const onThatSide = candidates.filter(c => c.score >= extreme - SIDE_TOLERANCE);
  if (!onThatSide.length) return null;

  onThatSide.sort((p, q) => q.length - p.length);
  return onThatSide[0].line;
}

/**
 * Hole offsets are a *fraction* of wall length, so any op that changes a wall's
 * length slides its doors and windows. Capture absolute positions first and
 * restore them afterwards.
 */
function captureHoleOffsets(state, layerID, lineIDs) {
  const layer = layerOf(state, layerID);
  const captured = [];

  lineIDs.forEach(lineID => {
    const line = layer.lines.get(lineID);
    if (!line) return;
    const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
    if (!a || !b) return;
    const length = GeometryUtils.pointsDistance(a.x, a.y, b.x, b.y);

    line.holes.forEach(holeID => {
      const hole = layer.holes.get(holeID);
      if (hole) captured.push({ holeID, lineID, distance: hole.offset * length });
    });
  });

  return captured;
}

function restoreHoleOffsets(state, layerID, captured) {
  let next = state;

  captured.forEach(({ holeID, lineID, distance }) => {
    const layer = layerOf(next, layerID);
    const line = layer.lines.get(lineID);
    const hole = layer.holes.get(holeID);
    if (!line || !hole) return;

    const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
    if (!a || !b) return;
    const length = GeometryUtils.pointsDistance(a.x, a.y, b.x, b.y);
    if (length <= 0) return;

    const width = hole.getIn(['properties', 'width', 'length']) || 0;
    const half = width / 2 / length;
    const offset = Math.min(Math.max(distance / length, half), 1 - half);

    next = next.setIn(['scene', 'layers', layerID, 'holes', holeID, 'offset'], offset);
  });

  return next;
}

function sceneBoundsBBox(state, layerID, digest) {
  const layer = layerOf(state, layerID);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

  layer.vertices.forEach(v => {
    if (v.x < minX) minX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.x > maxX) maxX = v.x;
    if (v.y > maxY) maxY = v.y;
  });

  if (!isFinite(minX)) return [0, 0, digest.canvas[0], digest.canvas[1]];
  return [minX, minY, maxX, maxY];
}

/** Resolve an anchor's reference box against live state, not a stale digest. */
function anchorBBox(state, layerID, anchor, digest, ix) {
  if (anchor.ref === 'scene') return { bbox: sceneBoundsBBox(state, layerID, digest) };

  // What the user is actually looking at. On an empty plan this is the only
  // reference that puts new geometry somewhere visible.
  if (anchor.ref === 'viewport') {
    const v = digest.viewport;
    if (v) return { bbox: [v.minX, v.minY, v.maxX, v.maxY] };
    return { bbox: sceneBoundsBBox(state, layerID, digest) };
  }

  const resolved = resolveTargetRef(anchor.ref, ix, 'room');
  if (resolved.error) return { error: `anchor.ref: ${resolved.error}` };

  const layer = layerOf(state, layerID);
  const area = layer.areas.get(resolved.id);
  if (!area) return { error: `anchor.ref: room ${resolved.id} no longer exists` };
  return { bbox: roomBBox(layer, area), areaID: resolved.id };
}

/**
 * A room reference that survives area regeneration.
 *
 * Area ids change whenever topology changes, so op #5's target may name an id
 * that op #2 destroyed. Matching first on the vertex-ID set and falling back to
 * centroid containment re-finds the same room either way.
 */
function rebindRoom(state, layerID, handle) {
  const layer = layerOf(state, layerID);
  if (!layer) return null;

  if (layer.areas.has(handle.id)) return handle.id;

  let match = null;
  layer.areas.forEach(area => {
    if (match) return;
    if (area.vertices.size === handle.vertexIds.length &&
        area.vertices.every(v => handle.vertexIds.indexOf(v) !== -1)) {
      match = area.id;
    }
  });
  if (match) return match;

  layer.areas.forEach(area => {
    if (match) return;
    const flat = [];
    area.vertices.forEach(vid => {
      const v = layer.vertices.get(vid);
      if (v) flat.push(v.x, v.y);
    });
    if (flat.length >= 6 && GeometryUtils.ContainsPoint(flat, handle.centroid.x, handle.centroid.y)) {
      match = area.id;
    }
  });

  return match;
}

function makeRoomHandle(state, layerID, areaID) {
  const layer = layerOf(state, layerID);
  const area = layer && layer.areas.get(areaID);
  if (!area) return null;

  const polygon = areaPolygon(layer, area);
  return {
    id: areaID,
    vertexIds: area.vertices.toArray(),
    centroid: polygon.length
      ? {
        x: polygon.reduce((s, p) => s + p[0], 0) / polygon.length,
        y: polygon.reduce((s, p) => s + p[1], 0) / polygon.length
      }
      : { x: 0, y: 0 }
  };
}

/** Element kind for a bare id, read from live state. */
function kindOf(state, layerID, id) {
  const layer = layerOf(state, layerID);
  if (!layer) return null;
  if (layer.areas.has(id)) return 'room';
  if (layer.lines.has(id)) return 'wall';
  if (layer.items.has(id)) return 'item';
  if (layer.holes.has(id)) return 'opening';
  return null;
}

/* ------------------------------------------------------------------ *
 * individual operations
 * ------------------------------------------------------------------ */

function opCreateRoom(ctx, op) {
  const { layerID } = ctx;
  const { x, y, width, height } = op.rect;
  const type = op.elementType || DEFAULT_WALL_TYPE;

  const corners = [
    [x, y], [x + width, y], [x + width, y + height], [x, y + height]
  ];

  let next = ctx.state;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = corners[i];
    const [x1, y1] = corners[(i + 1) % 4];
    // createAvoidingIntersections (not create) so the new room merges cleanly
    // with any wall it touches, exactly as hand-drawing would.
    next = Line.createAvoidingIntersections(next, layerID, type, x0, y0, x1, y1).updatedState;
  }
  next = Layer.detectAndUpdateAreas(next, layerID).updatedState;

  const cx = x + width / 2;
  const cy = y + height / 2;
  const created = areaContaining(next, layerID, cx, cy);

  /*
   * Naming is deferred rather than applied here.
   *
   * Naming at creation time looks right and is wrong for any batch that builds
   * adjacent rooms: creating a kitchen names the whole open region east of it,
   * and creating the living room next door then SPLITS that region, leaving one
   * half holding the kitchen's name and the other anonymous. Recording the
   * centre and naming once the geometry has settled is correct regardless of
   * order — see the final pass in applyOps.
   */
  return {
    state: next,
    topology: true,
    nameAt: op.name ? { x: cx, y: cy, name: op.name } : undefined,
    message: created
      ? `Created ${op.name ? `"${op.name}"` : 'a room'} ${Math.round(width)}×${Math.round(height)}cm.`
      : `Drew four walls, but no enclosed room was detected — check they connect.`
  };
}

function opMoveRoom(ctx, op) {
  const { layerID, digest, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'room');
  if (resolved.error) return { error: resolved.error };

  const handle = makeRoomHandle(ctx.state, layerID, resolved.id);
  if (!handle) return { error: `room ${resolved.id} no longer exists` };

  const layer = layerOf(ctx.state, layerID);
  const area = layer.areas.get(handle.id);
  const currentBBox = roomBBox(layer, area);

  let dx;
  let dy;

  if (op.by) {
    dx = op.by.dx;
    dy = op.by.dy;
  } else if (op.at) {
    const centre = { x: (currentBBox[0] + currentBBox[2]) / 2, y: (currentBBox[1] + currentBBox[3]) / 2 };
    dx = op.at.x - centre.x;
    dy = op.at.y - centre.y;
  } else {
    const ref = anchorBBox(ctx.state, layerID, op.anchor, digest, ix);
    if (ref.error) return { error: ref.error };
    const delta = resolvePlacementDelta(op.anchor, ref.bbox, currentBBox);
    dx = delta.dx;
    dy = delta.dy;
  }

  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
    return { state: ctx.state, message: 'The room is already where it needs to be.' };
  }

  const result = translateRoom(ctx.state, layerID, handle.id, dx, dy, op.mode || 'auto');
  if (result.error) return { error: result.error };

  const label = area.name ? `"${area.name}"` : 'the room';
  const how = result.moved.walls ? 'walls and furniture' : 'furniture';
  return {
    state: result.updatedState,
    message:
      `Moved ${label} (${how}) by ${Math.round(dx)}, ${Math.round(dy)}cm.` +
      (result.warning ? ` ${result.warning}` : '')
  };
}

function opResizeRoom(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'room');
  if (resolved.error) return { error: resolved.error };

  const layer = layerOf(ctx.state, layerID);
  const area = layer.areas.get(resolved.id);
  if (!area) return { error: `room ${resolved.id} no longer exists` };
  if (area.vertices.size !== 4) {
    return { error: 'only rectangular rooms can be resized; redraw the walls instead' };
  }

  const current = roomBBox(layer, area);
  const anchorPlace = (op.anchor && op.anchor.place) || 'sw';

  let target;
  if (op.rect) {
    target = [op.rect.x, op.rect.y, op.rect.x + op.rect.width, op.rect.y + op.rect.height];
  } else {
    const w = typeof op.width === 'number' ? op.width : current[2] - current[0];
    const h = typeof op.height === 'number' ? op.height : current[3] - current[1];
    // Grow away from the fixed corner named by the anchor (south-west default).
    const keepWest = anchorPlace.indexOf('w') !== -1 || anchorPlace === 'n' || anchorPlace === 's' || anchorPlace === 'center';
    const keepSouth = anchorPlace.indexOf('s') !== -1 || anchorPlace === 'e' || anchorPlace === 'w' || anchorPlace === 'center';
    const minX = keepWest ? current[0] : current[2] - w;
    const minY = keepSouth ? current[1] : current[3] - h;
    target = [minX, minY, minX + w, minY + h];
  }

  if (target[2] - target[0] < 10 || target[3] - target[1] < 10) {
    return { error: 'the requested size is too small' };
  }

  const wallIDs = wallsOfRoom(layer, area);
  const captured = captureHoleOffsets(ctx.state, layerID, wallIDs);

  // Map each existing vertex to the nearest new corner: preserving vertex ids
  // is what preserves the room's identity through detectAndUpdateAreas.
  const newCorners = [
    { x: target[0], y: target[1] }, { x: target[2], y: target[1] },
    { x: target[2], y: target[3] }, { x: target[0], y: target[3] }
  ];
  const used = new Set();
  let next = ctx.state;

  area.vertices.forEach(vid => {
    const v = layerOf(next, layerID).vertices.get(vid);
    if (!v) return;
    let bestIndex = -1;
    let bestDist = Infinity;
    newCorners.forEach((c, i) => {
      if (used.has(i)) return;
      const d = GeometryUtils.pointsDistance(v.x, v.y, c.x, c.y);
      if (d < bestDist) {
        bestDist = d;
        bestIndex = i;
      }
    });
    if (bestIndex === -1) return;
    used.add(bestIndex);
    const c = newCorners[bestIndex];
    next = Vertex.setAttributes(next, layerID, vid, new IMap({ x: c.x, y: c.y })).updatedState;
  });

  next = restoreHoleOffsets(next, layerID, captured);
  next = Layer.detectAndUpdateAreas(next, layerID).updatedState;

  return {
    state: next,
    message: `Resized ${area.name ? `"${area.name}"` : 'the room'} to ` +
      `${Math.round(target[2] - target[0])}×${Math.round(target[3] - target[1])}cm.`
  };
}

function opUpdateRoom(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'room');
  if (resolved.error) return { error: resolved.error };

  const layer = layerOf(ctx.state, layerID);
  const area = layer.areas.get(resolved.id);
  if (!area) return { error: `room ${resolved.id} no longer exists` };

  if (op.name) {
    // Area.setAttributes is a no-op stub upstream, so name is set directly.
    return {
      state: ctx.state.setIn(['scene', 'layers', layerID, 'areas', resolved.id, 'name'], op.name),
      message: `Renamed the room to "${op.name}".`
    };
  }

  if (!area.properties.has(op.property)) {
    const known = area.properties.keySeq().toArray().join(', ');
    return { error: `rooms have no "${op.property}" property (available: ${known || 'none'})` };
  }

  const next = Area.updateJsProperties(
    ctx.state, layerID, resolved.id, { [op.property]: op.value }
  ).updatedState;

  return { state: next, message: `Set ${op.property} on ${area.name || 'the room'}.` };
}

function opDeleteRoom(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'room');
  if (resolved.error) return { error: resolved.error };

  const layer = layerOf(ctx.state, layerID);
  const area = layer.areas.get(resolved.id);
  if (!area) return { error: `room ${resolved.id} no longer exists` };

  const label = area.name || 'the room';
  const wallIDs = wallsOfRoom(layer, area);
  const withItems = op.value === 'withItems';
  const itemIDs = withItems ? [] : null;

  let next = ctx.state;

  if (withItems) {
    const flat = [];
    areaPolygon(layer, area).forEach(([x, y]) => flat.push(x, y));
    layer.items.forEach(item => {
      if (GeometryUtils.ContainsPoint(flat, item.x, item.y)) {
        next = Item.remove(next, layerID, item.id).updatedState;
      }
    });
  }

  wallIDs.forEach(lineID => {
    if (layerOf(next, layerID).lines.has(lineID)) {
      next = Line.remove(next, layerID, lineID).updatedState;
    }
  });

  next = Layer.removeZeroLengthLines(next, layerID).updatedState;
  next = Layer.detectAndUpdateAreas(next, layerID).updatedState;

  return {
    state: next,
    topology: true,
    message: `Deleted ${label}${withItems ? ' and its furniture' : ''} (${wallIDs.length} walls).`
  };
}

function opAddWall(ctx, op) {
  const { layerID } = ctx;
  const type = op.elementType || DEFAULT_WALL_TYPE;

  let next = Line.createAvoidingIntersections(
    ctx.state, layerID, type, op.a.x, op.a.y, op.b.x, op.b.y
  ).updatedState;

  if (typeof op.width === 'number') {
    const before = new Set(layerOf(ctx.state, layerID).lines.keySeq().toArray());
    layerOf(next, layerID).lines.forEach(line => {
      if (!before.has(line.id)) {
        next = Line.updateJsProperties(
          next, layerID, line.id, { thickness: { length: op.width, unit: 'cm' } }
        ).updatedState;
      }
    });
  }

  next = Layer.detectAndUpdateAreas(next, layerID).updatedState;

  const length = GeometryUtils.pointsDistance(op.a.x, op.a.y, op.b.x, op.b.y);
  return { state: next, topology: true, message: `Added a ${Math.round(length)}cm wall.` };
}

function opAddOpening(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix);
  if (resolved.error) return { error: resolved.error };

  const layer = layerOf(ctx.state, layerID);
  let line;

  if (resolved.kind === 'room') {
    // A "room@x,y" reference resolves against live geometry, so it works even
    // before names have been applied.
    const areaID = resolved.at
      ? areaContaining(ctx.state, layerID, resolved.at.x, resolved.at.y)
      : resolved.id;
    if (!areaID) {
      return { error: `no room encloses ${Math.round(resolved.at.x)}, ${Math.round(resolved.at.y)}` };
    }
    const area = layer.areas.get(areaID);
    if (!area) return { error: `room ${areaID} no longer exists` };
    line = wallOnSide(layer, area, op.side);
    if (!line) return { error: `could not find the ${op.side} wall of that room` };
  } else {
    line = layer.lines.get(resolved.id);
    if (!line) return { error: `wall ${resolved.id} no longer exists` };
  }

  const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
  const length = GeometryUtils.pointsDistance(a.x, a.y, b.x, b.y);

  const catalogWidth = ctx.state.getIn(
    ['catalog', 'elements', op.elementType, 'properties', 'width', 'defaultValue', 'length']
  );
  const width = typeof catalogWidth === 'number' ? catalogWidth : 80;

  if (width >= length) {
    return {
      error: `a ${op.elementType} is ${width}cm wide but that wall is only ${Math.round(length)}cm long`
    };
  }

  // Same clamping Hole.updateDrawingHole applies for mouse placement.
  const half = width / 2 / length;
  let offset = typeof op.offset === 'number' ? op.offset
    : typeof op.distance === 'number' ? op.distance / length
      : 0.5;
  offset = Math.min(Math.max(offset, half), 1 - half);

  const next = Hole.create(ctx.state, layerID, op.elementType, line.id, offset).updatedState;

  return { state: next, message: `Added a ${op.elementType} to the wall.` };
}

function opAddItem(ctx, op) {
  const { layerID, digest, ix } = ctx;
  const footprint = itemFootprint(ctx.state.get('catalog'), op.elementType);

  let x;
  let y;
  let rotation = typeof op.rotation === 'number' ? op.rotation : 0;

  if (op.at) {
    x = op.at.x;
    y = op.at.y;
  } else {
    const ref = anchorBBox(ctx.state, layerID, op.anchor, digest, ix);
    if (ref.error) return { error: ref.error };

    let thickness = DEFAULT_THICKNESS;
    if (ref.areaID) {
      const layer = layerOf(ctx.state, layerID);
      const area = layer.areas.get(ref.areaID);
      const firstWall = area && layer.lines.get(wallsOfRoom(layer, area)[0]);
      thickness = wallThickness(firstWall);
    }

    const placed = resolveItemPlacement(op.anchor, ref.bbox, footprint, thickness);
    x = placed.x;
    y = placed.y;
    if (typeof op.rotation !== 'number') rotation = placed.rotation;
  }

  const result = Item.create(
    ctx.state, layerID, op.elementType, x, y, footprint.width, footprint.depth, rotation
  );

  return {
    state: result.updatedState,
    ids: [result.item.id],
    message: `Placed a ${op.elementType} at ${Math.round(x)}, ${Math.round(y)}.`
  };
}

function opMove(ctx, op) {
  const { layerID, digest, ix } = ctx;
  const refs = Array.isArray(op.targets) && op.targets.length ? op.targets : [op.target];

  let next = ctx.state;
  const moved = [];

  for (const ref of refs) {
    const resolved = resolveTargetRef(ref, ix);
    if (resolved.error) return { error: resolved.error };

    const kind = kindOf(next, layerID, resolved.id) || resolved.kind;

    if (kind === 'room') {
      const roomOp = Object.assign({}, op, { target: resolved.id });
      const r = opMoveRoom(Object.assign({}, ctx, { state: next }), roomOp);
      if (r.error) return r;
      next = r.state;
      moved.push('room');
      continue;
    }

    if (kind === 'wall') {
      const line = layerOf(next, layerID).lines.get(resolved.id);
      if (!line) return { error: `wall ${resolved.id} no longer exists` };
      if (!op.by) return { error: 'moving a wall needs an explicit by:{dx,dy}' };
      line.vertices.forEach(vid => {
        const v = layerOf(next, layerID).vertices.get(vid);
        if (!v) return;
        next = Vertex.setAttributes(
          next, layerID, vid, new IMap({ x: v.x + op.by.dx, y: v.y + op.by.dy })
        ).updatedState;
      });
      next = Layer.detectAndUpdateAreas(next, layerID).updatedState;
      moved.push('wall');
      continue;
    }

    if (kind !== 'item') return { error: `cannot move a ${kind || 'unknown element'}` };

    const item = layerOf(next, layerID).items.get(resolved.id);
    if (!item) return { error: `item ${resolved.id} no longer exists` };

    let x;
    let y;
    let rotation = item.rotation;

    if (op.at) {
      x = op.at.x;
      y = op.at.y;
    } else if (op.by) {
      x = item.x + op.by.dx;
      y = item.y + op.by.dy;
    } else {
      const refBox = anchorBBox(next, layerID, op.anchor, digest, ix);
      if (refBox.error) return { error: refBox.error };
      const footprint = itemFootprint(next.get('catalog'), item.type);

      let thickness = DEFAULT_THICKNESS;
      if (refBox.areaID) {
        const layer = layerOf(next, layerID);
        const area = layer.areas.get(refBox.areaID);
        const firstWall = area && layer.lines.get(wallsOfRoom(layer, area)[0]);
        thickness = wallThickness(firstWall);
      }

      const placed = resolveItemPlacement(op.anchor, refBox.bbox, footprint, thickness);
      x = placed.x;
      y = placed.y;
      rotation = placed.rotation;
    }

    next = Item.setJsAttributes(next, layerID, resolved.id, { x, y, rotation }).updatedState;
    moved.push('item');
  }

  return { state: next, message: `Moved ${moved.length} ${moved.length === 1 ? 'element' : 'elements'}.` };
}

function opRotate(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'item');
  if (resolved.error) return { error: resolved.error };

  const item = layerOf(ctx.state, layerID).items.get(resolved.id);
  if (!item) return { error: `item ${resolved.id} no longer exists` };

  const rotation = op.property === 'relative' ? (item.rotation || 0) + op.rotation : op.rotation;
  const next = Item.setJsAttributes(ctx.state, layerID, resolved.id, { rotation }).updatedState;

  return { state: next, message: `Rotated ${item.name || item.type} to ${Math.round(rotation)}°.` };
}

function opResizeWall(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'wall');
  if (resolved.error) return { error: resolved.error };

  const layer = layerOf(ctx.state, layerID);
  const line = layer.lines.get(resolved.id);
  if (!line) return { error: `wall ${resolved.id} no longer exists` };

  const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
  const captured = captureHoleOffsets(ctx.state, layerID, [resolved.id]);

  let x0 = a.x, y0 = a.y, x1 = b.x, y1 = b.y;

  if (op.a && op.b) {
    x0 = op.a.x; y0 = op.a.y; x1 = op.b.x; y1 = op.b.y;
  } else {
    // Keep the first endpoint, extend along the existing direction.
    const end = GeometryUtils.extendLine(a.x, a.y, b.x, b.y, op.distance);
    x1 = end.x;
    y1 = end.y;
  }

  let next = Line.setVerticesCoords(ctx.state, layerID, resolved.id, x0, y0, x1, y1).updatedState;
  next = restoreHoleOffsets(next, layerID, captured);
  next = Layer.detectAndUpdateAreas(next, layerID).updatedState;

  const length = GeometryUtils.pointsDistance(x0, y0, x1, y1);
  return { state: next, topology: true, message: `Wall is now ${Math.round(length)}cm long.` };
}

function opDelete(ctx, op) {
  const { layerID, ix } = ctx;
  const refs = Array.isArray(op.targets) && op.targets.length ? op.targets : [op.target];

  let next = ctx.state;
  let topology = false;
  let count = 0;

  for (const ref of refs) {
    const resolved = resolveTargetRef(ref, ix);
    if (resolved.error) return { error: resolved.error };

    const kind = kindOf(next, layerID, resolved.id) || resolved.kind;

    switch (kind) {
      case 'item':
        next = Item.remove(next, layerID, resolved.id).updatedState;
        break;
      case 'opening':
        next = Hole.remove(next, layerID, resolved.id).updatedState;
        break;
      case 'wall':
        next = Line.remove(next, layerID, resolved.id).updatedState;
        topology = true;
        break;
      case 'room': {
        const r = opDeleteRoom(Object.assign({}, ctx, { state: next }), { target: resolved.id });
        if (r.error) return r;
        next = r.state;
        topology = true;
        break;
      }
      default:
        return { error: `nothing to delete for "${ref}"` };
    }
    count++;
  }

  if (topology) {
    next = Layer.removeZeroLengthLines(next, layerID).updatedState;
    next = Layer.detectAndUpdateAreas(next, layerID).updatedState;
  }

  return { state: next, topology, message: `Deleted ${count} ${count === 1 ? 'element' : 'elements'}.` };
}

function opDuplicate(ctx, op) {
  const { layerID, ix } = ctx;
  const resolved = resolveTargetRef(op.target, ix, 'item');
  if (resolved.error) return { error: resolved.error };

  const item = layerOf(ctx.state, layerID).items.get(resolved.id);
  if (!item) return { error: `item ${resolved.id} no longer exists` };

  const x = op.at ? op.at.x : item.x + op.by.dx;
  const y = op.at ? op.at.y : item.y + op.by.dy;
  const footprint = itemFootprint(ctx.state.get('catalog'), item.type);

  const created = Item.create(
    ctx.state, layerID, item.type, x, y, footprint.width, footprint.depth, item.rotation
  );

  // Carry across any properties the user had customised on the original.
  const next = Item.setProperties(
    created.updatedState, layerID, created.item.id, item.properties
  ).updatedState;

  return { state: next, ids: [created.item.id], message: `Duplicated ${item.name || item.type}.` };
}


function opNameRoom(ctx, op) {
  const { layerID } = ctx;
  const areaID = areaContaining(ctx.state, layerID, op.at.x, op.at.y);

  /*
   * Deliberately does not fail when no area encloses the point yet. The final
   * naming pass in applyOps is authoritative, and it runs after the last
   * `detectAndUpdateAreas` — so a room whose enclosing walls are completed by a
   * later operation still gets its name. Erroring here instead threw away the
   * name of any room finished late in a batch.
   */
  const next = areaID
    ? ctx.state.setIn(['scene', 'layers', layerID, 'areas', areaID, 'name'], op.name)
    : ctx.state;

  return {
    state: next,
    nameAt: { x: op.at.x, y: op.at.y, name: op.name },
    message: `Named "${op.name}".`
  };
}

const HANDLERS = {
  create_room: opCreateRoom,
  move_room: opMoveRoom,
  resize_room: opResizeRoom,
  update_room: opUpdateRoom,
  delete_room: opDeleteRoom,
  add_wall: opAddWall,
  add_opening: opAddOpening,
  add_item: opAddItem,
  move: opMove,
  rotate: opRotate,
  resize_wall: opResizeWall,
  delete: opDelete,
  duplicate: opDuplicate,
  name_room: opNameRoom
};

/* ------------------------------------------------------------------ *
 * public entry point
 * ------------------------------------------------------------------ */

/**
 * @param {Object} state react-planner State record
 * @param {Array}  ops   operations from the model
 * @param {Object} [options] { mode: 'atomic'|'best_effort', layerID, digest }
 * @returns {{state, results: Array, ok: boolean, carried: Array}}
 */
export function applyOps(state, ops, options = {}) {
  const mode = options.mode || 'atomic';
  const layerID = options.layerID || state.getIn(['scene', 'selectedLayer']);

  if (!Array.isArray(ops) || ops.length === 0) {
    return { state, results: [], ok: true, carried: [] };
  }

  /*
   * The chat path stays capped at MAX_OPS (25) — that cap is one of the things
   * stopping the model from emitting a whole plan through conversation.
   * Tracing a blueprint legitimately needs far more, so it passes its own
   * ceiling. Everything else is unchanged: each op is still validated
   * individually, still applied through the class layer, still one undo step.
   */
  const maxOps = options.maxOps || MAX_OPS;
  if (ops.length > maxOps) {
    return {
      state,
      results: [bad(-1, null, `too many operations (${ops.length} > ${maxOps})`)],
      ok: false,
      carried: []
    };
  }

  // Per-op validation happens inside the loop, against the digest as it stands
  // when that op runs. Validating the whole batch up front would make batches
  // uncomposable: "add a table to the Office" would be rejected for naming a
  // room the previous op had just created. Atomicity does not depend on
  // pre-flight checks — rolling back is just returning the input state.
  let digest = options.digest || buildDigest(state, { layerID });

  let snapshot = snapshotAreas(state, layerID);
  let current = state;
  let ix = indexDigest(digest);
  const results = [];
  const carried = [];
  const pendingNames = [];
  let failed = false;

  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];

    const check = validateOps([op], digest);
    if (!check.ok) {
      results.push(bad(index, op, check.errors.map(e => e.message).join('; ')));
      failed = true;
      if (mode === 'atomic') break;
      continue;
    }

    const handler = HANDLERS[op.op];
    if (!handler) {
      results.push(bad(index, op, `no handler for "${op.op}"`));
      failed = true;
      continue;
    }

    // Names are cheap to re-apply and a stale one breaks any op that targets a
    // room by name, so refresh them before each operation rather than only
    // after topology changes.
    if (pendingNames.length) current = flushNames(current, layerID, pendingNames);

    let outcome;
    try {
      // Class-layer statics throw freely; a thrown op must not take the process
      // down, only the batch.
      outcome = handler({ state: current, layerID, digest, ix }, op);
    } catch (e) {
      outcome = { error: e && e.message ? e.message : String(e) };
    }

    if (outcome.error) {
      results.push(bad(index, op, outcome.error));
      failed = true;
      if (mode === 'atomic') break;
      continue;
    }

    current = outcome.state;
    if (outcome.nameAt) pendingNames.push(outcome.nameAt);
    results.push(ok(index, op, outcome.message, outcome.ids ? { ids: outcome.ids } : undefined));

    // Topology changed: area records were regenerated, so room names have to be
    // carried onto the replacements before anything else refers to them.
    if (outcome.topology) {
      const preserved = preserveAreaIdentity(current, layerID, snapshot);
      current = preserved.updatedState;
      preserved.carried.forEach(c => {
        if (!carried.some(x => x.to === c.to)) carried.push(c);
      });

      // Re-apply names first: a regeneration strips them, and the next op may
      // well refer to one of these rooms by name.
      current = flushNames(current, layerID, pendingNames);

      // Re-snapshot, or names created earlier in this batch are invisible to
      // later ops and get wiped by the next regeneration. That only shows up in
      // long batches — laying out a floor left most of its rooms unnamed.
      snapshot = snapshotAreas(current, layerID);
    }

    // Refresh after every op, not just topology ones: the next op may well
    // target something this one created.
    if (index < ops.length - 1) {
      // Flush before rebuilding, so the digest the next op validates against
      // already knows about every room named so far.
      if (pendingNames.length) current = flushNames(current, layerID, pendingNames);
      digest = buildDigest(current, { layerID });
      ix = indexDigest(digest);
    }
  }

  // Ops after an atomic failure never ran — say so rather than leaving gaps.
  if (failed && mode === 'atomic') {
    for (let i = results.length; i < ops.length; i++) {
      results.push({
        index: i,
        op: ops[i] && ops[i].op,
        status: 'skipped',
        message: 'not applied — an earlier operation failed'
      });
    }
  }

  if (failed && mode === 'atomic') {
    return { state, results, ok: false, carried: [] };
  }

  // Final tidy-up.
  current = Layer.removeZeroLengthLines(current, layerID).updatedState;
  current = Layer.detectAndUpdateAreas(current, layerID).updatedState;
  const finalPreserve = preserveAreaIdentity(current, layerID, snapshot);
  current = finalPreserve.updatedState;
  finalPreserve.carried.forEach(c => {
    if (!carried.some(x => x.to === c.to)) carried.push(c);
  });

  /*
   * Name every room created in this batch, now that the geometry has stopped
   * moving. Doing it here rather than at creation time is what keeps a
   * multi-room layout correctly labelled: adjacent rooms repeatedly split the
   * regions their neighbours were named against.
   */
  current = flushNames(current, layerID, pendingNames);

  return { state: current, results, ok: !failed, carried };
}

export default applyOps;
