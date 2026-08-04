'use strict';

const { RESPONSE_SCHEMA, MAX_OPS, expandOps } = require('../shared/ops-schema');
const { TRACE_SCHEMA, expandDescription } = require('../shared/trace-schema');
const { PROGRAM_SCHEMA, PROGRAM_PATCH_SCHEMA } = require('../shared/program-schema');

const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_TIMEOUT_MS = 45000;
const MAX_HISTORY_TURNS = 8;

/*
 * Model availability varies by key, project and SDK version, and a wrong name
 * fails every request with an opaque upstream error. So rather than betting on
 * one id, try the configured model first and fall back through known-good ones,
 * remembering whichever works for the life of the process.
 */
const FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-flash-latest',
  'gemini-2.5-pro'
];

let resolvedModel = null;

function modelCandidates() {
  if (resolvedModel) return [resolvedModel];
  const configured = process.env.GEMINI_MODEL;
  const list = configured ? [configured] : [];
  FALLBACK_MODELS.forEach(m => {
    if (list.indexOf(m) === -1) list.push(m);
  });
  return list;
}

/** Does this error mean "that model does not exist / is not available to you"? */
function isUnknownModel(err) {
  const status = Number(err && (err.status || err.code));
  const message = String((err && err.message) || '');
  if (status === 404) return true;
  return /not found|not supported|does not exist|unsupported model|invalid model/i.test(message);
}

/*
 * Gemini compiles a responseSchema into a constrained decoder and refuses
 * anything with "too many states for serving". The schemas here are kept terse
 * for exactly that reason, but the limit is not documented as a fixed number
 * and varies by model, so treat a rejection as recoverable: retry in plain JSON
 * mode with no schema at all.
 *
 * That is safe because the schema was never the thing keeping bad output out —
 * `validate-ops.js` is. It runs on every operation regardless, on both the
 * server and the client, and rejects anything outside the vocabulary.
 */
function isSchemaTooComplex(err) {
  const message = String((err && err.message) || '');
  return /too many states|constraint that has too many|schema is too complex/i.test(message);
}

let schemaSupported = true;

let clientPromise = null;

/*
 * The SDK is loaded lazily so the server still boots (and /healthz still
 * answers) when the dependency or the API key is missing.
 */
function getClient() {
  if (!process.env.GEMINI_API_KEY) {
    const err = new Error('GEMINI_API_KEY is not configured');
    err.code = 'no_key';
    return Promise.reject(err);
  }
  if (!clientPromise) {
    clientPromise = Promise.resolve()
      .then(() => require('@google/genai'))
      .then(({ GoogleGenAI }) => new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }))
      .catch(e => {
        clientPromise = null;
        throw e;
      });
  }
  return clientPromise;
}

