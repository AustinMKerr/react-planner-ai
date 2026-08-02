/**
 * Physical footprints for catalog furniture, in centimetres.
 *
 * WHY THIS FILE EXISTS: the `Item` record (src/models.js) stores only x, y and
 * rotation. `Item.create` accepts width/height but the Record drops them, so an
 * item's real size lives nowhere in the state — it is hardcoded inside each
 * catalog element's `render2D`. Placement maths ("put the sofa against the north
 * wall") needs those numbers, so they are transcribed here.
 *
 * `width`  runs along +x at rotation 0
 * `depth`  runs along +y at rotation 0
 * `height` is vertical
 *
 * Keys are the catalog element `name`, which is what an Item's `type` holds —
 * including the upstream oddities ('sedia', 'three- phase panel').
 *
 * Elements that declare width/depth/height in their `properties` block are read
 * straight from the catalog at runtime by digest.js and do not need an entry
 * here; entries are kept for the ones that do declare them only so a stale
 * catalog never leaves us with nothing.
 *
 * DRIFT: editing an element's render2D dimensions without updating this table
 * makes placement subtly wrong. Unknown types fall back to DEFAULT_SIZE and are
 * reported with `sizeApprox: true` in the digest, so the model is told the
 * number is a guess rather than being handed a confident lie.
 */

export const DEFAULT_SIZE = { width: 60, depth: 60, height: 80 };

const ITEM_SIZES = {
  'conditioner': { width: 90, depth: 40, height: 30 },
  'armchairs': { width: 60, depth: 60, height: 100 },
  'balcony': { width: 500, depth: 100, height: 100 },
  'bench': { width: 150, depth: 50, height: 50 },
  'blackboard': { width: 300, depth: 20, height: 150 },
  'bookcase': { width: 80, depth: 80, height: 200 },
  'camera': { width: 10, depth: 20, height: 20 },
  'canteen table': { width: 100, depth: 140, height: 100 },
  'canteen cart': { width: 30, depth: 40, height: 180 },
  'sedia': { width: 55, depth: 55, height: 50 },
  'chairdesk': { width: 70, depth: 70, height: 100 },
  'child chair desk': { width: 70, depth: 100, height: 100 },
  'cleaning cart': { width: 100, depth: 80, height: 100 },
  'coat-hook': { width: 200, depth: 20, height: 40 },
  'square column': { width: 50, depth: 50, height: 300 },
  'round column': { width: 50, depth: 50, height: 300 },
  'cube': { width: 100, depth: 100, height: 100 },
  'school desk': { width: 70, depth: 50, height: 90 },
  'double school desk': { width: 120, depth: 50, height: 90 },
  'school-desk': { width: 70, depth: 50, height: 90 },
  'school-desk-double': { width: 120, depth: 50, height: 90 },
  'desk': { width: 160, depth: 90, height: 100 },
  'pannello_elettrico': { width: 90, depth: 50, height: 210 },
  'fire-extinguisher': { width: 20, depth: 20, height: 60 },
  'fridge': { width: 80, depth: 80, height: 180 },
  'hanger': { width: 50, depth: 50, height: 180 },
  'hub': { width: 60, depth: 30, height: 200 },
  'kitchen': { width: 80, depth: 100, height: 80 },
  'multimedia chalkboard': { width: 200, depth: 60, height: 150 },
  'metal_detector': { width: 90, depth: 90, height: 220 },
  'monitor_pc': { width: 50, depth: 50, height: 50 },
  'naspo': { width: 50, depth: 30, height: 80 },
  'projector': { width: 300, depth: 10, height: 150 },
  'termosifone_alluminio': { width: 100, depth: 10, height: 100 },
  'radiator-old-style': { width: 100, depth: 20, height: 100 },
  'recycling-bins': { width: 40, depth: 40, height: 70 },
  'router_wifi': { width: 20, depth: 5, height: 20 },
  'schneider': { width: 258, depth: 87, height: 200 },
  'sink': { width: 50, depth: 40, height: 60 },
  'smoke-detector': { width: 10, depth: 10, height: 5 },
  'sofa': { width: 180, depth: 60, height: 70 },
  'table': { width: 90, depth: 50, height: 80 },
  'teaching-post': { width: 140, depth: 70, height: 100 },
  'three- phase panel': { width: 40, depth: 20, height: 50 },
  'trash': { width: 40, depth: 40, height: 40 },
  'tv': { width: 49, depth: 18, height: 60 },
  'umbrella-stand': { width: 30, depth: 40, height: 70 },
  'wardrobe': { width: 60, depth: 60, height: 220 },

  // Residential additions (see demo/src/catalog/items).
  'bed': { width: 100, depth: 200, height: 50 },
  'double bed': { width: 160, depth: 200, height: 50 },
  'nightstand': { width: 45, depth: 40, height: 55 },
  'dresser': { width: 120, depth: 50, height: 80 },
  'dining chair': { width: 45, depth: 45, height: 90 },
  'toilet': { width: 40, depth: 65, height: 80 },
  'shower': { width: 90, depth: 90, height: 200 },
  'bathtub': { width: 170, depth: 75, height: 55 }
};

/**
 * Look up a footprint by catalog type.
 * @returns {{width: number, depth: number, height: number, approx: boolean}}
 */
export function getItemSize(type) {
  const known = ITEM_SIZES[type];
  if (known) return Object.assign({ approx: false }, known);
  return Object.assign({ approx: true }, DEFAULT_SIZE);
}

export default ITEM_SIZES;
