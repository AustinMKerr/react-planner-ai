import * as GeometryUtils from '../utils/geometry';
import { getItemSize } from './item-sizes';

/**
 * Compact, id-bearing summary of the current plan, for the language model.
 *
 * A full `state.scene.toJS()` is ~150 KB and mostly noise (render metadata,
 * selection flags, texture paths). This is ~4 KB and carries exactly what is
 * needed to reason about a floorplan: what rooms exist, where they are, what is
 * inside them, and which catalog types may be used.
 *
 * Everything here is derived — nothing is stored — so the digest can never go
 * stale relative to the plan.
 */

const DEFAULT_THICKNESS = 20;
const MAX_ITEMS = 200;

const r1 = n => Math.round(n * 10) / 10;
const pt = v => [r1(v.x), r1(v.y)];

/** Polygon area in m², via the shoelace formula. Coordinates are cm. */
function polygonAreaM2(points) {
  let acc = 0;
  for (let i = 0; i < points.length; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    acc += x0 * y1 - x1 * y0;
  }
  return Math.abs(acc) / 2 / 10000;
}

function bboxOf(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  points.forEach(([x, y]) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  });
  return [r1(minX), r1(minY), r1(maxX), r1(maxY)];
}

const centroidOf = points => [
  r1(points.reduce((s, p) => s + p[0], 0) / points.length),
  r1(points.reduce((s, p) => s + p[1], 0) / points.length)
];

const isAxisAlignedRect = points => {
  if (points.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % 4];
    if (Math.abs(x0 - x1) > 1 && Math.abs(y0 - y1) > 1) return false;
  }
  return true;
};

/**
 * The lines forming a room's boundary.
 *
 * An area's `vertices` are an ordered cycle, so each consecutive pair is one
 * wall. Intersecting the two vertices' `lines` lists identifies it exactly —
 * no geometric tolerance involved.
 */
export function wallsOfRoom(layer, area) {
  const ids = area.vertices;
  const walls = [];

  ids.forEach((vidA, i) => {
    const vidB = ids.get((i + 1) % ids.size);
    const vA = layer.vertices.get(vidA);
    const vB = layer.vertices.get(vidB);
    if (!vA || !vB) return;

    const shared = vA.lines.filter(lineID => vB.lines.contains(lineID));
    shared.forEach(lineID => {
      const line = layer.lines.get(lineID);
      if (!line) return;
      const [p, q] = line.vertices.toArray();
      if (((p === vidA && q === vidB) || (p === vidB && q === vidA)) && walls.indexOf(lineID) === -1) {
        walls.push(lineID);
      }
    });
  });

  return walls;
}

/** Flat [x0,y0,x1,y1,...] polygon — the shape `GeometryUtils.ContainsPoint` wants. */
export function areaPolygonFlat(layer, area) {
  const flat = [];
  area.vertices.forEach(vid => {
    const v = layer.vertices.get(vid);
    if (v) flat.push(v.x, v.y);
  });
  return flat;
}

export function areaPolygon(layer, area) {
  const points = [];
  area.vertices.forEach(vid => {
    const v = layer.vertices.get(vid);
    if (v) points.push([v.x, v.y]);
  });
  return points;
}

/**
 * Items standing inside a room. Containment is by item origin, which is how
 * react-planner itself treats item position.
 */
export function itemsInRoom(layer, area) {
  const flat = areaPolygonFlat(layer, area);
  if (flat.length < 6) return [];
  const ids = [];
  layer.items.forEach(item => {
    if (GeometryUtils.ContainsPoint(flat, item.x, item.y)) ids.push(item.id);
  });
  return ids;
}

/** True when the room's boundary is welded to geometry outside it. */
function hasSharedWalls(layer, area, wallIds) {
  const own = new Set(wallIds);
  let shared = false;
  area.vertices.forEach(vid => {
    const v = layer.vertices.get(vid);
    if (!v) return;
    v.lines.forEach(lineID => {
      if (!own.has(lineID) && layer.lines.has(lineID)) shared = true;
    });
  });
  return shared;
}

function wallThickness(line) {
  const t = line.getIn(['properties', 'thickness', 'length']);
  return typeof t === 'number' ? t : DEFAULT_THICKNESS;
}

function lengthFromProperty(element, key) {
  const v = element.getIn(['properties', key, 'defaultValue', 'length']);
  return typeof v === 'number' ? v : null;
}

/**
 * The part of the plan the user is currently looking at, in model coordinates.
 *
 * Without this, "add a room" on an empty plan lands wherever the model guesses
 * — typically near the origin, which is the *bottom* of the canvas and off
 * screen, since the drawing is y-flipped (`translate(0, scene.height) scale(1,-1)`
 * in viewer2d/state.jsx). Reporting the viewport lets new geometry appear where
 * the user can actually see it.
 */