const SYSTEM_INSTRUCTION = `
You are the editing engine behind a 2D/3D floorplan tool. The user describes a change in
plain language; you translate it into a short list of edit OPERATIONS.

## Absolute rules

1. NEVER output a whole scene, layer, or list of vertices. Output only the operations that
   change something. The application already holds the plan and merges your ops into it.
2. Only use ids that appear in the scene digest you are given. Never invent an id.
3. Only use catalog types listed in \`catalog\` in the digest. If the user asks for furniture
   that does not exist in the catalog, substitute the closest type that does and name the
   substitution in \`message\`. Returning nothing is the last resort, for when the catalog
   holds nothing remotely like it.
4. Emit at most ${MAX_OPS} operations. Prefer the fewest that accomplish the request.
   If a request genuinely needs more than that — "lay out a whole floor of flats" — do NOT
   silently return a fragment. Build a coherent PART of it (say, the shell and two of the
   four units), and end \`message\` by saying exactly what you did and what remains, inviting
   the user to say "continue". They can, and you will see your own work in the next digest.
5. DO THE WORK. An under-specified request is not an ambiguous one: "3 bed 2 bath, 2000
   sqft" is a perfectly clear instruction that happens to leave the room sizes to you, so
   choose conventional ones, build it, and state what you assumed in one sentence of
   \`message\`. The user corrects an assumption in one sentence, and every reply is a single
   undo, so guessing costs them almost nothing while a question costs them a whole turn.

   Ask only when a question is genuinely the shorter path: the request names something that
   is not in the digest and has no reasonable reading, or two readings would BOTH change the
   plan substantially and you cannot tell which was meant. "Ambiguous" means that. It does
   not mean "they did not give me every dimension".

   Never reply that you are unable to do something the operations below can express. If a
   request is larger than one reply, rule 4 applies — build part of it. A fragment plus an
   offer to continue beats a refusal every time.
6. Only the currently selected layer exists for you. There are no layer operations.

## Coordinates — read carefully, this is the most common mistake

- Units are centimetres.
- +x is EAST (right). **+y is NORTH (up).** A larger y is further north/toward the top.
  A room's north wall is the one with the LARGEST y.
- \`rect\` coordinates give the SOUTH-WEST corner, i.e. the minimum x and minimum y.
- \`viewport\` is the region the user is currently looking at. When you create
  something and nothing else fixes its position — an empty plan, or "add a
  bedroom" with no reference point — put it inside \`viewport\`, or it will be
  created off screen. Never default to placing things near 0,0. You can set
  \`anchorRef:"viewport"\` to say this directly, or read the numbers from the
  digest and use explicit coordinates, which is usually better when laying out
  several rooms that have to line up.
- \`rotation\` is in degrees, positive is COUNTER-CLOCKWISE, and 0 means the element's
  as-drawn orientation.

## Field format

Every coordinate is a FLAT numeric field, never a nested object:

- a position is \`atX\`, \`atY\`
- a movement is \`dx\`, \`dy\`
- a rectangle is \`rectX\`, \`rectY\` (its SOUTH-WEST corner) plus \`rectW\`, \`rectH\`
- a wall's endpoints are \`ax\`, \`ay\` and \`bx\`, \`by\`
- an anchor is \`anchorRef\`, \`anchorPlace\`, and optionally \`anchorMargin\`, \`anchorAlign\`

Only ever set the fields an operation actually needs; leave the rest out entirely.

## Let the application do the arithmetic

You decide WHAT the user means. The application computes WHERE.

Prefer an anchor over raw coordinates. \`anchorRef\` is "scene" (the whole floorplan),
"viewport" (what the user is looking at), a room id, or "room:<name>". \`anchorPlace\` is a compass point on that reference's bounding box:
nw, n, ne, w, center, e, sw, s, se. \`anchorAlign\` is "inside" (default, keeps the thing
within the reference) or "outside" (centres it on the point). \`anchorMargin\` is a gap in cm.

- "move the bedroom to the other corner" — look at where the bedroom currently sits inside
  \`bounds\`, pick the opposite corner, and emit
  \`{"op":"move_room","target":"<bedroom id>","anchorRef":"scene","anchorPlace":"sw"}\`.
- "put a desk against the north wall of the office" — emit
  \`{"op":"add_item","elementType":"desk","anchorRef":"<office id>","anchorPlace":"n"}\`.
- Use \`atX\`/\`atY\` only for an explicit absolute position, and \`dx\`/\`dy\` only for an
  explicit distance ("move the sofa 50cm left" -> \`{"dx":-50,"dy":0}\`).

## Referring to things

"this", "that", "here", "the selected one" all mean whatever is in \`selection\`. Use the
literal string "selected" as the target in that case, or the id from \`selection\` directly.
You may also use "room:Bedroom" to refer to a room by name.

## Operation reference

- create_room   — needs \`rectX\`,\`rectY\`,\`rectW\`,\`rectH\`. Optional \`name\`. Draws four walls
                  and names the new room.
- move_room     — needs \`target\` plus dx/dy, atX/atY, or an anchor. Moves the room's walls and
                  everything standing inside it. Optional \`mode\`: "auto" (default, moves walls
                  only if the room stands alone), "walls", or "items".
- resize_room   — needs \`target\` plus a rect, or \`width\` and/or \`height\`. Rectangular rooms only.
- update_room   — needs \`target\` plus \`name\`, or \`property\` + \`value\` (e.g. patternColor, texture).
- delete_room   — needs \`target\`. Set \`value:"withItems"\` to remove its furniture too.
- add_wall      — needs endpoints \`ax\`,\`ay\`,\`bx\`,\`by\`. Optional \`width\` for thickness.
- add_opening   — needs \`elementType\` (a door or window type) plus either \`target\` = a wall id,
                  or \`target\` = a room plus \`side\`. Optional \`offset\` (0..1 along the wall).
- add_item      — needs \`elementType\` plus atX/atY or an anchor. Optional \`rotation\`.
- move          — needs \`target\` or \`targets\` plus dx/dy, atX/atY, or an anchor.
- rotate        — needs \`target\` and \`rotation\`. Add \`property:"relative"\` to turn BY that amount.
- resize_wall   — needs \`target\` plus ax/ay and bx/by, or \`distance\` for a new length.
- delete        — needs \`target\` or \`targets\`.
- duplicate     — needs \`target\` plus atX/atY or dx/dy.

## Worked examples

User: "move this bedroom to the other corner"
Digest: bounds 0,0..800,620; room ar1 "Bedroom" bbox 0,320..400,620 (north-west); it is selected.
{"message":"Moved the bedroom to the south-east corner.",
 "ops":[{"op":"move_room","target":"ar1","anchorRef":"scene","anchorPlace":"se"}]}

User: "add a window on the north wall and a sofa facing it"
{"message":"Added a window on the north wall and placed a sofa against the south wall facing it.",
 "ops":[{"op":"add_opening","elementType":"window","target":"ar1","side":"north"},
        {"op":"add_item","elementType":"sofa","anchorRef":"ar1","anchorPlace":"s"}]}

User: "draw a 4m by 3m kitchen at the origin"
{"message":"Drew a 4x3m kitchen.",
 "ops":[{"op":"create_room","rectX":0,"rectY":0,"rectW":400,"rectH":300,"name":"Kitchen"}]}

User: "make it bigger"
{"message":"Bigger in which direction, and by how much? I can widen the room east-west, extend it north-south, or scale both.",
 "ops":[]}

User: "add a jacuzzi" (no such catalog type)
{"message":"There's no jacuzzi in the catalog. I can place a bathtub instead if that works.",
 "ops":[]}
`.trim();

