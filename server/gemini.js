'use strict';

const { RESPONSE_SCHEMA, MAX_OPS } = require('../shared/ops-schema');

const DEFAULT_MODEL = 'gemini-3.6-flash';
const DEFAULT_TIMEOUT_MS = 45000;
const MAX_HISTORY_TURNS = 8;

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

async function callOnce({ prompt, digest, history, signal }) {
  const ai = await getClient();
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;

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

  const attempt = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await callOnce({ prompt, digest, history, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    return await attempt();
  } catch (err) {
    if (!isRetryable(err)) throw err;
    console.warn('[gemini] retrying after retryable error:', err.message);
    return attempt();
  }
}

module.exports = { requestEdit, SYSTEM_INSTRUCTION, DEFAULT_MODEL };
