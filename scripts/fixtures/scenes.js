import { Map } from 'immutable';

import * as Models from '../../src/models';
import { Line, Hole, Item, Layer } from '../../src/class/export';
import { createTestCatalog } from './test-catalog';

/**
 * Fixture plans, built through the same class-layer calls the UI uses, so the
 * geometry they produce is real rather than hand-written JSON that might not be
 * reachable by drawing.
 */

const LAYER = 'layer-1';

export function emptyState() {
  const catalog = createTestCatalog();
  let state = new Models.State();
  state = state.set('catalog', new Models.Catalog(catalog));
  return state;
}

/** Draw an axis-aligned rectangular room. */
export function drawRoom(state, { x, y, width, height }, layerID = LAYER) {
  const corners = [
    [x, y], [x + width, y], [x + width, y + height], [x, y + height]
  ];
  let next = state;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = corners[i];
    const [x1, y1] = corners[(i + 1) % 4];
    next = Line.createAvoidingIntersections(next, layerID, 'wall', x0, y0, x1, y1).updatedState;
  }
  return Layer.detectAndUpdateAreas(next, layerID).updatedState;
}

export function nameRoomAt(state, x, y, name, layerID = LAYER) {
  const layer = state.getIn(['scene', 'layers', layerID]);
  let target = null;
  layer.areas.forEach(area => {
    if (target) return;
    const flat = [];
    area.vertices.forEach(vid => {
      const v = layer.vertices.get(vid);
      if (v) flat.push(v.x, v.y);
    });
    // eslint-disable-next-line global-require
    const geom = require('../../src/utils/geometry');
    if (flat.length >= 6 && geom.ContainsPoint(flat, x, y)) target = area.id;
  });
  if (!target) throw new Error(`no room found at ${x},${y}`);
  return state.setIn(['scene', 'layers', layerID, 'areas', target, 'name'], name);
}

export function findAreaAt(state, x, y, layerID = LAYER) {
  const layer = state.getIn(['scene', 'layers', layerID]);
  // eslint-disable-next-line global-require
  const geom = require('../../src/utils/geometry');
  let found = null;
  layer.areas.forEach(area => {
    if (found) return;
    const flat = [];
    area.vertices.forEach(vid => {
      const v = layer.vertices.get(vid);
      if (v) flat.push(v.x, v.y);
    });
    if (flat.length >= 6 && geom.ContainsPoint(flat, x, y)) found = area.id;
  });
  return found;
}

/** One free-standing 400x300 room at the origin, with a sofa and a door. */
export function singleRoom() {
  let state = emptyState();
  state = drawRoom(state, { x: 0, y: 0, width: 400, height: 300 });
  state = nameRoomAt(state, 200, 150, 'Bedroom');

  const sofa = Item.create(state, LAYER, 'sofa', 120, 80, 180, 60, 0);
  state = sofa.updatedState;

  // Put a door on the southern wall (y = 0).
  const layer = state.getIn(['scene', 'layers', LAYER]);
  let southWall = null;
  layer.lines.forEach(line => {
    const [a, b] = line.vertices.toArray().map(id => layer.vertices.get(id));
    if (Math.abs(a.y) < 1 && Math.abs(b.y) < 1) southWall = line.id;
  });
  state = Hole.create(state, LAYER, 'door', southWall, 0.5).updatedState;

  return { state, layerID: LAYER, sofaID: sofa.item.id, southWall };
}

/** Two rooms with a gap between them — neither shares a wall. */
export function twoRoomsDetached() {
  let state = emptyState();
  state = drawRoom(state, { x: 0, y: 0, width: 400, height: 300 });
  state = drawRoom(state, { x: 600, y: 0, width: 300, height: 300 });
  state = nameRoomAt(state, 200, 150, 'Bedroom');
  state = nameRoomAt(state, 750, 150, 'Study');
  return { state, layerID: LAYER };
}

/**
 * Two detached rooms on opposite diagonals, leaving the south-east corner of
 * the plan free. Used for anchor tests, where the destination must be empty.
 */
export function twoRoomsDiagonal() {
  let state = emptyState();
  state = drawRoom(state, { x: 0, y: 0, width: 400, height: 300 });
  state = drawRoom(state, { x: 600, y: 500, width: 300, height: 200 });
  state = nameRoomAt(state, 200, 150, 'Bedroom');
  state = nameRoomAt(state, 750, 600, 'Study');
  return { state, layerID: LAYER };
}

/** Two rooms sharing the wall at x = 400. */
export function twoRoomsShared() {
  let state = emptyState();
  state = drawRoom(state, { x: 0, y: 0, width: 400, height: 300 });
  state = drawRoom(state, { x: 400, y: 0, width: 300, height: 300 });
  state = nameRoomAt(state, 200, 150, 'Bedroom');
  state = nameRoomAt(state, 550, 150, 'Kitchen');
  return { state, layerID: LAYER };
}

export function selectArea(state, areaID, layerID = LAYER) {
  return state
    .setIn(['scene', 'layers', layerID, 'areas', areaID, 'selected'], true)
    .updateIn(['scene', 'layers', layerID, 'selected', 'areas'], list => list.push(areaID));
}

export { LAYER, Map };