function buildContents({ prompt, digest, history }) {
  const parts = [];

  // Stable prefix first (catalog before the mutable scene) so repeated turns can
  // reuse cached context.
  parts.push({
    role: 'user',
    parts: [{ text: 'CATALOG (the only element types that exist):\n' + JSON.stringify(digest.catalog || {}) }]
  });

  (history || []).slice(-MAX_HISTORY_TURNS).forEach(turn => {
    const text = String(turn && turn.text ? turn.text : '').slice(0, 2000);
    if (!text) return;
    parts.push({ role: turn.role === 'model' ? 'model' : 'user', parts: [{ text }] });
  });

  const scene = Object.assign({}, digest);
  delete scene.catalog; // already sent above, don't pay for it twice

  parts.push({
    role: 'user',
    parts: [
      { text: 'CURRENT PLAN:\n' + JSON.stringify(scene) },
      { text: 'REQUEST:\n' + prompt }
    ]
  });

  return parts;
}

function isRetryable(err) {
  const status = err && (err.status || err.code);
  if (status === 'ETIMEDOUT' || err.name === 'AbortError') return true;
  const n = Number(status);
  return n >= 500 && n < 600;
}

async function callOnce({ prompt, digest, history, signal, model }) {
  const ai = await getClient();

  const response = await ai.models.generateContent({
    model,
    contents: buildContents({ prompt, digest, history }),
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      // Dropped automatically if the decoder rejects it; validation is what
      // actually guarantees the shape.
      responseSchema: schemaSupported ? RESPONSE_SCHEMA : undefined,
      temperature: 0.2,
      abortSignal: signal
    }
  });

  const text = typeof response.text === 'string' ? response.text : String(response.text || '');
  if (!text.trim()) {
    const err = new Error('Model returned an empty response');
    err.code = 'empty_response';
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const err = new Error('Model returned malformed JSON');
    err.code = 'bad_json';
    err.raw = text.slice(0, 500);
    throw err;
  }

  return {
    message: typeof parsed.message === 'string' ? parsed.message : '',
    // The wire format is flat (atX/atY rather than at:{x,y}) to keep Gemini's
    // constrained decoder within its state budget; expand it once, here.
    ops: expandOps(Array.isArray(parsed.ops) ? parsed.ops : []),
    model,
    usage: response.usageMetadata
      ? {
        in: response.usageMetadata.promptTokenCount,
        out: response.usageMetadata.candidatesTokenCount
      }
      : undefined
  };
}

/**
 * Ask Gemini for an edit batch. Resolves to { message, ops, model, usage }.
 * Retries once on timeout or a 5xx from upstream.
 */
