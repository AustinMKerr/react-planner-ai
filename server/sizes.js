'use strict';

/*
 * Sizes on plan drawings: square feet and feet-inches for every room and unit.
 *
 * New Era can only print a room's name and m2. So a drawing is made from a throwaway copy of
 * the project in which those are hidden and plain labels stand in their place.
 *
 * Everything is measured on the room outline as drawn: on a plan whose rooms are drawn to the
 * middle of the walls, so are the sizes.
 */

const { readEntry, replaceEntry } = require('./zip');

const UNITS = 'floorplans_units';         // project property: {"unit name": [room ids]}
const CM2_PER_SQFT = 929.0304;
const OUTDOOR = new Set(['balcony', 'outdoor']);

// How New Era sets a label of size 1, in cm. CHAR is on the wide side for its font.
const EM = 1.12, LINE = 1.2 * EM, CHAR = 0.58 * EM, CHAR_BOLD = 0.62 * EM;

const sqft = cm2 => `${Math.round(cm2 / CM2_PER_SQFT).toLocaleString('en-US')} sq ft`;

function feet(cm) {
  const inches = Math.round(cm / 2.54);
  return `${Math.floor(inches / 12)}'-${inches % 12}"`;
}

function area(pts) {
  let sum = 0;
  pts.forEach(([x, y], i) => { const [u, v] = pts[(i + 1) % pts.length]; sum += x * v - u * y; });
  return Math.abs(sum) / 2;
}

function box(pts) {
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Width (nearer the plan's x) and depth of the smallest rectangle around the points. */
function extent(pts) {
  let best;
  const angles = [0, ...pts.map(([x, y], i) => { const [u, v] = pts[(i + 1) % pts.length]; return Math.atan2(v - y, u - x); })];
  for (let angle of angles) {
    angle -= Math.round(angle / (Math.PI / 2)) * (Math.PI / 2);
    const c = Math.cos(angle), s = Math.sin(angle);
    const [x0, y0, x1, y1] = box(pts.map(([x, y]) => [x * c + y * s, y * c - x * s]));
    // Straight on the page wins unless turning really fits better.
    if (!best || (x1 - x0) * (y1 - y0) < best.w * best.d * 0.98) best = { w: x1 - x0, d: y1 - y0 };
  }
  return best;
}

/** "12'-0" x 15'-0"", with "max" when the shape does not fill that rectangle. */
function dimensions(pts, cm2) {
  const { w, d } = extent(pts);
  return `${feet(w)} x ${feet(d)}${cm2 < w * d * 0.97 ? ' max' : ''}`;
}

/** The unit in a room's name: `2A Bath`, `A Bedroom 1`, `Unit 201 - Kitchen`. */
function unitInName(name) {
  const found = /^(?:(unit|apt|apartment|suite|flat)\.?\s+(\w{1,5})|(\d{0,3}[A-Z]|[A-Z]\d{1,4}|\d{3,4}))\s*[-–:]?\s+\S/i.exec(name || '');
  if (!found) return null;
  const code = found[2] || found[3];
  return code === code.toUpperCase() ? `Unit ${code}` : null;
}

function declaredUnits(home) {
  try {
    const units = JSON.parse((home.properties || {})[UNITS] || '{}');
    return units && typeof units === 'object' ? units : {};
  } catch (e) { return {}; }
}

/** [{ name, declared, rooms }]: those declared with edit_units, then those the room names give. */
function unitsOf(home) {
  const rooms = new Map((home.rooms || []).map(r => [r.id, r]));
  const taken = new Set();
  const units = [];
  for (const [name, ids] of Object.entries(declaredUnits(home))) {
    const own = ids.map(id => rooms.get(id)).filter(Boolean);
    own.forEach(r => taken.add(r.id));
    if (own.length) units.push({ name, declared: true, rooms: own });
  }
  const named = new Map();
  for (const room of rooms.values()) {
    const name = !taken.has(room.id) && unitInName(room.name);
    if (!name) continue;
    const key = `${room.level}/${name}`;  // storeys often repeat the same names
    if (!named.has(key)) named.set(key, { name, declared: false, rooms: [] });
    named.get(key).rooms.push(room);
  }
  return units.concat([...named.values()].filter(u => u.rooms.length > 1));
}

const indoor = rooms => rooms.filter(r => !OUTDOOR.has(r.usage));
const total = rooms => rooms.reduce((sum, r) => sum + area(r.points), 0);

/** One entry per storey a unit is on, with the room that carries its heading. */
function unitHeadings(home) {
  const headings = [];
  for (const unit of unitsOf(home)) {
    const inside = indoor(unit.rooms).length ? indoor(unit.rooms) : unit.rooms;
    const levels = new Set(inside.map(r => r.level));
    for (const level of levels) {
      const rooms = inside.filter(r => r.level === level);
      const cm2 = total(rooms);
      headings.push({
        unit: unit.name,
        level,
        area: levels.size > 1 ? `${sqft(cm2)} here, ${sqft(total(inside))} in all` : sqft(cm2),
        size: dimensions(rooms.flatMap(r => r.points), cm2),
        rooms: unit.rooms.filter(r => r.level === level).map(r => r.id),
        host: rooms.reduce((a, b) => (area(b.points) > area(a.points) ? b : a)).id
      });
    }
  }
  return headings;
}

// ---- Placing the text ----

function wrap(text, most) {
  const lines = [];
  // "157 sq ft" and "6'-4" x" stay whole.
  for (const word of String(text || '').trim().split(/\s+(?!(?:sq|ft|x|max)\b)/).filter(Boolean)) {
    const last = lines.length - 1;
    if (last >= 0 && lines[last].length + 1 + word.length <= most) lines[last] += ` ${word}`;
    else lines.push(word);
  }
  return lines;
}

function inside([x, y], pts) {
  let odd = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[j];
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) odd = !odd;
  }
  return odd;
}

