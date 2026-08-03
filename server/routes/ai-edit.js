'use strict';

const express = require('express');

const { createRateLimiter } = require('../rate-limit');
const { validateOps } = require('../../shared/validate-ops');
const { requestEdit } = require('../gemini');

const MAX_DIGEST_BYTES = 120000;
const MAX_PROMPT_CHARS = 2000;

const router = express.Router();

router.use(createRateLimiter());

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

router.post('/edit', async (req, res) => {
  const body = req.body || {};
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  const digest = body.digest;
  const history = Array.isArray(body.history) ? body.history : [];

  if (!prompt) return fail(res, 400, 'bad_request', 'A prompt is required.');
  if (prompt.length > MAX_PROMPT_CHARS) {
    return fail(res, 400, 'bad_request', `Prompt is too long (max ${MAX_PROMPT_CHARS} characters).`);
  }
  if (!digest || typeof digest !== 'object') {
    return fail(res, 400, 'bad_request', 'A scene digest is required.');
  }

  const digestBytes = JSON.stringify(digest).length;
  if (digestBytes > MAX_DIGEST_BYTES) {
    return fail(res, 413, 'too_large', 'This plan is too large for AI editing.');
  }

  if (!process.env.GEMINI_API_KEY) {
    return fail(
      res, 503, 'not_configured',
      'The AI assistant is not configured on this server (GEMINI_API_KEY is unset).'
    );
  }

  let result;
  try {
    result = await requestEdit({ prompt, digest, history });
  } catch (err) {
    // Upstream error text can echo request content — log it, never return it.
    console.error('[ai-edit] upstream failure:', err && err.message, err && err.raw);
    if (err && (err.name === 'AbortError' || err.code === 'ETIMEDOUT')) {
      return fail(res, 504, 'timeout', 'The AI assistant took too long to respond. Try again.');
    }
    if (err && err.code === 'no_key') {
      return fail(res, 503, 'not_configured', 'The AI assistant is not configured on this server.');
    }
    if (err && (err.code === 'bad_json' || err.code === 'empty_response')) {
      return fail(res, 502, 'bad_response', 'The AI assistant returned an unusable response. Try rephrasing.');
    }
    if (err && err.code === 'no_model') {
      // Naming the model is what makes this diagnosable — a wrong GEMINI_MODEL
      // otherwise looks identical to the server being down.
      return fail(res, 502, 'no_model', err.message);
    }
    // Gemini's 4xx messages say things like "API key not valid" or "quota
    // exceeded" — exactly what the user needs, and free of anything secret.
    // 5xx bodies can echo request content, so those stay generic.
    const status = Number(err && (err.status || err.code));
    if (status >= 400 && status < 500 && err.message) {
      return fail(res, 502, 'upstream', `Gemini rejected the request: ${err.message}`);
    }
    return fail(res, 502, 'upstream', 'The AI assistant is unavailable right now.');
  }

  // Never trust structured output blindly — the same validator the client runs.
  const validation = validateOps(result.ops, digest);
  if (!validation.ok) {
    console.warn('[ai-edit] rejected ops:', JSON.stringify(validation.errors));
    return res.json({
      message: result.message,
      ops: [],
      rejected: validation.errors,
      model: result.model,
      usage: result.usage
    });
  }

  res.json({
    message: result.message,
    ops: result.ops,
    model: result.model,
    usage: result.usage
  });
});

module.exports = router;