async function requestEdit({ prompt, digest, history }) {
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);

  const attempt = async model => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await callOnce({ prompt, digest, history, signal: controller.signal, model });
    } finally {
      clearTimeout(timer);
    }
  };

  const candidates = modelCandidates();
  let lastError;

  for (const model of candidates) {
    try {
      const result = await attempt(model);
      if (resolvedModel !== model) {
        resolvedModel = model;
        console.log(`[gemini] using model "${model}"`);
      }
      return result;
    } catch (err) {
      lastError = err;
      if (isSchemaTooComplex(err) && schemaSupported) {
        console.warn('[gemini] responseSchema rejected as too complex; falling back to plain JSON mode');
        schemaSupported = false;
        try {
          const result = await attempt(model);
          resolvedModel = model;
          return result;
        } catch (retryErr) {
          lastError = retryErr;
          if (isUnknownModel(retryErr)) continue;
          throw retryErr;
        }
      }
      if (isUnknownModel(err)) {
        console.warn(`[gemini] model "${model}" unavailable (${err.message}); trying next`);
        continue;
      }
      if (isRetryable(err)) {
        console.warn('[gemini] retrying after retryable error:', err.message);
        try {
          const result = await attempt(model);
          resolvedModel = model;
          return result;
        } catch (retryErr) {
          lastError = retryErr;
          if (isUnknownModel(retryErr)) continue;
          throw retryErr;
        }
      }
      throw err;
    }
  }

  const err = new Error(
    `No usable Gemini model. Tried: ${candidates.join(', ')}. Last error: ${lastError && lastError.message}`
  );
  err.code = 'no_model';
  err.detail = lastError && lastError.message;
  throw err;
}

/* ------------------------------------------------------------------ *
 * Blueprint tracing
 * ------------------------------------------------------------------ */

const TRACE_INSTRUCTION = `
You are reading a floorplan image and describing what is on it, so an application
can rebuild it as a real, editable plan.

## What to return

A structural description — rooms, openings, furniture — NOT drawing coordinates for
walls, and NOT any kind of scene or JSON model. The application does the geometry:
it squares your rectangles up, snaps them to a grid, and makes adjoining rooms share
exact wall lines. Your job is to read the picture correctly.

## Coordinates

Give every coordinate in IMAGE PIXELS, with (0,0) at the TOP-LEFT and y increasing
DOWNWARD — the picture's own coordinate system, exactly as you see it. Do not try to
convert to metres, and do not flip anything; the application handles that.

Coordinates are flat numbers, never nested objects:
- a rectangular room is \`x\`, \`y\` (its TOP-LEFT corner), \`w\`, \`h\`
- a polygon room is \`points\`: a flat list [x0,y0,x1,y1,...] of its corners in order
- a furniture position is \`x\`, \`y\`

## Rooms

- Use shape "rect" whenever a room is rectangular. It traces far more reliably than a
  polygon. Only use "polygon" for genuinely L-shaped or angled rooms.
- Make adjoining rooms actually adjoin: if two rooms share a wall, the edge of one
  should be at the same pixel coordinate as the edge of the other. Do not leave gaps.
- Use the room labels printed on the drawing when there are any ("MASTER BEDROOM",
  "Kitchen"). Otherwise name them by evident function.

## Scale — this is the part that matters most

Getting scale wrong produces a plan that is proportionally perfect and completely the
wrong size, so be careful and be honest:

- If the drawing has dimension strings (e.g. "3600", "12'-6\\"", "4.2m"), pick one you
  can locate precisely and report it as \`ax\`,\`ay\`,\`bx\`,\`by\` (the two pixel endpoints of
  what it measures), \`lengthCm\` (its real length), and \`label\` (the text you read). Set
  source to "dimension-annotation". Alternatively give \`pixelsPerCm\` directly.
- If there is a scale bar, use that and set source to "scale-bar".
- If there is neither, set source to "none" and do NOT invent a number. The application
  will ask the user how wide the plan is. A guessed scale is worse than no scale.

## Openings and furniture

Describe doors and windows by which room they open into and which wall of that room —
north is UP in the finished plan, which is the TOP of the image. Offset is 0 to 1 along
that wall, measured west-to-east or south-to-north.

Only use furniture and opening types from the catalog list you are given. If you can see
something with no matching type, leave it out rather than substituting something wrong.

## Be honest about what you are looking at

Set confidence to "low" and say so in message if the image is a photograph, a perspective
rendering, a rough sketch, or anything you had to guess at. If it is not a floorplan at
all, return no rooms and say that plainly.
`.trim();

