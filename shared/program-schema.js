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
  propertyOrdering: ['name', 'count', 'bedrooms', 'bathrooms', 'areaSqft', 'areaM2', 'extraRooms'],
  properties: {
    name: str,
    count: num,
    bedrooms: num,
    bathrooms: num,
    areaSqft: num,
    areaM2: num,

    /*
     * Rooms beyond the bedrooms, bathrooms, kitchen and living space every unit
     * gets: "Office", "Dining", "Laundry", "Walk-in closet".
     *
     * A flat list of names rather than {name, count} objects, and repetition
     * expresses a count. Nesting objects inside an array inside an array is
     * exactly the shape that pushes Gemini's constrained decoder over its state
     * budget, and two offices is a rarer brief than one.
     */
    extraRooms: { type: 'array', items: str }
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

/*
 * The same shape, with nothing required but `message`.
 *
 * Once a program is on screen as a form the user has been editing, "make the
 * bedrooms bigger" must not silently reset the wall thickness they set by hand.
 * So a refinement returns only the fields it means to change, and the client
 * merges them. It is the same reasoning as edit operations against a plan: the
 * model changes what it was asked to change, and nothing else moves.
 *
 * `units` is the exception — it is replaced wholesale when present, because a
 * per-unit patch language would need element identity, and a unit list is four
 * numbers long.
 */
const PROGRAM_PATCH_SCHEMA = {
  type: 'object',
  propertyOrdering: PROGRAM_SCHEMA.propertyOrdering,
  properties: PROGRAM_SCHEMA.properties,
  required: ['message']
};

module.exports = { PROGRAM_SCHEMA, PROGRAM_PATCH_SCHEMA, ARRANGEMENTS };
