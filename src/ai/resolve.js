import { PLACES } from '../../shared/ops-schema';

/**
 * Turns the model's *intent* into exact coordinates.
 *
 * The division of labour that makes this feature reliable: the model decides
 * WHAT the user meant ("the other corner", "against the north wall") and this
 * module decides WHERE that is. Language models are good at picking one of nine
 * named positions and bad at `400 - 180/2 - 20/2`, and a coordinate they get
 * wrong has no feedback loop to catch it.
 *
 * Coordinate convention throughout: +x east, +y NORTH.
 */

const DEFAULT_MARGIN = 20;

/** Unit vector for each compass place: [x, y] in -1..1. */
const PLACE_VECTOR = {
  nw: [-1, 1], n: [0, 1], ne: [1, 1],
  w: [-1, 0], center: [0, 0], e: [1, 0],
  sw: [-1, -1], s: [0, -1], se: [1, -1]
};

export function isPlace(place) {
  return PLACES.indexOf(place) !== -1;
}

/** bbox helpers — bboxes are [minX, minY, maxX, maxY]. */
export const bboxWidth = b => b[2] - b[0];
export const bboxHeight = b => b[3] - b[1];
export const bboxCenter = b => ({ x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 });

/**
 * The bounding box an anchor refers to.
 * @returns {{bbox: Array<number>}|{error: string}}
 */
export function anchorReferenceBBox(anchor, digest, resolvedRoomId) {
  if (anchor.ref === 'scene') {
    const b = digest.bounds;
    if (!b || (b.minX === 0 && b.maxX === 0 && b.minY === 0 && b.maxY === 0)) {
      // Nothing drawn yet — fall back to the canvas so placement still works.
      return { bbox: [0, 0, digest.canvas[0], digest.canvas[1]] };
    }
    return { bbox: [b.minX, b.minY, b.maxX, b.maxY] };
  }

  const room = (digest.rooms || []).find(r => r.id === resolvedRoomId);
  if (!room) return { error: `anchor.ref "${anchor.ref}" is not a room in this plan` };
  return { bbox: room.bbox };
}

/**
 * The point an anchor names, inset from the reference edge by `margin`.
 */
export function resolveAnchorPoint(anchor, refBBox) {
  const margin = typeof anchor.margin === 'number' ? anchor.margin : DEFAULT_MARGIN;
  const [vx, vy] = PLACE_VECTOR[anchor.place] || PLACE_VECTOR.center;
  const c = bboxCenter(refBBox);

  const x = vx === 0 ? c.x : vx < 0 ? refBBox[0] + margin : refBBox[2] - margin;
  const y = vy === 0 ? c.y : vy < 0 ? refBBox[1] + margin : refBBox[3] - margin;

  return { x, y };
}

/**
 * Delta that seats `movingBBox` at an anchor.
 *
 * `align: "inside"` (the default) lands the moving box's *corresponding* corner
 * on the anchor, so "move the bedroom to the south-east corner" keeps the
 * bedroom inside the plan instead of hanging its centre off the edge.
 * `align: "outside"` centres the moving box on the anchor point.
 */
export function resolvePlacementDelta(anchor, refBBox, movingBBox) {
  const margin = typeof anchor.margin === 'number' ? anchor.margin : DEFAULT_MARGIN;
  const [vx, vy] = PLACE_VECTOR[anchor.place] || PLACE_VECTOR.center;
  const outside = anchor.align === 'outside';

  const w = bboxWidth(movingBBox);
  const h = bboxHeight(movingBBox);
  const refC = bboxCenter(refBBox);

  let targetMinX;
  let targetMinY;

  if (outside || vx === 0) {
    targetMinX = refC.x - w / 2;
  } else if (vx < 0) {
    targetMinX = refBBox[0] + margin;
  } else {
    targetMinX = refBBox[2] - margin - w;
  }

  if (outside || vy === 0) {
    targetMinY = refC.y - h / 2;
  } else if (vy < 0) {
    targetMinY = refBBox[1] + margin;
  } else {
    targetMinY = refBBox[3] - margin - h;
  }

  return { dx: targetMinX - movingBBox[0], dy: targetMinY - movingBBox[1] };
}

/**
 * Where to stand a piece of furniture, and which way to face it.
 *
 * For `place: "n"` the item is tucked against the inside of the room's north
 * wall: half the wall thickness, half the item's own depth, plus the margin.
 * Rotation is chosen so the item's front faces into the room — rotation 0 is
 * the element's as-drawn orientation, which points +y (north).
 */
export function resolveItemPlacement(anchor, roomBBox, footprint, wallThickness) {
  const margin = typeof anchor.margin === 'number' ? anchor.margin : DEFAULT_MARGIN;
  const [vx, vy] = PLACE_VECTOR[anchor.place] || PLACE_VECTOR.center;
  const t = (typeof wallThickness === 'number' ? wallThickness : 20) / 2;
  const c = bboxCenter(roomBBox);

  // Against an east or west wall the item is turned a quarter turn, so its
  // depth runs along x rather than y.
  const turned = vx !== 0 && vy === 0;
  const halfAcross = (turned ? footprint.width : footprint.depth) / 2;

  let x = c.x;
  let y = c.y;
  let rotation = 0;

  if (vy > 0) {          // north wall — face south, into the room
    y = roomBBox[3] - t - halfAcross - margin;
    rotation = 180;
  } else if (vy < 0) {   // south wall — face north
    y = roomBBox[1] + t + halfAcross + margin;
    rotation = 0;
  }

  if (vx > 0) {          // east wall — face west
    x = roomBBox[2] - t - halfAcross - margin;
    if (vy === 0) rotation = 90;
  } else if (vx < 0) {   // west wall — face east
    x = roomBBox[0] + t + halfAcross + margin;
    if (vy === 0) rotation = -90;
  }

  return { x, y, rotation };
}

/**
 * Which wall of a room faces a given compass direction: the one whose midpoint
 * is furthest that way. Works for non-rectangular rooms too.
 */
export function wallOnSide(room, side, wallsById) {
  const axis = side === 'north' || side === 'south' ? 1 : 0;
  const sign = side === 'north' || side === 'east' ? 1 : -1;

  let best = null;
  let bestScore = -Infinity;

  (room.walls || []).forEach(id => {
    const wall = wallsById[id];
    if (!wall) return;
    const mid = [(wall.a[0] + wall.b[0]) / 2, (wall.a[1] + wall.b[1]) / 2];
    const score = sign * mid[axis];
    if (score > bestScore) {
      bestScore = score;
      best = wall;
    }
  });

  return best;
}

export default {
  resolveAnchorPoint,
  resolvePlacementDelta,
  resolveItemPlacement,
  anchorReferenceBBox,
  wallOnSide
};
