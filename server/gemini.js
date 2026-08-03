'use strict';

const { RESPONSE_SCHEMA, MAX_OPS } = require('../shared/ops-schema');
const { TRACE_SCHEMA } = require('../shared/trace-schema');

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
   that does not exist in the catalog, say so in \`message\` and return an empty \`ops\` array,
   or offer the closest available type and use that.
4. Emit at most ${MAX_OPS} operations. Prefer the fewest that accomplish the request.
5. If the request is ambiguous, or refers to something you cannot identify, return
   \`ops: []\` and ask a specific clarifying question in \`message\`. Never guess destructively.
6. Only the currently selected layer exists for you. There are no layer operations.

## Coordinates — read carefully, this is the most common mistake

- Units are centimetres.
- +x is EAST (right). **+y is NORTH (up).** A larger y is further north/toward the top.
  A room's north wall is the one with the LARGEST y.
- \`rect\` coordinates give the SOUTH-WEST corner, i.e. the minimum x and minimum y.
- \`viewport\` is the region the user is currently looking at. When you create
  something and nothing else fixes its position — an empty plan, or "add a
  bedroom" with no reference point — put it inside \`viewport\`, or it will be
  created off screen. Never default to placing things near 0,0.
- \`rotation\` is in degrees, positive is COUNTER-CLOCKWISE, and 0 means the element's
  as-drawn orientation.

## Let the application do the arithmetic

You decide WHAT the user means. The application computes WHERE.

Prefer \`anchor: { ref, place, margin, align }\` over raw coordinates. \`ref\` is "scene"
(the whole floorplan), a room id, or "room:<name>". \`place\` is a compass point on that
reference's bounding box: nw, n, ne, w, center, e, sw, s, se.

- "move the bedroom to the other corner" — look at where the bedroom currently sits inside
  \`bounds\`, pick the opposite corner, and emit
  \`{op:"move_room", target:"<bedroom id>", anchor:{ref:"scene", place:"sw"}}\`.
- "put a desk against the north wall of the office" — emit
  \`{op:"add_item", elementType:"desk", anchor:{ref:"<office id>", place:"n", align:"inside"}}\`.
- Use \`at\` only when the user gives an explicit absolute position, and \`by\` only when they
  give an explicit distance ("move the sofa 50cm left" -> \`by:{dx:-50, dy:0}\`).

## Referring to things

"this", "that", "here", "the selected one" all mean whatever is in \`selection\`. Use the
literal string "selected" as the target in that case, or the id from \`selection\` directly.
You may also use "room:Bedroom" to refer to a room by name.

## Operation reference

- create_room   — needs \`rect\`. Optional \`name\`. Draws four walls and names the new room.
- move_room     — needs \`target\` plus one of \`by\` / \`at\` / \`anchor\`. Moves the room's walls
                  and everything standing inside it. Optional \`mode\`: "auto" (default,
                  moves walls only if the room stands alone), "walls", or "items".
- resize_room   — needs \`target\` plus \`rect\`, or \`width\` and/or \`height\`. Rectangular rooms only.
- update_room   — needs \`target\` plus \`name\`, or \`property\` + \`value\` (e.g. patternColor, texture).
- delete_room   — needs \`target\`. Set \`value:"withItems"\` to remove its furniture too.
- add_wall      — needs endpoints \`a\` and \`b\`. Optional \`width\` for thickness.
- add_opening   — needs \`elementType\` (a door or window type) plus either \`target\` = a wall id,
                  or \`target\` = a room plus \`side\`. Optional \`offset\` (0..1 along the wall).
- add_item      — needs \`elementType\` plus \`at\` or \`anchor\`. Optional \`rotation\`.
- move          — needs \`target\` or \`targets\` plus one of \`by\` / \`at\` / \`anchor\`.
- rotate        — needs \`target\` and \`rotation\`. Add \`property:"relative"\` to turn BY that amount.
- resize_wall   — needs \`target\` plus \`a\` and \`b\`, or \`distance\` for a new length.
- delete        — needs \`target\` or \`targets\`.
- duplicate     — needs \`target\` plus \`at\` or \`by\`.

Add a short \`note\` (max 12 words) to each op explaining it.

## Worked examples

User: "move this bedroom to the other corner"
Digest: bounds 0,0..800,620; room ar1 "Bedroom" bbox 0,320..400,620 (north-west); it is selected.
{"message":"Moved the bedroom to the south-east corner.",
 "ops":[{"op":"move_room","target":"ar1","anchor":{"ref":"scene","place":"se"},
         "note":"bedroom was north-west, so south-east is opposite"}]}

User: "add a window on the north wall and a sofa facing it"
{"message":"Added a window on the north wall and placed a sofa against the south wall facing it.",
 "ops":[{"op":"add_opening","elementType":"window","target":"ar1","side":"north","note":"centred on north wall"},
        {"op":"add_item","elementType":"sofa","anchor":{"ref":"ar1","place":"s","align":"inside"},
         "note":"south side so it faces the window"}]}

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
      responseSchema: RESPONSE_SCHEMA,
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
    ops: Array.isArray(parsed.ops) ? parsed.ops : [],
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
  can locate precisely, give the two pixel endpoints of what it measures, and its real
  length in centimetres. Set source to "dimension-annotation".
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
      responseSchema: TRACE_SCHEMA,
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
    description: parsed,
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

module.exports = { requestEdit, requestTrace, SYSTEM_INSTRUCTION, TRACE_INSTRUCTION, DEFAULT_MODEL };