export function visibleRect(state) {
  const viewer = state.get('viewer2D');
  if (!viewer || viewer.isEmpty()) return null;

  const a = viewer.get('a');
  const d = viewer.get('d');
  const e = viewer.get('e');
  const f = viewer.get('f');
  // viewerWidth/Height is the visible box; SVGWidth/Height is the whole scene.
  // Using the latter here would always report the entire canvas as "visible".
  const w = viewer.get('viewerWidth');
  const h = viewer.get('viewerHeight');
  if (![a, d, e, f, w, h].every(n => typeof n === 'number' && isFinite(n)) || !a || !d) return null;

  const sceneHeight = state.getIn(['scene', 'height']);

  // Undo the pan/zoom matrix, then undo the y-flip.
  const svgX0 = -e / a;
  const svgX1 = (w - e) / a;
  const svgY0 = -f / d;
  const svgY1 = (h - f) / d;

  return {
    minX: r1(Math.min(svgX0, svgX1)),
    maxX: r1(Math.max(svgX0, svgX1)),
    minY: r1(sceneHeight - Math.max(svgY0, svgY1)),
    maxY: r1(sceneHeight - Math.min(svgY0, svgY1))
  };
}

/** Catalog vocabulary, read live so it can never drift from `factoryElement`. */
export function buildCatalogSummary(catalog) {
  const out = { walls: [], openings: [], items: [] };
  if (!catalog || !catalog.elements) return out;

  catalog.elements.forEach(element => {
    const type = element.get('name');
    const info = element.get('info');
    const tags = info && info.get('tag') ? info.get('tag').toJS() : [];

    switch (element.get('prototype')) {
      case 'lines':
        out.walls.push({
          type,
          tags,
          thickness: lengthFromProperty(element, 'thickness') || DEFAULT_THICKNESS
        });
        break;

      case 'holes':
        out.openings.push({
          type,
          tags,
          width: lengthFromProperty(element, 'width') || 80,
          height: lengthFromProperty(element, 'height') || 200
        });
        break;

      case 'items': {
        // Elements that declare their size are read live; the rest come from
        // the transcribed table.
        const w = lengthFromProperty(element, 'width');
        const d = lengthFromProperty(element, 'depth');
        const fallback = getItemSize(type);
        const size = {
          width: w || fallback.width,
          depth: d || fallback.depth
        };
        const entry = { type, tags, size: [size.width, size.depth] };
        if (!w && !d && fallback.approx) entry.sizeApprox = true;
        out.items.push(entry);
        break;
      }

      default:
        break;
    }
  });

  return out;
}

/** Footprint of a placed item, preferring the catalog's own declaration. */
export function itemFootprint(catalog, type) {
  const fallback = getItemSize(type);
  if (catalog && catalog.elements && catalog.elements.has(type)) {
    const element = catalog.elements.get(type);
    const w = lengthFromProperty(element, 'width');
    const d = lengthFromProperty(element, 'depth');
    if (w || d) {
      return { width: w || fallback.width, depth: d || fallback.depth, approx: false };
    }
  }
  return { width: fallback.width, depth: fallback.depth, approx: fallback.approx };
}

/**
 * @param {Object} state react-planner State record
 * @param {Object} [opts] { layerID, includeCatalog }
 * @returns {Object} plain JSON, safe to POST
 */