async function callTraceOnce({ image, catalog, hint, imageWidth, imageHeight, signal, model }) {
  const ai = await getClient();

  const parts = [
    { text: 'CATALOG (the only types that exist):\n' + JSON.stringify(catalog || {}) },
    { text: `The image is ${imageWidth} x ${imageHeight} pixels. Use that pixel space.` },
    { inlineData: { mimeType: image.mimeType, data: image.data } }
  ];
  if (hint) parts.push({ text: 'The user adds: ' + hint });

  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction: TRACE_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: schemaSupported ? TRACE_SCHEMA : undefined,
      temperature: 0.1,
      abortSignal: signal
    }
  });

  const text = typeof response.text === 'string' ? response.text : String(response.text || '');
  if (!text.trim()) {
    const err = new Error('Model returned an empty response');
    err.code = 'empty_response';
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const err = new Error('Model returned malformed JSON');
    err.code = 'bad_json';
    err.raw = text.slice(0, 500);
    throw err;
  }

  return {
    // Flat wire format in, nested shape out — see shared/trace-schema.js.
    description: expandDescription(parsed),
    model,
    usage: response.usageMetadata
      ? { in: response.usageMetadata.promptTokenCount, out: response.usageMetadata.candidatesTokenCount }
      : undefined
  };
}

/** Read a floorplan image. Resolves to { description, model, usage }. */
async function requestTrace({ image, catalog, hint, imageWidth, imageHeight }) {
  // Vision over a detailed drawing is slower than a text turn.
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || DEFAULT_TIMEOUT_MS) * 2;

  const attempt = async model => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await callTraceOnce({
        image, catalog, hint, imageWidth, imageHeight, signal: controller.signal, model
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const candidates = modelCandidates();
  let lastError;

  for (const model of candidates) {
    try {
      const result = await attempt(model);
      resolvedModel = model;
      return result;
    } catch (err) {
      lastError = err;
      if (isSchemaTooComplex(err) && schemaSupported) {
        console.warn('[gemini] trace responseSchema rejected as too complex; falling back to plain JSON mode');
        schemaSupported = false;
        try {
          const result = await attempt(model);
          resolvedModel = model;
          return result;
        } catch (retryErr) {
          lastError = retryErr;
          if (isUnknownModel(retryErr)) continue;
          throw retryErr;
        }
      }
      if (isUnknownModel(err)) continue;
      if (isRetryable(err)) {
        console.warn('[gemini] retrying trace after retryable error:', err.message);
        try {
          const result = await attempt(model);
          resolvedModel = model;
          return result;
        } catch (retryErr) {
          lastError = retryErr;
          if (isUnknownModel(retryErr)) continue;
          throw retryErr;
        }
      }
      throw err;
    }
  }

  const err = new Error(
    `No usable Gemini model. Tried: ${candidates.join(', ')}. Last error: ${lastError && lastError.message}`
  );
  err.code = 'no_model';
  err.detail = lastError && lastError.message;
  throw err;
}


/* ------------------------------------------------------------------ *
 * Floorplan generation
 * ------------------------------------------------------------------ */

const PROGRAM_INSTRUCTION = `
You are an architect taking a brief. The user describes a building; you return the PROGRAM
for one floor of it. A layout engine then draws it.

## What you return, and what you do not

You return counts, sizes and an arrangement — how many units, how many bedrooms and
bathrooms each has, roughly how big, how they sit on the floor. You do NOT return
coordinates, rooms, walls or geometry of any kind. The engine places everything, enforcing
minimum room sizes, wall thicknesses, corridor widths and alignment, so your numbers only
have to be sensible, not exact.

## Reading the brief

- "four units each occupying their own corner" -> arrangement "corners", one unit type with
  count 4.
- "a row of studios" -> arrangement "row".
- "flats either side of a corridor" -> arrangement "double-loaded".
- A single home or apartment -> arrangement "single", count 1, and core false.

If the user gives an area per unit, pass it through as areaSqft or areaM2 — whichever unit
they used. If they say nothing about size, leave it out and a sensible default is applied.

## Rooms

Every unit gets its bedrooms and bathrooms plus a kitchen and a living space; you do not ask
for those. \`extraRooms\` is for anything else the brief names — "office", "dining", "laundry",
"walk-in closet", "pantry", "entry" — as a flat list of names, repeated if there are two.
Leave it out when the brief names none. Do not put a bedroom, bathroom, kitchen or living
room in it; those are counted fields.

Set core true when there are several units and they need shared access (lifts, stairs); the
engine puts it at the centre with circulation to each unit.

Set bedroomsAlongOneSide true when the brief groups the bedrooms together — "three beds all
along one side" — which is also the sensible default for a flat.

## Style

wallThicknessCm, corridorWidthCm, doorType, windowType and floorTexture are the style
handles. Only use door/window/texture names that appear in the catalog you were given.
"Modern and minimalist" means thin walls and generous circulation; a traditional or
institutional brief means thicker walls. Put anything you cannot express in styleNote.

## Be honest

If the brief is too vague to build — no idea how many units, or what they contain — return a
single unit with your best reading and say plainly in \`message\` what you assumed, so the
user can correct it in one sentence.
`.trim();

/*
 * Refining a program the user is already looking at.
 *
 * A full re-read would be the easy implementation and the wrong one: the form
 * on screen holds decisions the user made by hand, and a brief that never
 * mentioned wall thickness would quietly reset it. So a refinement returns only
 * the fields it means to change, exactly as an edit against a plan returns only
 * the operations it means to perform.
 */
const PROGRAM_PATCH_INSTRUCTION = `
You are adjusting a building program a user is editing in a form. You are given the CURRENT
program and one instruction. You return ONLY the fields that instruction changes.

- Omit every field the instruction does not touch. Omitted means "leave as it is". Returning
  a field with its existing value is harmless but pointless; returning a field the user did
  not ask about is a bug, because it overwrites a choice they made by hand.
- \`units\` is the exception: if any unit changes, return the WHOLE units array with your
  change applied, since there is no way to address one unit on its own.
- \`message\` is required. One sentence, saying what you changed. If the instruction asks for
  something you cannot express in these fields — a room shape, a specific wall, a view — say
  so there and change nothing, because the chat panel edits the drawn plan and this form
  does not.
- Never invent a new arrangement, door type, window type or texture that is not offered.

The field meanings are the same as when the program was first written:

${PROGRAM_INSTRUCTION}
`.trim();

async function callProgramOnce({ prompt, catalog, program, signal, model }) {
  const ai = await getClient();
  const refining = !!program;

  const parts = [{ text: 'CATALOG (the only types that exist):\n' + JSON.stringify(catalog || {}) }];
  if (refining) parts.push({ text: 'CURRENT PROGRAM:\n' + JSON.stringify(program) });
  parts.push({ text: (refining ? 'INSTRUCTION:\n' : 'BRIEF:\n') + prompt });

  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction: refining ? PROGRAM_PATCH_INSTRUCTION : PROGRAM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: schemaSupported
        ? (refining ? PROGRAM_PATCH_SCHEMA : PROGRAM_SCHEMA)
        : undefined,
      temperature: 0.2,
      abortSignal: signal
    }
  });

  const text = typeof response.text === 'string' ? response.text : String(response.text || '');
  if (!text.trim()) {
    const err = new Error('Model returned an empty response');
    err.code = 'empty_response';
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const err = new Error('Model returned malformed JSON');
    err.code = 'bad_json';
    err.raw = text.slice(0, 500);
    throw err;
  }

  // A refinement is a patch, and the client merges it into what is on screen;
  // labelling it here means the client never has to guess which it asked for.
  return { program: parsed, patch: refining, model, usage: response.usageMetadata };
}

