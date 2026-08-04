/**
 * Deterministic floorplan generation from a building program.
 *
 * The model supplies the brief — how many units, how many beds and baths, how
 * big, how arranged. Everything here is arithmetic and constraint enforcement:
 * minimum room dimensions, wall thicknesses, corridor widths, and above all
 * making adjoining rooms share exact wall lines so `detectAndUpdateAreas`
 * actually finds them.
 *
 * Why not let the model place the rooms? Because a floor of four units is ~28
 * rooms and ~110 operations, and a language model emitting that many rectangles
 * drifts: rooms overlap by a few centimetres, corridors pinch to nothing,
 * bedrooms come out 1.4 m wide. Those are exactly the failures that make a plan
 * useless, and exactly the failures a few dozen lines of arithmetic prevent.
 *
 * Pure — no Gemini, no React — so the whole thing is testable against fixture
 * programs.
 */

const SQFT_TO_CM2 = 929.0304;

/*
 * HARD PARAMETERS.
 *
 * These are the coherence guarantees. Anything the model asks for is clamped
 * into these bounds, so a bad brief produces a small or plain plan rather than
 * an unbuildable one. Dimensions are centimetres.
 */
export const LIMITS = {
  wallThickness: { min: 10, max: 40, default: 20 },
  corridorWidth: { min: 110, max: 300, default: 160 },

  unitsTotal: { min: 1, max: 12 },
  bedroomsPerUnit: { min: 0, max: 6 },
  bathroomsPerUnit: { min: 0, max: 4 },
  unitArea: { min: 25 * 10000, max: 400 * 10000, default: 90 * 10000 }, // cm², 25–400 m²

  // Smallest a room may be before it is dropped as unbuildable.
  minRoom: {
    bedroom: { width: 250, depth: 260 },
    bathroom: { width: 150, depth: 190 },
    kitchen: { width: 200, depth: 200 },
    living: { width: 280, depth: 280 },
    core: { width: 240, depth: 240 },

    // Additional rooms. A named room the user asked for is worth keeping even
    // when it is small — a walk-in closet is legitimately 1 m wide, and
    // dropping it would be a worse answer than drawing it.
    office: { width: 200, depth: 200 },
    dining: { width: 220, depth: 220 },
    laundry: { width: 140, depth: 140 },
    closet: { width: 90, depth: 90 },
    pantry: { width: 90, depth: 90 },
    entry: { width: 110, depth: 110 },
    hall: { width: 100, depth: 100 },

    default: { width: 150, depth: 150 }
  },

  // Fraction of a unit's depth given to the bedroom band when bedrooms are
  // gathered along one side.
  bedroomBand: { min: 0.3, max: 0.55, default: 0.42 },

  extraRoomsPerUnit: 8
};

/*
 * What an additional room is, as far as the layout is concerned.
 *
 * Users type "Home office", "Walk-in closet", "Utility"; the engine needs a
 * minimum size and a furnishing rule. Matching on a keyword rather than an
 * enum means an unrecognised name still gets a room — it just gets the default
 * minimum and no furniture, which is the right failure.
 */
const KIND_WORDS = [
  ['office', /\b(office|study|den|work\s?room)\b/i],
  ['dining', /\b(dining|dinning|breakfast)\b/i],
  ['laundry', /\b(laundry|utility|mud\s?room)\b/i],
  ['closet', /\b(closet|wardrobe|dressing)\b/i],
  ['pantry', /\b(pantry|larder|storage|store)\b/i],
  ['entry', /\b(entry|entrance|foyer|vestibule|porch)\b/i],
  ['hall', /\b(hall|hallway|landing|corridor)\b/i],
  ['bedroom', /\b(bed\s?room|bedroom|guest\s?room|nursery)\b/i],
  ['bathroom', /\b(bath|shower|wc|toilet|powder)\b/i],
  ['kitchen', /\b(kitchen|kitchenette)\b/i],
  ['living', /\b(living|lounge|family|sitting|great\s?room)\b/i]
];

