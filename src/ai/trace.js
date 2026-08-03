/**
 * Phase 2 of blueprint tracing: turn the model's structural description into
 * validated edit operations.
 *
 * All the geometry judgement lives here, on purpose. A vision model reading a
 * floorplan gets the *structure* right — five rooms, this one adjoins that one,
 * the door is on the south wall — and the *coordinates* approximately right. But
 * react-planner detects rooms by finding graph cycles over shared vertices
 * (`Layer.detectAndUpdateAreas`), so two rooms whose shared wall is 3 cm apart
 * produce no rooms at all, just a pile of lines.
 *
 * So this module does the closing work:
 *   - converts image pixels to centimetres and flips the y axis
 *   - clusters near-identical edge coordinates so adjoining rooms genuinely
 *     share a wall line rather than sitting a few centimetres apart
 *   - snaps to a grid
 *   - drops anything degenerate
 *
 * Pure and Gemini-free, so it can be tested against fixture descriptions.
 */

const DEFAULT_GRID_CM = 5;
const DEFAULT_CLUSTER_TOLERANCE_CM = 25;
const MIN_ROOM_SIDE_CM = 60;

/** Round to a grid, so wall coordinates stay tidy numbers. */
const snapToGrid = (value, grid) => Math.round(value / grid) * grid;

/**
 * Collapse near-identical coordinates onto one shared value.
 *
 * This is the single most important step. Rooms drawn side by side in a
 * blueprint come back with edges at, say, x=401.3 and x=398.8; left alone that
 * is two parallel walls 2.5 cm apart and neither room closes. Clustering makes
 * both exactly 400.
 *
 * @returns {(value: number) => number} mapper from raw to canonical
 */
export function buildCoordinateSnapper(values, tolerance, grid) {
  const sorted = values.slice().sort((a, b) => a - b);
  const clusters = [];

  sorted.forEach(value => {
    const last = clusters[clusters.length - 1];
    if (last && value - last[last.length - 1] <= tolerance) last.push(value);
    else clusters.push([value]);
  });

  // Each cluster collapses to its mean, then snaps to the grid.
  const canonical = clusters.map(cluster => {
    const mean = cluster.reduce((s, v) => s + v, 0) / cluster.length;
    return { min: cluster[0], max: cluster[cluster.length - 1], value: snapToGrid(mean, grid) };
  });

  return raw => {
    for (let i = 0; i < canonical.length; i++) {
      const c = canonical[i];
      if (raw >= c.min - 1e-6 && raw <= c.max + 1e-6) return c.value;
    }
    return snapToGrid(raw, grid);
  };
}

/**
 * Work out centimetres per image pixel.
 *
 * Preference order: an explicit ratio from the model, then a dimension it
 * actually read off the drawing, then a user-supplied overall width. Never a
 * silent guess — `ok: false` means the caller has to ask.
 */
export function resolveScale(description, options = {}) {
  const scale = description.scale || {};

  if (options.overallWidthCm && options.tracedPixelWidth > 0) {
    return {
      ok: true,
      cmPerPx: options.overallWidthCm / options.tracedPixelWidth,
      source: 'user',
      note: `Scaled so the whole plan is ${Math.round(options.overallWidthCm)}cm wide.`
    };
  }

  if (scale.source !== 'none' && typeof scale.pixelsPerCm === 'number' && scale.pixelsPerCm > 0) {
    return { ok: true, cmPerPx: 1 / scale.pixelsPerCm, source: scale.source, note: scale.note };
  }

  const ref = scale.reference;
  if (scale.source !== 'none' && ref && ref.a && ref.b && ref.lengthCm > 0) {
    const px = Math.sqrt(
      Math.pow(ref.a.x - ref.b.x, 2) + Math.pow(ref.a.y - ref.b.y, 2)
    );
    if (px > 1) {
      return {
        ok: true,
        cmPerPx: ref.lengthCm / px,
        source: scale.source,
        note: ref.label ? `Read "${ref.label}" off the drawing.` : scale.note
      };
    }
  }

  return {
    ok: false,
    reason:
      'I could not find a dimension or scale bar on the drawing, so I do not know ' +
      'how big this is.'
  };
}

/** Pixel bounding box of everything the model reported. */
export function describedPixelBounds(description) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const seen = pt => {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  };

  (description.rooms || []).forEach(room => {
    if (room.shape === 'polygon' && Array.isArray(room.polygon)) {
      room.polygon.forEach(seen);
    } else if (room.rect) {
      seen({ x: room.rect.x, y: room.rect.y });
      seen({ x: room.rect.x + room.rect.width, y: room.rect.y + room.rect.height });
    }
  });

  if (!isFinite(minX)) return null;
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/**
 * Convert a described plan into edit operations.
 *
 * @param description  the model's phase-1 output
 * @param options      { imageHeight, origin: {x, y}, gridCm, clusterToleranceCm,
 *                       overallWidthCm, catalogTypes: {items:Set, openings:Set} }
 * @returns {{ok, ops, warnings, scale, bounds}}
 */