/** Whether the rectangle lies in the polygon: its corners do, and no edge passes through it. */
function holds(pts, [x0, y0, x1, y1]) {
  if (![[x0, y0], [x1, y0], [x1, y1], [x0, y1]].every(p => inside(p, pts))) return false;
  return pts.every(([ax, ay], i) => {
    const [bx, by] = pts[(i + 1) % pts.length];
    let from = 0, to = 1;
    for (const [p, q] of [[ax - bx, ax - x0], [bx - ax, x1 - ax], [ay - by, ay - y0], [by - ay, y1 - ay]]) {
      if (p === 0) { if (q <= 0) return true; } else if (p < 0) from = Math.max(from, q / p); else to = Math.min(to, q / p);
    }
    return from >= to;
  });
}

const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

/** What text should keep off, as rectangles: furniture, the swing of doors, and notes. */
function obstacles(home) {
  const found = [];
  for (const f of home.furniture || []) {
    const kind = f.opening && f.opening.kind;
    if (f.visible === false || kind === 'window' || f.elevation >= 200) continue;
    const swing = kind && !f.opening.sliding;
    const w = f.width / 2, d = swing ? f.width : f.depth / 2;
    const c = Math.abs(Math.cos((f.angle || 0) * Math.PI / 180)), s = Math.abs(Math.sin((f.angle || 0) * Math.PI / 180));
    const [x, y] = f.position, rx = w * c + d * s, ry = w * s + d * c;
    found.push({ level: f.level, box: [x - rx, y - ry, x + rx, y + ry] });
  }
  for (const l of home.labels || []) {
    const lines = String(l.text).split('\n'), size = l.size || 24;
    const w = Math.max(...lines.map(t => t.length)) * CHAR * size / 2;
    found.push({ level: l.level, box: [l.position[0] - w, l.position[1] - lines.length * LINE * size, l.position[0] + w, l.position[1] + 0.3 * size] });
  }
  return found;
}

/** The biggest text that fits the room clear of furniture; failing that, over the least of it. */
function place(pts, heading, body, blocks, target) {
  const [x0, y0, x1, y1] = box(pts);
  const middle = [(x0 + x1) / 2, (y0 + y1) / 2];
  const near = blocks.filter(b => overlap(b, [x0, y0, x1, y1]) > 0);
  let fallback;
  for (const scale of [1, 0.85, 0.72, 0.6, 0.5, 0.4, 0.32, 0.25]) {
    if (fallback && scale < 0.6) break;
    const size = target * scale;
    const seen = new Set();
    for (const most of [40, 26, 18, 12, 8]) {
      const top = heading.flatMap(t => wrap(t, Math.max(most, 14)));
      const rest = body.flatMap(t => wrap(t, most));
      const key = [...top, '', ...rest].join('\n');
      if (seen.has(key)) continue;
      seen.add(key);
      const w = Math.max(...top.map(t => t.length * CHAR_BOLD), ...rest.map(t => t.length * CHAR)) * size;
      const lines = top.length + rest.length + (top.length ? 0.5 : 0);
      const h = (lines * LINE + 0.1) * size;
      if (w > x1 - x0 || h > y1 - y0) continue;
      let best;
      for (let i = 0; i <= 12; i++) {
        for (let j = 0; j <= 12; j++) {
          const x = x0 + (x1 - x0 - w) * i / 12, y = y0 + (y1 - y0 - h) * j / 12;
          const spot = [x, y, x + w, y + h];
          const covers = near.reduce((sum, b) => sum + overlap(b, spot), 0) / (w * h);
          const cost = covers * 100 + Math.hypot(x + w / 2 - middle[0], y + h / 2 - middle[1]) / (x1 - x0 + y1 - y0);
          if ((!best || cost < best.cost) && holds(pts, [x + 0.01, y + 0.01, x + w - 0.01, y + h - 0.01])) best = { cost, covers, spot, size, top, rest };
        }
      }
      if (best && best.covers === 0) return best;
      if (best && (!fallback || best.covers < fallback.covers - 0.05)) fallback = best;
    }
  }
  if (fallback) return fallback;
  const size = target * 0.25, lines = heading.length + body.length;  // a sliver of a room
  return { size, top: heading, rest: body, spot: [middle[0], middle[1] - lines * LINE * size / 2, middle[0], middle[1]], tight: true };
}

