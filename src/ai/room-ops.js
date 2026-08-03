import { Map } from 'immutable';

import { Layer, Vertex, Item } from '../class/export';
import * as GeometryUtils from '../utils/geometry';
import { wallsOfRoom, areaPolygonFlat, areaPolygon, itemsInRoom } from './digest';

/**
 * Room-level geometry operations.
 *
 * THE CENTRAL INSIGHT: `Layer.detectAndUpdateAreas` matches areas to existing
 * ones by comparing their vertex-ID *set* (`sameSet`, src/class/layer.js). So
 * if a room is moved by mutating the x/y of its existing vertices, the set is
 * unchanged and the area keeps its id, its name and its properties for free —
 * no matching heuristic required.
 *
 * That is also why the obvious primitives are unusable here:
 *   - `Vertex.endDraggingVertex` calls `Line.remove` and rebuilds through
 *     `createAvoidingIntersections`, minting new vertex and line ids.
 *   - `Group.translate` routes through that same pair, and additionally
 *     creates a Group record, calls `Group.select`, and reads the viewer2D
 *     transform in `reloadBaricenter`.
 * Both would destroy room identity and leave UI side effects behind.
 *
 * We therefore translate vertices directly and skip `mergeEqualsVertices`
 * (merging is precisely the behaviour we do not want). The collision guard in
 * `checkRoomMove` is what makes skipping it safe.
 */

const WELD_EPSILON = 1;

export function bboxOfPolygon(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  points.forEach(([x, y]) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  });
  return [minX, minY, maxX, maxY];
}

/**
 * Everything the caller needs to know before moving a room.
 * @returns {{wallIds, itemIds, vertexIds, shared: boolean, bbox}}
 */
export function describeRoom(layer, area) {
  const wallIds = wallsOfRoom(layer, area);
  const own = new Set(wallIds);

  let shared = false;
  const vertexIds = [];
  area.vertices.forEach(vid => {
    const v = layer.vertices.get(vid);
    if (!v) return;
    vertexIds.push(vid);
    v.lines.forEach(lineID => {
      if (!own.has(lineID) && layer.lines.has(lineID)) shared = true;
    });
  });

  return {
    wallIds,
    vertexIds,
    itemIds: itemsInRoom(layer, area),
    shared,
    bbox: bboxOfPolygon(areaPolygon(layer, area))
  };
}

/**
 * Would translating these vertices land one on top of a vertex that is staying
 * put? That would silently weld the room into unrelated geometry.
 */
export function wouldWeld(layer, vertexIds, dx, dy) {
  const moving = new Set(vertexIds);
  const destinations = vertexIds.map(vid => {
    const v = layer.vertices.get(vid);
    return { x: v.x + dx, y: v.y + dy };
  });

  let collision = false;
  layer.vertices.forEach(v => {
    if (moving.has(v.id)) return;
    destinations.forEach(d => {
      if (GeometryUtils.pointsDistance(v.x, v.y, d.x, d.y) < WELD_EPSILON) collision = true;
    });
  });
  return collision;
}

/**
 * Translate a room by (dx, dy).
 *
 * @param mode 'auto'  — move the walls when the room stands alone, otherwise
 *                       move only its furniture and say why
 *             'walls' — always move the walls
 *             'items' — move only the furniture
 * @returns {{updatedState, moved: {walls, items}, warning?: string, error?: string}}
 */
export function translateRoom(state, layerID, areaID, dx, dy, mode = 'auto') {
  const layer = state.getIn(['scene', 'layers', layerID]);
  const area = layer && layer.areas.get(areaID);
  if (!area) return { updatedState: state, error: `room ${areaID} no longer exists` };

  const info = describeRoom(layer, area);

  let moveWalls = mode !== 'items';
  let warning;

  if (info.shared && mode === 'auto') {
    moveWalls = false;
    warning =
      'This room shares walls with its neighbours, so moving them would deform those ' +
      'rooms. I moved only the furniture. Ask again with "move the walls too" to ' +
      'override, or delete and redraw the room in the new position.';
  }

  if (moveWalls && wouldWeld(layer, info.vertexIds, dx, dy)) {
    return {
      updatedState: state,
      error: 'moving the room there would weld its walls onto existing geometry'
    };
  }

  let next = state;

  if (moveWalls) {
    // Each vertex is moved exactly once, in place, so the vertex-ID set — and
    // therefore the room's identity — survives detectAndUpdateAreas.
    info.vertexIds.forEach(vid => {
      const v = next.getIn(['scene', 'layers', layerID, 'vertices', vid]);
      if (!v) return;
      next = Vertex.setAttributes(
        next, layerID, vid, new Map({ x: v.x + dx, y: v.y + dy })
      ).updatedState;
    });
  }

  info.itemIds.forEach(itemID => {
    const item = next.getIn(['scene', 'layers', layerID, 'items', itemID]);
    if (!item) return;
    next = Item.setJsAttributes(
      next, layerID, itemID, { x: item.x + dx, y: item.y + dy }
    ).updatedState;
  });

  // Openings need nothing: their offset is a fraction of wall length, and a
  // pure translation leaves every wall length unchanged.

  if (moveWalls) {
    next = Layer.detectAndUpdateAreas(next, layerID).updatedState;
  }

  return {
    updatedState: next,
    moved: { walls: moveWalls ? info.wallIds.length : 0, items: info.itemIds.length },
    warning
  };
}

