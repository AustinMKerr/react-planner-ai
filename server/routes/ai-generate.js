'use strict';

const express = require('express');

const { createRateLimiter } = require('../rate-limit');
const { requestProgram } = require('../gemini');

const MAX_BRIEF_CHARS = 4000;

const router = express.Router();

router.use(createRateLimiter({ limit: Number(process.env.AI_RATE_LIMIT_PER_MIN || 20) }));

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

router.post('/generate', async (req, res) => {
  const body = req.body || {};
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';

  if (!prompt) return fail(res, 400, 'bad_request', 'A brief is required.');
  if (prompt.length > MAX_BRIEF_CHARS) {
    return fail(res, 400, 'bad_request', `Brief is too long (max ${MAX_BRIEF_CHARS} characters).`);
  }
  if (!process.env.GEMINI_API_KEY) {
    return fail(
      res, 503, 'not_configured',
      'The AI assistant is not configured on this server (GEMINI_API_KEY is unset).'
    );
  }

  // A program on the way in means "adjust this", and the reply is a patch.
  const program = body.program && typeof body.program === 'object' ? body.program : null;

  let result;
  try {
    result = await requestProgram({ prompt, catalog: body.catalog, program });
  } catch (err) {
    console.error('[ai-generate] upstream failure:', err && err.message, err && err.raw);
    if (err && (err.name === 'AbortError' || err.code === 'ETIMEDOUT')) {
      return fail(res, 504, 'timeout', 'Working out the layout took too long. Try a shorter brief.');
    }
    if (err && err.code === 'no_key') {
      return fail(res, 503, 'not_configured', 'The AI assistant is not configured on this server.');
    }
    if (err && (err.code === 'bad_json' || err.code === 'empty_response')) {
      return fail(res, 502, 'bad_response', 'The AI assistant returned an unusable response.');
    }
    if (err && err.code === 'no_model') return fail(res, 502, 'no_model', err.message);
    const status = Number(err && (err.status || err.code));
    if (status >= 400 && status < 500 && err.message) {
      return fail(res, 502, 'upstream', `Gemini rejected the request: ${err.message}`);
    }
    return fail(res, 502, 'upstream', 'The AI assistant is unavailable right now.');
  }

  // The program is returned raw. Laying it out happens on the client, so the
  // user can adjust a number and re-run without paying for another model call.
  res.json({
    program: result.program,
    patch: !!result.patch,
    model: result.model,
    usage: result.usage
  });
});

module.exports = router;