/** Classify a free-text room name into a layout kind. */
export function roomKind(name) {
  const text = String(name || '');
  for (let i = 0; i < KIND_WORDS.length; i++) {
    if (KIND_WORDS[i][1].test(text)) return KIND_WORDS[i][0];
  }
  return 'default';
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const snap = (v, grid = 5) => Math.round(v / grid) * grid;

/** Resolve the model's brief into concrete, bounded numbers. */
export function resolveProgram(program = {}) {
  const warnings = [];

  const wallThickness = clamp(
    typeof program.wallThicknessCm === 'number' ? program.wallThicknessCm : LIMITS.wallThickness.default,
    LIMITS.wallThickness.min, LIMITS.wallThickness.max
  );
  const corridorWidth = clamp(
    typeof program.corridorWidthCm === 'number' ? program.corridorWidthCm : LIMITS.corridorWidth.default,
    LIMITS.corridorWidth.min, LIMITS.corridorWidth.max
  );

  const units = [];
  (Array.isArray(program.units) ? program.units : []).forEach(spec => {
    if (!spec) return;
    const count = clamp(Math.round(spec.count || 1), 1, LIMITS.unitsTotal.max);

    let area = LIMITS.unitArea.default;
    if (typeof spec.areaSqft === 'number' && spec.areaSqft > 0) area = spec.areaSqft * SQFT_TO_CM2;
    else if (typeof spec.areaM2 === 'number' && spec.areaM2 > 0) area = spec.areaM2 * 10000;

    const clampedArea = clamp(area, LIMITS.unitArea.min, LIMITS.unitArea.max);
    if (clampedArea !== area) {
      warnings.push(`Unit area was outside the buildable range and has been clamped to ${Math.round(clampedArea / 10000)} m².`);
    }

    const extraRooms = (Array.isArray(spec.extraRooms) ? spec.extraRooms : [])
      .map(name => String(name || '').trim())
      .filter(Boolean)
      .slice(0, LIMITS.extraRoomsPerUnit);

    for (let i = 0; i < count; i++) {
      units.push({
        name: spec.name || 'Unit',
        bedrooms: clamp(Math.round(spec.bedrooms || 0), LIMITS.bedroomsPerUnit.min, LIMITS.bedroomsPerUnit.max),
        bathrooms: clamp(Math.round(spec.bathrooms || 0), LIMITS.bathroomsPerUnit.min, LIMITS.bathroomsPerUnit.max),
        extraRooms,
        area: clampedArea
      });
    }
  });

  if (!units.length) {
    return { ok: false, reason: 'The brief did not describe any units.' };
  }
  if (units.length > LIMITS.unitsTotal.max) {
    warnings.push(`Only the first ${LIMITS.unitsTotal.max} units were laid out.`);
    units.length = LIMITS.unitsTotal.max;
  }

  return {
    ok: true,
    warnings,
    arrangement: program.arrangement || (units.length === 1 ? 'single' : 'corners'),
    units,
    core: program.core !== false && units.length > 1,
    coreName: program.coreName || 'Core',
    wallThickness,
    corridorWidth,
    bedroomsAlongOneSide: program.bedroomsAlongOneSide !== false,
    furnish: program.furnish !== false,
    doorType: program.doorType || 'door',
    windowType: program.windowType || 'window',
    floorTexture: program.floorTexture,
    styleNote: program.styleNote
  };
}

/* ------------------------------------------------------------------ *
 * unit interior
 * ------------------------------------------------------------------ */

const fits = (rect, min) => rect.w >= min.width && rect.h >= min.depth;

/**
 * Divide one unit into rooms.
 *
 * `outward` names the side facing the building exterior. Bedrooms take a band
 * along it — that is where the windows are, and it is what "three beds all
 * along one side" means — with bathrooms, kitchen and living sharing the
 * remaining band nearer the circulation core.
 *
 * Rooms are returned in plan coordinates and already share exact edges, so no
 * clustering pass is needed afterwards.
 */
export function layoutUnit(rect, unit, resolved, outward = 'n') {
  const rooms = [];
  const warnings = [];
  const label = unit.label || unit.name;

  // Work in a local frame where "outward" is north, then map back at the end.
  const vertical = outward === 'n' || outward === 's';
  const W = vertical ? rect.w : rect.h;
  const H = vertical ? rect.h : rect.w;

  const toPlan = local => {
    // local: {x, y, w, h} with x east, y north, origin at the unit's SW corner
    // of the local frame.
    if (outward === 'n') return { x: rect.x + local.x, y: rect.y + local.y, w: local.w, h: local.h };
    if (outward === 's') {
      return { x: rect.x + local.x, y: rect.y + (rect.h - local.y - local.h), w: local.w, h: local.h };
    }
    if (outward === 'e') {
      return { x: rect.x + local.y, y: rect.y + local.x, w: local.h, h: local.w };
    }
    // 'w'
    return { x: rect.x + (rect.w - local.y - local.h), y: rect.y + local.x, w: local.h, h: local.w };
  };

  const beds = unit.bedrooms;
  const baths = unit.bathrooms;

  let bandDepth = 0;
  if (beds > 0 && resolved.bedroomsAlongOneSide) {
    bandDepth = snap(clamp(H * LIMITS.bedroomBand.default,
      LIMITS.minRoom.bedroom.depth,
      H - LIMITS.minRoom.living.depth));
    if (bandDepth < LIMITS.minRoom.bedroom.depth) {
      warnings.push(`${label}: not deep enough for bedrooms along one side.`);
      bandDepth = 0;
    }
  }

  // --- bedroom band, along the outward edge ---------------------------
  if (bandDepth > 0 && beds > 0) {
    /*
     * Fit as many bedrooms as the wall will actually take. Widening them to the
     * minimum without reducing the count pushed the last ones outside the unit
     * envelope entirely, which then broke every opening that referenced them.
     */
    let fitCount = beds;
    let usableWidth = snap(W / beds);

    if (usableWidth < LIMITS.minRoom.bedroom.width) {
      fitCount = Math.max(1, Math.floor(W / LIMITS.minRoom.bedroom.width));
      usableWidth = snap(W / fitCount);
      warnings.push(
        `${label}: only ${fitCount} of ${beds} bedrooms fit along that side at the ` +
        `${LIMITS.minRoom.bedroom.width}cm minimum width.`
      );
    }

    for (let i = 0; i < fitCount; i++) {
      const x = snap(i * usableWidth);
      // The last one absorbs the rounding remainder so the band exactly fills
      // the unit — no sliver, and nothing hanging over the edge.
      const w = i === fitCount - 1 ? W - x : usableWidth;
      if (w < LIMITS.minRoom.bedroom.width) {
        warnings.push(`${label}: dropped bedroom ${i + 1}, no room left for it.`);
        continue;
      }
      rooms.push({
        name: fitCount === 1 ? `${label} Bedroom` : `${label} Bedroom ${i + 1}`,
        kind: 'bedroom',
        exterior: outward,
        rect: toPlan({ x, y: H - bandDepth, w, h: bandDepth })
      });
    }
  }

  // --- the remaining band: baths, kitchen, living ----------------------
  const restH = H - bandDepth;
  if (restH < LIMITS.minRoom.default.depth) {
    warnings.push(`${label}: nothing left for living space after the bedrooms.`);
    return { rooms, warnings };
  }

  let cursor = 0;
  const remainingBeds = bandDepth > 0 ? 0 : beds;

  // Bedrooms that did not fit in a band get slotted into the main run.
  for (let i = 0; i < remainingBeds; i++) {
    const w = snap(Math.max(LIMITS.minRoom.bedroom.width, W / (remainingBeds + baths + 2)));
    if (cursor + w > W) break;
    rooms.push({
      name: `${label} Bedroom ${i + 1}`,
      kind: 'bedroom',
      rect: toPlan({ x: cursor, y: 0, w, h: restH })
    });
    cursor += w;
  }

  for (let i = 0; i < baths; i++) {
    const w = snap(Math.max(LIMITS.minRoom.bathroom.width, W * 0.16));
    if (cursor + w > W - LIMITS.minRoom.living.width) {
      warnings.push(`${label}: dropped bathroom ${i + 1}, not enough width.`);
      break;
    }
    rooms.push({
      name: baths === 1 ? `${label} Bathroom` : `${label} Bathroom ${i + 1}`,
      kind: 'bathroom',
      rect: toPlan({ x: cursor, y: 0, w, h: restH })
    });
    cursor += w;
  }

  /*
   * Additional rooms share the main band with the bathrooms, kitchen and
   * living space, and take their turn before the kitchen so that the living
   * room keeps the remainder — it is the one room whose whole job is to be
   * generous, and the one people notice when it is a corridor.
   */
  (unit.extraRooms || []).forEach((roomName, i) => {
    const kind = roomKind(roomName);
    const min = LIMITS.minRoom[kind] || LIMITS.minRoom.default;
    const w = snap(Math.max(min.width, W * 0.18));

    if (cursor + w > W - LIMITS.minRoom.living.width - LIMITS.minRoom.kitchen.width) {
      warnings.push(`${label}: dropped ${roomName}, not enough width left for it.`);
      return;
    }

    rooms.push({
      name: `${label} ${roomName}`,
      kind,
      rect: toPlan({ x: cursor, y: 0, w, h: restH })
    });
    cursor += w;
  });

  const kitchenW = snap(Math.max(LIMITS.minRoom.kitchen.width, W * 0.22));
  if (cursor + kitchenW + LIMITS.minRoom.living.width <= W) {
    rooms.push({
      name: `${label} Kitchen`,
      kind: 'kitchen',
      rect: toPlan({ x: cursor, y: 0, w: kitchenW, h: restH })
    });
    cursor += kitchenW;
  }

  const livingW = W - cursor;
  if (livingW >= LIMITS.minRoom.living.width) {
    rooms.push({
      name: `${label} Living`,
      kind: 'living',
      rect: toPlan({ x: cursor, y: 0, w: livingW, h: restH })
    });
  } else if (livingW > 0) {
    warnings.push(`${label}: no room left for a living space.`);
  }

  return {
    rooms: rooms.filter(r => {
      const min = LIMITS.minRoom[r.kind] || LIMITS.minRoom.default;
      const ok = fits({ w: r.rect.w, h: r.rect.h }, min);
      if (!ok) warnings.push(`${label}: dropped ${r.name} — ${Math.round(r.rect.w)}×${Math.round(r.rect.h)}cm is too small.`);
      return ok;
    }),
    warnings
  };
}

/**
 * Every distinct wall in a set of rooms, merged into maximal runs.
 *
 * Adjacent rooms share edges, so the naive union is full of duplicates and
 * partial overlaps. Collecting edges by (orientation, position) and merging
 * their intervals turns e.g. four stacked rooms' left edges into one wall.
 *
 * Exported for testing — the merge is the part that has to be right.
 */
export function mergedWallRuns(rooms) {
  const byLine = new Map(); // "v:200" -> [[from, to], ...]

  rooms.forEach(({ rect }) => {
    const x0 = snap(rect.x);
    const y0 = snap(rect.y);
    const x1 = snap(rect.x + rect.w);
    const y1 = snap(rect.y + rect.h);

    const add = (key, from, to) => {
      if (from === to) return;
      if (!byLine.has(key)) byLine.set(key, []);
      byLine.get(key).push([Math.min(from, to), Math.max(from, to)]);
    };

    add(`v:${x0}`, y0, y1);
    add(`v:${x1}`, y0, y1);
    add(`h:${y0}`, x0, x1);
    add(`h:${y1}`, x0, x1);
  });

  const runs = [];
  byLine.forEach((intervals, key) => {
    const [axis, posStr] = key.split(':');
    const pos = Number(posStr);

    intervals.sort((p, q) => p[0] - q[0]);
    let [from, to] = intervals[0];

    for (let i = 1; i < intervals.length; i++) {
      const [s, e] = intervals[i];
      if (s <= to) {
        // Overlapping or touching — extend the current run.
        to = Math.max(to, e);
      } else {
        runs.push(makeRun(axis, pos, from, to));
        from = s;
        to = e;
      }
    }
    runs.push(makeRun(axis, pos, from, to));
  });

  return runs;
}

function makeRun(axis, pos, from, to) {
  return axis === 'v'
    ? { a: { x: pos, y: from }, b: { x: pos, y: to } }
    : { a: { x: from, y: pos }, b: { x: to, y: pos } };
}

/* ------------------------------------------------------------------ *
 * floor
 * ------------------------------------------------------------------ */

/**
 * Lay out a whole floor.
 *
 * @param program the model's brief
 * @param options { origin: {x, y} }
 * @returns {{ok, ops, warnings, summary}}
 */
export function generateFloor(program, options = {}) {
  const resolved = resolveProgram(program);
  if (!resolved.ok) return { ok: false, ops: [], warnings: [], reason: resolved.reason };

  const warnings = resolved.warnings.slice();
  const origin = options.origin || { x: 0, y: 0 };
  const n = resolved.units.length;

  // Each unit is laid out roughly square, which keeps rooms proportionate.
  const unitSide = snap(Math.sqrt(resolved.units[0].area));
  const corridor = resolved.corridorWidth;

  // Grid the units around a central circulation cross.
  let cols;
  if (resolved.arrangement === 'row' || resolved.arrangement === 'single') cols = n;
  else if (resolved.arrangement === 'double-loaded') cols = Math.ceil(n / 2);
  else cols = Math.ceil(Math.sqrt(n)); // 'corners' and anything unrecognised

  const rows = Math.ceil(n / cols);
  const useCore = resolved.core && rows > 1 && cols > 1;

  /*
   * The circulation gap has to be wide enough to hold the core, or the core
   * ends up straddling the units it is supposed to serve — walls cross, rooms
   * merge, and several of them stop being detected at all.
   */
  const gap = useCore
    ? snap(Math.max(corridor, LIMITS.minRoom.core.width))
    : corridor;

  // Which column/row the gap is inserted before.
  const splitCol = Math.floor(cols / 2);
  const splitRow = Math.floor(rows / 2);

  const placed = [];
  resolved.units.forEach((unit, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);

    const gapX = cols > 1 && col >= splitCol ? gap : 0;
    const gapY = rows > 1 && row >= splitRow ? gap : 0;

    const x = origin.x + col * unitSide + gapX;
    const y = origin.y + row * unitSide + gapY;

    // Units face outward, away from the centre of the floor.
    const outward = rows === 1
      ? 'n'
      : (row < rows / 2 ? 's' : 'n');

    placed.push({
      rect: { x, y, w: unitSide, h: unitSide },
      unit: Object.assign({}, unit, { label: `${unit.name} ${i + 1}` }),
      outward
    });
  });

  const ops = [];
  const rooms = [];

  placed.forEach(({ rect, unit, outward }) => {
    const laid = layoutUnit(rect, unit, resolved, outward);
    laid.warnings.forEach(w => warnings.push(w));
    laid.rooms.forEach(room => rooms.push(room));
  });

  if (useCore) {
    // The core fills the intersection of the circulation cross exactly, so its
    // walls coincide with the units' walls instead of cutting through them.
    rooms.push({
      name: resolved.coreName,
      kind: 'core',
      rect: {
        x: snap(origin.x + splitCol * unitSide),
        y: snap(origin.y + splitRow * unitSide),
        w: gap,
        h: gap
      }
    });
  }

  if (!rooms.length) {
    return { ok: false, ops: [], warnings, reason: 'Nothing could be laid out within the buildable limits.' };
  }

  /*
   * Walls, then names — not a create_room per room.
   *
   * Drawing four walls for each of 29 rooms means ~116 wall segments, most of
   * them duplicating or overlapping a neighbour's. Every one of those goes
   * through `createAvoidingIntersections`, which removes and rebuilds colinear
   * lines, and at that volume the churn intermittently loses a cycle — rooms
   * silently fail to be detected, differently on each run.
   *
   * Emitting each distinct wall ONCE, merged into maximal runs, removes the
   * problem at source: ~20 clean segments instead of 116 overlapping ones.
   * The rooms they enclose are then labelled by the point each one contains.
   */
  mergedWallRuns(rooms).forEach(run => {
    ops.push({
      op: 'add_wall',
      a: { x: run.a.x, y: run.a.y },
      b: { x: run.b.x, y: run.b.y },
      width: resolved.wallThickness
    });
  });

  rooms.forEach(room => {
    ops.push({
      op: 'name_room',
      at: { x: snap(room.rect.x + room.rect.w / 2), y: snap(room.rect.y + room.rect.h / 2) },
      name: room.name
    });
  });

  // --- doors and windows ----------------------------------------------
  rooms.forEach(room => {
    if (room.kind === 'core') return;

    // Bedrooms and bathrooms open onto the unit's interior; living and kitchen
    // open toward the circulation.
    const inward = room.exterior === 'n' ? 'south'
      : room.exterior === 's' ? 'north'
        : room.exterior === 'e' ? 'west'
          : room.exterior === 'w' ? 'east'
            : 'south';

    // Referenced by point, not by name: names are applied as the batch runs
    // and a room finished late would otherwise not be addressable yet.
    const ref = `room@${snap(room.rect.x + room.rect.w / 2)},${snap(room.rect.y + room.rect.h / 2)}`;

    ops.push({
      op: 'add_opening',
      elementType: resolved.doorType,
      target: ref,
      side: room.exterior ? inward : 'south'
    });

    if (room.exterior) {
      ops.push({
        op: 'add_opening',
        elementType: resolved.windowType,
        target: ref,
        side: room.exterior === 'n' ? 'north'
          : room.exterior === 's' ? 'south'
            : room.exterior === 'e' ? 'east' : 'west'
      });
    }
  });

  // --- furniture -------------------------------------------------------
  if (resolved.furnish) {
    rooms.forEach(room => {
      /*
       * Absolute positions, computed here from the room's own rectangle. The
       * generator already knows exactly where every room is, so it does not
       * need to look one up by name — which also means furniture cannot fail
       * because a name has not landed yet.
       */
      const put = (elementType, place) => {
        const m = 30;
        const cx = room.rect.x + room.rect.w / 2;
        const cy = room.rect.y + room.rect.h / 2;
        const north = place.indexOf('n') !== -1;
        const south = place.indexOf('s') !== -1;
        const east = place.indexOf('e') !== -1;
        const west = place.indexOf('w') !== -1;

        ops.push({
          op: 'add_item',
          elementType,
          at: {
            x: snap(east ? room.rect.x + room.rect.w - m * 2 : west ? room.rect.x + m * 2 : cx),
            y: snap(north ? room.rect.y + room.rect.h - m * 2 : south ? room.rect.y + m * 2 : cy)
          },
          rotation: north ? 180 : south ? 0 : east ? 90 : west ? -90 : 0
        });
      };

      switch (room.kind) {
        case 'bedroom':
          put(room.rect.w >= 320 ? 'double bed' : 'bed', 'n');
          put('nightstand', 'ne');
          break;
        case 'bathroom':
          put('toilet', 'n');
          put('shower', 'ne');
          break;
        case 'kitchen':
          put('kitchen', 'n');
          put('sink', 'nw');
          break;
        case 'living':
          put('sofa', 's');
          put('tv', 'n');
          break;
        case 'office':
          // `table` rather than `desk`: the demo catalog's desk is a 4m
          // L-shaped office workstation, which fills a home office wall to
          // wall and reads as a mistake.
          put('table', 'n');
          put('chair', 'center');
          put('bookcase', 'w');
          break;
        case 'dining':
          put('table', 'center');
          put('dining chair', 'e');
          put('dining chair', 'w');
          break;
        case 'closet':
          put('wardrobe', 'n');
          break;
        case 'laundry':
          put('sink', 'n');
          break;
        default:
          break;
      }
    });
  }

  if (resolved.floorTexture) {
    rooms.forEach(room => ops.push({
      op: 'update_room',
      target: `room:${room.name}`,
      property: 'texture',
      value: resolved.floorTexture
    }));
  }

  return {
    ok: true,
    ops,
    warnings,
    summary: {
      units: n,
      rooms: rooms.length,
      arrangement: resolved.arrangement,
      unitSideCm: unitSide,
      wallThickness: resolved.wallThickness,
      corridorWidth: corridor,
      core: useCore,
      furnished: resolved.furnish,
      footprint: {
        width: snap(cols * unitSide + (cols > 1 ? gap : 0)),
        height: snap(rows * unitSide + (rows > 1 ? gap : 0))
      }
    }
  };
}

export default generateFloor;