// ---- The copy that gets drawn ----

/** Pixels per cm the drawing will have, near enough to choose a text size. */
function pixelsPerCm(home, { w, h, region, room, pad = 30, scale }) {
  if (scale) return w / 42 / scale;       // PDF at 1:scale on A3, 42 cm wide
  let view = region && box(region);
  const framed = room && home.rooms.find(r => r.id === room);
  if (framed) {
    const [x0, y0, x1, y1] = box(framed.points);
    view = [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
  }
  if (!view) {
    const pts = [...(home.rooms || []).flatMap(r => r.points), ...(home.walls || []).flatMap(o => [o.start, o.end]),
      ...(home.labels || []).map(l => l.position), ...(home.furniture || []).map(f => f.position)];
    const [x0, y0, x1, y1] = box(pts);
    view = [x0 - 60, y0 - 60, x1 + 60, y1 + 60];
  }
  return Math.min(w / Math.max(1, view[2] - view[0]), h / Math.max(1, view[3] - view[1]));
}

const activeHome = project => project.variants[project.active || 0].home;
const readHome = body => activeHome(JSON.parse(readEntry(body, 'project.json')));

/**
 * The project with sizes written on its rooms, to draw and throw away.
 * `small` names the rooms on the shown storey whose text came out too small to read.
 */
function withSizes(body, view) {
  const project = JSON.parse(readEntry(body, 'project.json'));
  const home = activeHome(project);
  if (!(home.rooms || []).length) return { body, small: [] };

  const ppc = pixelsPerCm(home, view);
  const target = Math.min(17, Math.max(11, view.w / 105)) / EM / ppc;
  const blocks = obstacles(home);
  const headings = new Map(unitHeadings(home).map(u => [u.host, u]));
  const small = [];
  const labels = [];
  let next = home.next_id || 1;
  const write = (lines, bold, size, x, bottom, level) => labels.push({
    id: `t${next++}`, text: lines.join('\n'), position: [x, bottom - 0.3 * size], size, angle: 0, ...(bold && { bold }), ...(level && { level })
  });

  for (const room of home.rooms) {
    const cm2 = area(room.points);
    const unit = headings.get(room.id);
    const on = blocks.filter(b => b.level === room.level).map(b => b.box);
    const spot = place(room.points, unit ? [unit.unit, unit.area, unit.size] : [], [room.name || '', sqft(cm2), dimensions(room.points, cm2)].filter(Boolean), on, target);
    const x = (spot.spot[0] + spot.spot[2]) / 2;
    const step = LINE * spot.size;
    let bottom = spot.spot[1] + spot.top.length * step;
    if (spot.top.length) {
      write(spot.top, true, spot.size, x, bottom, room.level);
      bottom += step / 2;
    }
    write(spot.rest, false, spot.size, x, bottom + spot.rest.length * step, room.level);
    if ((!home.selected_level || room.level === home.selected_level) && spot.size * EM * ppc < 7) small.push(room.name || room.id);
    room.name = '';
    room.area_visible = false;
  }
  home.labels = [...(home.labels || []), ...labels];
  home.next_id = next;
  return { body: replaceEntry(body, 'project.json', Buffer.from(JSON.stringify(project))), small };
}

/** What edit_units answers: every unit, its size and its rooms. */
function listUnits(home) {
  const storeys = new Map((home.levels || []).map(l => [l.id, l.name]));
  return unitHeadings(home).map(({ unit, level, area: a, size, rooms }) => ({ unit, ...(level && { storey: storeys.get(level) || level }), area: a, size, rooms }));
}

module.exports = { withSizes, readHome, listUnits, declaredUnits, unitsOf, area, dimensions, OUTDOOR, UNITS };