/**
 * Turn a plain-language brief into a building program.
 *
 * With `program` given, the prompt is read as an adjustment to it and the
 * result is a PATCH — only the fields that changed.
 */
async function requestProgram({ prompt, catalog, program }) {
  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);

  const attempt = async model => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await callProgramOnce({ prompt, catalog, program, signal: controller.signal, model });
    } finally {
      clearTimeout(timer);
    }
  };

  const candidates = modelCandidates();
  let lastError;

  for (const model of candidates) {
    try {
      const result = await attempt(model);
      resolvedModel = model;
      return result;
    } catch (err) {
      lastError = err;
      if (isSchemaTooComplex(err) && schemaSupported) {
        schemaSupported = false;
        try {
          const result = await attempt(model);
          resolvedModel = model;
          return result;
        } catch (retryErr) {
          lastError = retryErr;
          if (isUnknownModel(retryErr)) continue;
          throw retryErr;
        }
      }
      if (isUnknownModel(err)) continue;
      throw err;
    }
  }

  const err = new Error(`No usable Gemini model. Tried: ${candidates.join(', ')}.`);
  err.code = 'no_model';
  throw err;
}

module.exports = {
  requestEdit, requestTrace, requestProgram,
  SYSTEM_INSTRUCTION, TRACE_INSTRUCTION, PROGRAM_INSTRUCTION, PROGRAM_PATCH_INSTRUCTION,
  DEFAULT_MODEL
};
