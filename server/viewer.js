'use strict';

/*
 * An interactive page of a saved building: a block model to spin, a plan of each floor and
 * the sizes of every home. It is one HTML file (viewer.html with the plans written into it),
 * so it shows the building as it was when the page was made.
 */

const fs = require('fs');
const path = require('path');
const { area, dimensions, unitsOf, OUTDOOR } = require('./sizes');

const PAGE = fs.readFileSync(path.join(__dirname, 'viewer.html'), 'utf8');
const CM2_PER_SQFT = 929.0304;

const BEDS = /\b(\d+)\s*-?\s*(?:bed(?:room)?s?|br|bd)\b/i;       // `2-bed`, not `Bed 2`
const HOME = /\b(?:studio|penthouse|home|apartment)\b/i;
// In order: the first that matches wins. `room` is one room of a home.
const KINDS = [
  ['room', /\b(bed|bedroom|bath|bathroom|kitchen|living|dining|family|master|primary|nursery|den|closet|wic)\b/i],
  ['court', /\b(court|playground)\b/i],
  ['pool', /\bpool\b/i],
  ['parking', /\b(parking|garage|carport|stalls?)\b/i],
  ['drive', /\b(drive|driveway|aisle|ramp)\b/i],
  ['hall', /\b(hall|lobby|landing|corridor|entry|vestibule|foyer)\b/i],
  ['core', /\b(stairs?|elevators?|lift)\b/i],
  ['outdoor', /\b(patio|terrace|balcony|deck|yard|garden|greenhouse|walkway|porch|setback|roof)\b/i],
  ['shop', /\b(shops?|retail|store|restaurant|cafe)\b/i],
  ['office', /\boffices?\b/i]
];
const BY_USE = { bedroom: 'room', living: 'room', dining: 'room', kitchen: 'room', bathroom: 'room', closet: 'room', laundry: 'room', office: 'office', corridor: 'hall', garage: 'parking', balcony: 'outdoor', outdoor: 'outdoor' };

