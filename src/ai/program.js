import { ARRANGEMENTS } from '../../shared/program-schema';
import { LIMITS } from './generate';

/**
 * The building program as an editable form.
 *
 * `generate.js` accepts a sparse brief and fills the gaps itself, which is
 * right for a model that leaves things out. It is wrong for a person: a form
 * with half its boxes blank does not tell you what you are about to get, and
 * "wall thickness: (empty)" is not something you can react to.
 *
 * So this module is the other half of the same numbers — every field with a
 * concrete value, so the builder shows exactly what will be built, and every
 * field editable, so changing one is a keystroke rather than a re-prompt.
 * `FIELDS` carries the bounds too, which is what lets the form refuse a bad
 * number at the point of entry instead of silently clamping it three layers
 * down.
 */

export const AREA_UNITS = ['sqft', 'm2'];

/** A unit type, fully specified. */
export function defaultUnit(overrides) {
  return Object.assign({
    name: 'Unit',
    count: 1,
    bedrooms: 2,
    bathrooms: 1,
    area: 90,
    areaUnit: 'm2',
    extraRooms: []
  }, overrides || {});
}

export const DEFAULT_PROGRAM = {
  message: '',
  arrangement: 'single',
  units: [defaultUnit()],
  core: false,
  coreName: 'Core',
  wallThicknessCm: LIMITS.wallThickness.default,
  corridorWidthCm: LIMITS.corridorWidth.default,
  bedroomsAlongOneSide: true,
  furnish: true,
  doorType: 'door',
  windowType: 'window',
  floorTexture: '',
  styleNote: ''
};

/*
 * What the builder renders, in order, and what each field will accept.
 *
 * The min/max here are the same numbers `generate.js` clamps to. They are
 * repeated rather than derived for the two style fields that have no LIMITS
 * entry, and read from LIMITS everywhere else so the form and the engine cannot
 * drift apart.
 */
export const FIELDS = {
  layout: [
    {
      key: 'arrangement', label: 'Arrangement', type: 'select', options: ARRANGEMENTS,
      hint: 'How the units sit on the floor'
    },
    { key: 'core', label: 'Central core', type: 'boolean', hint: 'Lifts and stairs at the centre' },
    { key: 'coreName', label: 'Core name', type: 'text', when: p => p.core }
  ],
  style: [
    {
      key: 'wallThicknessCm', label: 'Wall thickness', type: 'number', unit: 'cm',
      min: LIMITS.wallThickness.min, max: LIMITS.wallThickness.max, step: 1
    },
    {
      key: 'corridorWidthCm', label: 'Corridor width', type: 'number', unit: 'cm',
      min: LIMITS.corridorWidth.min, max: LIMITS.corridorWidth.max, step: 5
    },
    { key: 'bedroomsAlongOneSide', label: 'Bedrooms along one side', type: 'boolean' },
    { key: 'furnish', label: 'Furnish the rooms', type: 'boolean' },
    { key: 'doorType', label: 'Door', type: 'catalog', from: 'openings' },
    { key: 'windowType', label: 'Window', type: 'catalog', from: 'openings' },
    { key: 'floorTexture', label: 'Floor texture', type: 'text', hint: 'Leave blank for the default' },
    { key: 'styleNote', label: 'Style note', type: 'text' }
  ],
  unit: [
    { key: 'name', label: 'Name', type: 'text' },
    { key: 'count', label: 'How many', type: 'number', min: 1, max: LIMITS.unitsTotal.max, step: 1 },
    {
      key: 'bedrooms', label: 'Bedrooms', type: 'number',
      min: LIMITS.bedroomsPerUnit.min, max: LIMITS.bedroomsPerUnit.max, step: 1
    },
    {
      key: 'bathrooms', label: 'Bathrooms', type: 'number',
      min: LIMITS.bathroomsPerUnit.min, max: LIMITS.bathroomsPerUnit.max, step: 1
    },
    { key: 'area', label: 'Area', type: 'area' },
    { key: 'extraRooms', label: 'Additional rooms', type: 'list', hint: 'Office, Dining, Laundry…' }
  ]
};

const isNum = v => typeof v === 'number' && isFinite(v);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

const cleanRoomName = name => String(name || '').trim().replace(/\s+/g, ' ').slice(0, 40);

/**
 * Fill in every field of a program, whatever state it arrives in.
 *
 * Takes what a model returned, what a form holds, or a mixture, and produces
 * something with no holes in it. Areas are the one real translation: the model
 * answers in whichever unit the brief used (`areaSqft` or `areaM2`), while the
 * form needs one number and a unit toggle.
 */
