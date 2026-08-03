'use strict';

/*
 * The "building program" a model produces when asked for a floorplan.
 *
 * This is a BRIEF, not geometry. The model says how many units there are, how
 * many bedrooms and bathrooms each has, roughly how big they should be and how
 * they are arranged. `src/ai/generate.js` then lays it out deterministically,
 * enforcing minimum room sizes, wall thicknesses, corridor widths and
 * alignment.
 *
 * Splitting it this way is what makes the output coherent. A language model
 * asked to emit 100 room rectangles directly will drift: rooms overlap, walls
 * miss each other by a few centimetres, corridors pinch to nothing. Asked
 * instead for "4 units, 3 beds, 2 baths, 1500 sqft, corners arrangement" it is
 * reliable, and the arithmetic — which it is bad at — becomes code, which is
 * testable.
 *
 * Kept terse for the same reason as the other schemas: Gemini compiles these
 * into a constrained decoder and rejects anything with too many states. All
 * guidance lives in the system instruction.
 */

const num = { type: 'number' };
const str = { type: 'string' };
const bool = { type: 'boolean' };

const ARRANGEMENTS = [
  'corners',        // units in the corners around a central core
  'row',            // units side by side in a single row
  'double-loaded',  // two rows facing each other across a corridor
  'single'          // one unit, no core
];

const UNIT_TYPE = {
  type: 'object',
  propertyOrdering: ['name', 'count', 'bedrooms', 'bathrooms', 'areaSqft', 'areaM2'],
  properties: {
    name: str,
    count: num,
    bedrooms: num,
    bathrooms: num,
    areaSqft: num,
    areaM2: num
  },
  required: ['count', 'bedrooms', 'bathrooms']
};

const PROGRAM_SCHEMA = {
  type: 'object',
  propertyOrdering: [
    'message', 'arrangement', 'units',
    'core', 'coreName',
    'wallThicknessCm', 'corridorWidthCm',
    'bedroomsAlongOneSide', 'furnish',
    'doorType', 'windowType', 'floorTexture', 'styleNote'
  ],
  properties: {
    message: str,
    arrangement: { type: 'string', enum: ARRANGEMENTS },
    units: { type: 'array', items: UNIT_TYPE },

    // A central lift/stair core with circulation to each unit.
    core: bool,
    coreName: str,

    wallThicknessCm: num,
    corridorWidthCm: num,

    // "three beds all along one side" — the bedrooms form a band on the
    // exterior face rather than being scattered.
    bedroomsAlongOneSide: bool,
    furnish: bool,

    doorType: str,
    windowType: str,
    floorTexture: str,
    styleNote: str
  },
  required: ['message', 'arrangement', 'units']
};

module.exports = { PROGRAM_SCHEMA, ARRANGEMENTS };