export function traceToOps(description, options = {}) {
  const warnings = [];
  const grid = options.gridCm || DEFAULT_GRID_CM;
  const tolerance = options.clusterToleranceCm || DEFAULT_CLUSTER_TOLERANCE_CM;

  const rooms = (description.rooms || []).filter(r => r && r.name);
  if (!rooms.length) {
    return { ok: false, ops: [], warnings, reason: 'No rooms were found in that image.' };
  }

  const pixelBounds = describedPixelBounds(description);
  if (!pixelBounds || pixelBounds.width <= 0) {
    return { ok: false, ops: [], warnings, reason: 'The traced rooms had no usable extent.' };
  }

  const scale = resolveScale(description, {
    overallWidthCm: options.overallWidthCm,
    tracedPixelWidth: pixelBounds.width
  });
  if (!scale.ok) {
    return { ok: false, ops: [], warnings, needsScale: true, reason: scale.reason, pixelBounds };
  }

  const s = scale.cmPerPx;
  const origin = options.origin || { x: 0, y: 0 };

  /*
   * Image y grows downward; the plan's y grows north. Flipping around the
   * described bounds (rather than the image height) also trims whitespace, so
   * the plan lands where the user is looking instead of somewhere off-canvas.
   */
  const toModel = pt => ({
    x: origin.x + (pt.x - pixelBounds.minX) * s,
    y: origin.y + (pixelBounds.maxY - pt.y) * s
  });

  // Gather every edge coordinate first so clustering sees the whole plan.
  const xs = [];
  const ys = [];
  const converted = rooms.map(room => {
    if (room.shape === 'polygon' && Array.isArray(room.polygon) && room.polygon.length >= 3) {
      const points = room.polygon.map(toModel);
      points.forEach(p => { xs.push(p.x); ys.push(p.y); });
      return { name: room.name, shape: 'polygon', points };
    }
    if (!room.rect) return null;

    const a = toModel({ x: room.rect.x, y: room.rect.y });
    const b = toModel({ x: room.rect.x + room.rect.width, y: room.rect.y + room.rect.height });
    const box = {
      minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
      minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y)
    };
    xs.push(box.minX, box.maxX);
    ys.push(box.minY, box.maxY);
    return { name: room.name, shape: 'rect', box };
  }).filter(Boolean);

  const snapX = buildCoordinateSnapper(xs, tolerance, grid);
  const snapY = buildCoordinateSnapper(ys, tolerance, grid);

  const ops = [];
  const placedRooms = [];

  converted.forEach(room => {
    if (room.shape === 'rect') {
      const minX = snapX(room.box.minX);
      const maxX = snapX(room.box.maxX);
      const minY = snapY(room.box.minY);
      const maxY = snapY(room.box.maxY);
      const width = maxX - minX;
      const height = maxY - minY;

      if (width < MIN_ROOM_SIDE_CM || height < MIN_ROOM_SIDE_CM) {
        warnings.push(`Skipped "${room.name}" — it came out too small to be a room.`);
        return;
      }

      ops.push({
        op: 'create_room',
        rect: { x: minX, y: minY, width, height },
        name: room.name,
        note: 'traced from image'
      });
      placedRooms.push({ name: room.name, bbox: [minX, minY, maxX, maxY] });
      return;
    }

    // Non-rectangular: walls, one per edge, snapped the same way.
    const points = room.points.map(p => ({ x: snapX(p.x), y: snapY(p.y) }));
    let emitted = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      if (Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1) continue; // collapsed edge
      ops.push({ op: 'add_wall', a, b, note: `traced: ${room.name}` });
      emitted++;
    }
    if (emitted < 3) {
      warnings.push(`Skipped "${room.name}" — its outline collapsed when squared up.`);
      return;
    }
    const bx = points.map(p => p.x);
    const by = points.map(p => p.y);
    placedRooms.push({
      name: room.name,
      bbox: [Math.min(...bx), Math.min(...by), Math.max(...bx), Math.max(...by)],
      polygon: true
    });
  });

  if (!ops.length) {
    return { ok: false, ops: [], warnings, reason: 'Nothing survived squaring the trace up.' };
  }

  const roomNames = new Set(placedRooms.map(r => r.name));
  const knownItems = options.catalogTypes && options.catalogTypes.items;
  const knownOpenings = options.catalogTypes && options.catalogTypes.openings;

  (description.openings || []).forEach(opening => {
    if (!opening || !roomNames.has(opening.room)) return;
    if (knownOpenings && !knownOpenings.has(opening.type)) {
      warnings.push(`Left out a "${opening.type}" — no such type in the catalog.`);
      return;
    }
    const op = {
      op: 'add_opening',
      elementType: opening.type,
      target: `room:${opening.room}`,
      side: opening.side,
      note: 'traced from image'
    };
    if (typeof opening.offset === 'number') {
      op.offset = Math.min(Math.max(opening.offset, 0), 1);
    }
    ops.push(op);
  });

  (description.items || []).forEach(item => {
    if (!item || !roomNames.has(item.room)) return;
    if (knownItems && !knownItems.has(item.type)) {
      warnings.push(`Left out a "${item.type}" — no such type in the catalog.`);
      return;
    }
    const op = { op: 'add_item', elementType: item.type, note: 'traced from image' };

    if (item.at && typeof item.at.x === 'number' && typeof item.at.y === 'number') {
      const p = toModel(item.at);
      op.at = { x: snapToGrid(p.x, grid), y: snapToGrid(p.y, grid) };
    } else {
      op.anchor = { ref: `room:${item.room}`, place: 'center' };
    }
    if (typeof item.rotation === 'number') op.rotation = item.rotation;
    ops.push(op);
  });

  return {
    ok: true,
    ops,
    warnings,
    scale,
    rooms: placedRooms,
    bounds: {
      minX: origin.x,
      minY: origin.y,
      maxX: origin.x + pixelBounds.width * s,
      maxY: origin.y + pixelBounds.height * s
    }
  };
}

export default traceToOps;