export function normalizeProgram(input) {
  const p = input && typeof input === 'object' ? input : {};

  const units = (Array.isArray(p.units) && p.units.length ? p.units : [{}]).map(raw => {
    const u = raw && typeof raw === 'object' ? raw : {};

    let area = DEFAULT_PROGRAM.units[0].area;
    let areaUnit = DEFAULT_PROGRAM.units[0].areaUnit;
    if (isNum(u.area) && u.area > 0 && (u.areaUnit === 'sqft' || u.areaUnit === 'm2')) {
      area = u.area;
      areaUnit = u.areaUnit;
    } else if (isNum(u.areaSqft) && u.areaSqft > 0) {
      area = u.areaSqft;
      areaUnit = 'sqft';
    } else if (isNum(u.areaM2) && u.areaM2 > 0) {
      area = u.areaM2;
      areaUnit = 'm2';
    }

    return defaultUnit({
      name: String(u.name || 'Unit').slice(0, 40),
      count: clamp(Math.round(isNum(u.count) ? u.count : 1), 1, LIMITS.unitsTotal.max),
      bedrooms: clamp(Math.round(isNum(u.bedrooms) ? u.bedrooms : 0),
        LIMITS.bedroomsPerUnit.min, LIMITS.bedroomsPerUnit.max),
      bathrooms: clamp(Math.round(isNum(u.bathrooms) ? u.bathrooms : 0),
        LIMITS.bathroomsPerUnit.min, LIMITS.bathroomsPerUnit.max),
      area: Math.round(area),
      areaUnit,
      extraRooms: (Array.isArray(u.extraRooms) ? u.extraRooms : [])
        .map(cleanRoomName).filter(Boolean).slice(0, 8)
    });
  });

  const total = units.reduce((n, u) => n + u.count, 0);

  const pick = (value, fallback) => (value === undefined || value === null ? fallback : value);

  return {
    message: typeof p.message === 'string' ? p.message : '',
    arrangement: ARRANGEMENTS.indexOf(p.arrangement) !== -1
      ? p.arrangement
      : (total === 1 ? 'single' : 'corners'),
    units,
    // A core needs somewhere to be, and a single unit has no gap to put it in.
    core: total > 1 && pick(p.core, total > 1) !== false,
    coreName: String(pick(p.coreName, DEFAULT_PROGRAM.coreName)).slice(0, 40) || DEFAULT_PROGRAM.coreName,
    wallThicknessCm: clamp(
      Math.round(isNum(p.wallThicknessCm) ? p.wallThicknessCm : LIMITS.wallThickness.default),
      LIMITS.wallThickness.min, LIMITS.wallThickness.max
    ),
    corridorWidthCm: clamp(
      Math.round(isNum(p.corridorWidthCm) ? p.corridorWidthCm : LIMITS.corridorWidth.default),
      LIMITS.corridorWidth.min, LIMITS.corridorWidth.max
    ),
    bedroomsAlongOneSide: pick(p.bedroomsAlongOneSide, true) !== false,
    furnish: pick(p.furnish, true) !== false,
    doorType: String(pick(p.doorType, DEFAULT_PROGRAM.doorType) || DEFAULT_PROGRAM.doorType),
    windowType: String(pick(p.windowType, DEFAULT_PROGRAM.windowType) || DEFAULT_PROGRAM.windowType),
    floorTexture: String(pick(p.floorTexture, '') || ''),
    styleNote: String(pick(p.styleNote, '') || '')
  };
}

/**
 * Apply a model's refinement to the program on screen.
 *
 * Only fields the patch actually carries move. That is the whole point: the
 * user has been editing this form, and "make the walls thicker" has no business
 * resetting the bathroom count they just corrected.
 */
export function mergeProgramPatch(program, patch) {
  const base = normalizeProgram(program);
  if (!patch || typeof patch !== 'object') return base;

  const merged = Object.assign({}, base);

  Object.keys(patch).forEach(key => {
    const value = patch[key];
    if (value === undefined || value === null) return;
    if (key === 'units') return;      // handled below
    if (key === 'message') return;    // the explanation, not a field
    merged[key] = value;
  });

  if (Array.isArray(patch.units) && patch.units.length) {
    // A unit list is replaced whole, but each unit keeps whatever the patch did
    // not mention, so "give unit 2 another bathroom" does not blank its name.
    merged.units = patch.units.map((u, i) => Object.assign({}, base.units[i] || {}, u));
  }

  const out = normalizeProgram(merged);
  out.message = typeof patch.message === 'string' ? patch.message : base.message;
  return out;
}

/**
 * The form's program in the shape `generateFloor` reads.
 *
 * One direction only — the form is the source of truth once it is on screen.
 */
export function programToBrief(program) {
  const p = normalizeProgram(program);
  return {
    message: p.message,
    arrangement: p.arrangement,
    units: p.units.map(u => {
      const unit = {
        name: u.name,
        count: u.count,
        bedrooms: u.bedrooms,
        bathrooms: u.bathrooms,
        extraRooms: u.extraRooms
      };
      if (u.areaUnit === 'sqft') unit.areaSqft = u.area;
      else unit.areaM2 = u.area;
      return unit;
    }),
    core: p.core,
    coreName: p.coreName,
    wallThicknessCm: p.wallThicknessCm,
    corridorWidthCm: p.corridorWidthCm,
    bedroomsAlongOneSide: p.bedroomsAlongOneSide,
    furnish: p.furnish,
    doorType: p.doorType,
    windowType: p.windowType,
    floorTexture: p.floorTexture || undefined,
    styleNote: p.styleNote || undefined
  };
}

/** A one-line reading of the program, for the chat transcript. */
export function describeProgram(program) {
  const p = normalizeProgram(program);
  const total = p.units.reduce((n, u) => n + u.count, 0);
  const parts = p.units.map(u => {
    const bits = [`${u.count}× ${u.name}`, `${u.bedrooms} bed`, `${u.bathrooms} bath`];
    bits.push(u.areaUnit === 'sqft' ? `${u.area} sqft` : `${u.area} m²`);
    if (u.extraRooms.length) bits.push(u.extraRooms.join(', '));
    return bits.join(', ');
  });
  return `${total} unit${total === 1 ? '' : 's'} — ${parts.join('; ')}; ${p.arrangement} arrangement`;
}

export default normalizeProgram;