/** The name without its explanation: `Shop A` of `Shop A (street door) ~810 sf`. */
const shortName = name => String(name || '').split(/\s+[-–]\s+|\s*[,(~]/)[0].trim() || String(name || 'Room').trim();

function kindOf(room) {
  const name = room.name || '', short = shortName(name);
  if (BEDS.test(name)) return 'home';
  const [kind] = KINDS.find(([, words]) => words.test(short)) || [];
  return kind || (HOME.test(name) && 'home') || BY_USE[room.usage] || 'other';
}

/** Square feet that the name itself claims, to set beside what is drawn. */
function planned(name) {
  const found = /([\d,]+)\s*(?:sf|sq\.? ?ft)\b/i.exec(name || '');
  return found ? Number(found[1].replace(/,/g, '')) : null;
}

/** How many storeys a level stands for: 3 for `Floors 2-4 (same plan)`, if there is room for them. */
function repeats(level, next) {
  const found = /\b(?:floors?|levels?|storeys?|stories)\s+(\d+)\s*(?:-|–|to)\s*(\d+)/i.exec(level.name || '');
  const count = found ? found[2] - found[1] + 1 : 1;
  if (count < 2 || count > 200) return 1;
  const step = level.height + (level.floor_thickness || 0);
  return next && level.elevation + count * step > next.elevation + 5 ? 1 : count;
}

const FLAT = new Set(['parking', 'drive', 'outdoor', 'court', 'pool']);

const round = pts => pts.map(p => p.map(Math.round));

function turned(f, pts) {
  const a = (f.angle || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), [x, y] = f.position;
  return round(pts.map(([u, v]) => [x + u * c - v * s, y + u * s + v * c]));
}

function outline(f) {
  const w = f.width / 2, d = f.depth / 2;
  return turned(f, (f.shape && f.shape.outline) || [[-w, -d], [w, -d], [w, d], [-w, d]]);
}

function floorOf(home, level, next, lowest) {
  const here = x => (x.level || lowest) === level.id;
  const rooms = (home.rooms || []).filter(here);
  const spaces = [];
  const add = (name, own, unit) => {
    const inside = own.filter(r => !OUTDOOR.has(r.usage) && kindOf(r) !== 'outdoor');
    const counted = inside.length ? inside : own;
    const isHome = counted.some(r => kindOf(r) === 'home' || (unit && kindOf(r) === 'room'));
    const text = own.map(r => r.name).join(' ');
    const said = BEDS.exec(text);
    const bedrooms = counted.filter(r => r.usage === 'bedroom' || /\bbed(room)?\b/i.test(shortName(r.name))).length;
    const cm2 = counted.reduce((sum, r) => sum + area(r.points), 0);
    const code = name.replace(/^Unit /, '') + ' ';  // `2A Bath` is just `Bath` inside Unit 2A
    const kind = isHome ? 'home' : kindOf(counted[0]);
    spaces.push({
      name,
      kind,
      ...(isHome && { beds: own.length > 1 && bedrooms ? bedrooms : said ? Number(said[1]) : null }),
      sqft: Math.round(cm2 / CM2_PER_SQFT),
      size: dimensions(counted.flatMap(r => r.points), cm2),
      planned: counted.length === 1 ? planned(counted[0].name) : null,
      rooms: own.map(r => ({
        name: own.length > 1 && shortName(r.name).startsWith(code) ? shortName(r.name).slice(code.length) : shortName(r.name),
        full: r.name || '',
        kind: isHome && counted.includes(r) ? 'home' : kindOf(r),
        flat: FLAT.has(kindOf(r)) && !/garage/i.test(r.name),
        pts: round(r.points), sqft: Math.round(area(r.points) / CM2_PER_SQFT), size: dimensions(r.points, area(r.points))
      }))
    });
  };

  const taken = new Set();
  for (const unit of unitsOf(home)) {
    const own = unit.rooms.filter(here);
    if (!own.length) continue;
    own.forEach(r => taken.add(r.id));
    add(unit.name, own, true);
  }
  rooms.filter(r => !taken.has(r.id)).forEach(r => add(shortName(r.name), [r], false));

  const pieces = (home.furniture || []).filter(f => here(f) && f.visible !== false);
  return {
    name: level.name || 'Floor',
    z: level.elevation,
    h: level.height,
    step: level.height + (level.floor_thickness || 0),
    times: repeats(level, next),
    spaces,
    walls: (home.walls || []).filter(here).map(w => [...w.start, ...w.end, w.thickness].map(Math.round)),
    openings: pieces.filter(f => f.opening).map(f => ({
      kind: f.opening.kind === 'window' ? 'window' : 'door', slides: Boolean(f.opening.sliding),
      at: f.position.map(Math.round), angle: f.angle || 0, w: Math.round(f.width), d: Math.round(f.depth)
    })),
    pieces: pieces.filter(f => !f.opening && f.elevation < 200 && f.catalog !== 'solid').map(outline),
    solids: pieces.filter(f => f.catalog === 'solid').map(f => ({ pts: outline(f), z: Math.round(f.elevation), h: Math.round(f.height) })),
    lines: (home.polylines || []).filter(here).map(p => ({ pts: round(p.points), closed: Boolean(p.closed), t: p.thickness || 1, color: p.color || [0, 0, 0], dash: Boolean(p.dash && p.dash !== 'solid') })),
    labels: (home.labels || []).filter(here).map(l => ({ text: l.text, at: l.position.map(Math.round), size: l.size || 24, angle: l.angle || 0 }))
  };
}

function building(home) {
  const levels = (home.levels || []).filter(l => !l.reference).sort((a, b) => a.elevation - b.elevation);
  if (!levels.length) levels.push({ id: 'only', name: 'Floor plan', elevation: 0, height: home.wall_height || 250 });
  return {
    name: home.name || '',
    floors: levels.map((level, i) => floorOf(home, level, levels[i + 1], levels[0].id)).filter(f => f.spaces.length || f.walls.length)
  };
}

/** Project names without what they all begin with: `island`, `deck` of `tower-55ft-island`, `tower-55ft-deck`. */
function optionNames(names) {
  if (names.length < 2) return names;
  const parts = names.map(n => n.split('-'));
  let same = 0;
  while (parts.every(p => p.length > same && p[same] === parts[0][same])) same++;
  return parts.map(p => p.slice(same).join(' ') || 'original');
}

/** @param options [{ project, home }], the first one shown first */
function viewerPage(options, { title, notes = [] } = {}) {
  const names = optionNames(options.map(o => o.project));
  const data = {
    title: title || options[0].home.name || options[0].project,
    made: new Date().toISOString(),
    notes,
    options: options.map((o, i) => ({ label: names[i], ...building(o.home) }))
  };
  // `<` could close the script; the function keeps `$&` in the data from being read as a pattern.
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ');
  const heading = data.title.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return PAGE.replaceAll('{{title}}', () => heading).replace('"{{data}}"', () => json);
}

module.exports = { viewerPage, building, optionNames };