export function buildDigest(state, opts = {}) {
  const layerID = opts.layerID || state.getIn(['scene', 'selectedLayer']);
  const layer = state.getIn(['scene', 'layers', layerID]);
  const catalog = state.get('catalog');
  const scene = state.get('scene');

  const digest = {
    v: 1,
    unit: scene.get('unit') || 'cm',
    axes:
      'x increases EAST (right); y increases NORTH (up). A room\'s north wall has the ' +
      'largest y. rotation is degrees, positive counter-clockwise, 0 = as-drawn.',
    layerID,
    canvas: [scene.get('width'), scene.get('height')],
    // Where the user is looking. Put new geometry here when nothing else
    // constrains its position, so it does not land off screen.
    viewport: visibleRect(state),
    bounds: null,
    selection: { rooms: [], walls: [], items: [], openings: [] },
    rooms: [],
    walls: [],
    openings: [],
    items: []
  };

  if (!layer) return digest;

  // --- walls -------------------------------------------------------------
  const wallById = {};
  layer.lines.forEach(line => {
    const [aId, bId] = line.vertices.toArray();
    const a = layer.vertices.get(aId);
    const b = layer.vertices.get(bId);
    if (!a || !b) return;

    const length = GeometryUtils.pointsDistance(a.x, a.y, b.x, b.y);
    const horizontal = Math.abs(a.y - b.y) < 1;
    const vertical = Math.abs(a.x - b.x) < 1;

    const entry = {
      id: line.id,
      type: line.type,
      a: pt(a),
      b: pt(b),
      length: r1(length),
      thickness: wallThickness(line),
      dir: horizontal ? 'horizontal' : vertical ? 'vertical' : 'diagonal',
      rooms: [],
      openings: []
    };
    wallById[line.id] = entry;
    digest.walls.push(entry);
  });

  // --- openings ----------------------------------------------------------
  layer.holes.forEach(hole => {
    const line = layer.lines.get(hole.line);
    if (!line) return;
    const [aId, bId] = line.vertices.toArray();
    const a = layer.vertices.get(aId);
    const b = layer.vertices.get(bId);
    if (!a || !b) return;

    const length = GeometryUtils.pointsDistance(a.x, a.y, b.x, b.y);
    const world = GeometryUtils.extendLine(a.x, a.y, b.x, b.y, length * hole.offset);
    const width = hole.getIn(['properties', 'width', 'length']);

    digest.openings.push({
      id: hole.id,
      type: hole.type,
      wall: hole.line,
      offset: r1(hole.offset * 1000) / 1000,
      pos: pt(world),
      width: typeof width === 'number' ? width : undefined
    });
    if (wallById[hole.line]) wallById[hole.line].openings.push(hole.id);
  });

  // --- rooms -------------------------------------------------------------
  const roomOfItem = {};
  layer.areas.forEach(area => {
    const polygon = areaPolygon(layer, area);
    if (polygon.length < 3) return;

    const wallIds = wallsOfRoom(layer, area);
    const itemIds = itemsInRoom(layer, area);
    const areaM2 = polygonAreaM2(polygon);

    // Nested areas: the tightest container wins.
    itemIds.forEach(id => {
      const prev = roomOfItem[id];
      if (!prev || areaM2 < prev.areaM2) roomOfItem[id] = { id: area.id, areaM2 };
    });

    digest.rooms.push({
      id: area.id,
      name: area.name || undefined,
      polygon: polygon.map(([x, y]) => [r1(x), r1(y)]),
      centroid: centroidOf(polygon),
      bbox: bboxOf(polygon),
      areaM2: r1(areaM2),
      isRect: isAxisAlignedRect(polygon),
      walls: wallIds,
      items: itemIds,
      openings: wallIds.reduce(
        (acc, id) => acc.concat(wallById[id] ? wallById[id].openings : []), []
      ),
      sharedWalls: hasSharedWalls(layer, area, wallIds)
    });

    wallIds.forEach(id => {
      if (wallById[id]) wallById[id].rooms.push(area.id);
    });
  });

  // --- items -------------------------------------------------------------
  const allItems = [];
  layer.items.forEach(item => {
    const fp = itemFootprint(catalog, item.type);
    const entry = {
      id: item.id,
      type: item.type,
      name: item.name || undefined,
      pos: pt(item),
      rotation: r1(item.rotation || 0),
      size: [fp.width, fp.depth],
      room: roomOfItem[item.id] ? roomOfItem[item.id].id : undefined
    };
    if (fp.approx) entry.sizeApprox = true;
    allItems.push(entry);
  });

  if (allItems.length > MAX_ITEMS) {
    // Priority order: selected items, then items in a selected room, then the
    // rest. The model cannot act on what it cannot see, so the cut is reported
    // rather than silently applied.
    const selectedItems = new Set(layer.selected.items.toArray());
    const selectedRooms = new Set(layer.selected.areas.toArray());
    const rank = i => (selectedItems.has(i.id) ? 0 : i.room && selectedRooms.has(i.room) ? 1 : 2);

    digest.items = allItems.slice().sort((a, b) => rank(a) - rank(b)).slice(0, MAX_ITEMS);
    digest.truncated = { items: allItems.length - digest.items.length };
  } else {
    digest.items = allItems;
  }

  // --- bounds, from real geometry, never the 3000x2000 canvas -------------
  const pts = [];
  layer.vertices.forEach(v => pts.push([v.x, v.y]));
  digest.items.forEach(i => pts.push(i.pos));
  if (pts.length) {
    const [minX, minY, maxX, maxY] = bboxOf(pts);
    digest.bounds = { minX, minY, maxX, maxY };
  } else {
    digest.bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }

  // --- selection ---------------------------------------------------------
  digest.selection = {
    rooms: layer.selected.areas.toArray(),
    walls: layer.selected.lines.toArray(),
    items: layer.selected.items.toArray(),
    openings: layer.selected.holes.toArray()
  };

  if (opts.includeCatalog !== false) {
    digest.catalog = buildCatalogSummary(catalog);
  }

  return digest;
}

export default buildDigest;