/* ------------------------------------------------------------------ *
 * Area identity across topology changes
 * ------------------------------------------------------------------ */

/**
 * Snapshot every room's name and properties, to be restored after a topology
 * change regenerates the area records.
 */
export function snapshotAreas(state, layerID) {
  const layer = state.getIn(['scene', 'layers', layerID]);
  const snapshot = [];
  if (!layer) return snapshot;

  layer.areas.forEach(area => {
    const polygon = areaPolygon(layer, area);
    if (polygon.length < 3) return;
    const bbox = bboxOfPolygon(polygon);
    snapshot.push({
      id: area.id,
      name: area.name,
      properties: area.properties,
      polygonFlat: areaPolygonFlat(layer, area),
      centroid: {
        x: polygon.reduce((s, p) => s + p[0], 0) / polygon.length,
        y: polygon.reduce((s, p) => s + p[1], 0) / polygon.length
      },
      size: (bbox[2] - bbox[0]) * (bbox[3] - bbox[1])
    });
  });

  return snapshot;
}

/**
 * Carry room names and properties onto areas that were regenerated.
 *
 * Rooms whose id survived need nothing. Orphans are matched to unclaimed new
 * areas by mutual centroid containment, scored by size similarity, greedily and
 * one-to-one.
 *
 * This is a heuristic and it is honest about being one: splitting a room in two
 * leaves both halves plausibly containing the old centroid, and two identical
 * mirrored rooms are indistinguishable. Every carry is reported back to the
 * caller so the chat can show it and the user can undo a bad guess.
 *
 * @returns {{updatedState, carried: Array<{name, from, to}>}}
 */
export function preserveAreaIdentity(state, layerID, snapshot) {
  const layer = state.getIn(['scene', 'layers', layerID]);
  const carried = [];
  if (!layer || !snapshot.length) return { updatedState: state, carried };

  const survivingIds = new Set();
  layer.areas.forEach(area => survivingIds.add(area.id));

  // 'Area' is the catalog's default name, not something a user chose — carrying
  // it across is meaningless and reporting each one buries the real messages.
  const meaningful = name => Boolean(name) && name !== 'Area';
  const orphans = snapshot.filter(
    s => !survivingIds.has(s.id) && (meaningful(s.name) || !s.properties.isEmpty())
  );
  if (!orphans.length) return { updatedState: state, carried };

  const snapshotIds = new Set(snapshot.map(s => s.id));
  const candidates = [];
  layer.areas.forEach(area => {
    if (snapshotIds.has(area.id)) return; // pre-existing, keeps its own name
    const polygon = areaPolygon(layer, area);
    if (polygon.length < 3) return;
    const bbox = bboxOfPolygon(polygon);
    candidates.push({
      id: area.id,
      polygonFlat: areaPolygonFlat(layer, area),
      centroid: {
        x: polygon.reduce((s, p) => s + p[0], 0) / polygon.length,
        y: polygon.reduce((s, p) => s + p[1], 0) / polygon.length
      },
      size: (bbox[2] - bbox[0]) * (bbox[3] - bbox[1])
    });
  });
  if (!candidates.length) return { updatedState: state, carried };

  const score = (orphan, candidate) => {
    const contains =
      GeometryUtils.ContainsPoint(candidate.polygonFlat, orphan.centroid.x, orphan.centroid.y) ||
      GeometryUtils.ContainsPoint(orphan.polygonFlat, candidate.centroid.x, candidate.centroid.y);
    if (!contains) return 0;
    const ratio = candidate.size > 0 && orphan.size > 0 ? candidate.size / orphan.size : 1;
    return 1 / (1 + Math.abs(Math.log(ratio)));
  };

  const pairs = [];
  orphans.forEach(orphan => {
    candidates.forEach(candidate => {
      const s = score(orphan, candidate);
      if (s > 0) pairs.push({ orphan, candidate, score: s });
    });
  });
  pairs.sort((a, b) => b.score - a.score);

  const usedOrphans = new Set();
  const usedCandidates = new Set();
  let next = state;

  pairs.forEach(({ orphan, candidate }) => {
    if (usedOrphans.has(orphan.id) || usedCandidates.has(candidate.id)) return;
    usedOrphans.add(orphan.id);
    usedCandidates.add(candidate.id);

    if (meaningful(orphan.name)) {
      next = next.setIn(['scene', 'layers', layerID, 'areas', candidate.id, 'name'], orphan.name);
    }
    if (!orphan.properties.isEmpty()) {
      next = next.mergeIn(
        ['scene', 'layers', layerID, 'areas', candidate.id, 'properties'], orphan.properties
      );
    }
    if (meaningful(orphan.name)) carried.push({ name: orphan.name, from: orphan.id, to: candidate.id });
  });

  return { updatedState: next, carried };
}

export default { translateRoom, describeRoom, snapshotAreas, preserveAreaIdentity };
