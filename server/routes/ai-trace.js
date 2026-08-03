'use strict';

const express = require('express');

const { createRateLimiter } = require('../rate-limit');
const { requestTrace } = require('../gemini');

// Images are large, so this path gets its own smaller ceiling on request rate
// and its own body limit, separate from the chat endpoint.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

const router = express.Router();

router.use(createRateLimiter({ limit: Number(process.env.AI_TRACE_RATE_LIMIT_PER_MIN || 6) }));

function fail(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

router.post('/trace', async (req, res) => {
  const body = req.body || {};
  const image = body.image;

  if (!image || typeof image.data !== 'string' || !image.data) {
    return fail(res, 400, 'bad_request', 'An image is required.');
  }
  if (ALLOWED_MIME.indexOf(image.mimeType) === -1) {
    return fail(
      res, 400, 'bad_request',
      `Unsupported image type "${image.mimeType}". Use PNG, JPEG, WEBP or GIF.`
    );
  }

  // base64 inflates by ~4/3; check the decoded size.
  const approxBytes = Math.floor(image.data.length * 0.75);
  if (approxBytes > MAX_IMAGE_BYTES) {
    return fail(
      res, 413, 'too_large',
      `That image is about ${Math.round(approxBytes / 1024 / 1024)}MB. Keep it under ` +
      `${MAX_IMAGE_BYTES / 1024 / 1024}MB — a screenshot of the plan is usually plenty.`
    );
  }

  if (!process.env.GEMINI_API_KEY) {
    return fail(
      res, 503, 'not_configured',
      'The AI assistant is not configured on this server (GEMINI_API_KEY is unset).'
    );
  }

  let result;
  try {
    result = await requestTrace({
      image,
      catalog: body.catalog,
      hint: typeof body.hint === 'string' ? body.hint.slice(0, 500) : undefined,
      imageWidth: Number(body.imageWidth) || 0,
      imageHeight: Number(body.imageHeight) || 0
    });
  } catch (err) {
    console.error('[ai-trace] upstream failure:', err && err.message, err && err.raw);
    if (err && (err.name === 'AbortError' || err.code === 'ETIMEDOUT')) {
      return fail(res, 504, 'timeout', 'Reading that image took too long. Try a smaller or simpler one.');
    }
    if (err && err.code === 'no_key') {
      return fail(res, 503, 'not_configured', 'The AI assistant is not configured on this server.');
    }
    if (err && (err.code === 'bad_json' || err.code === 'empty_response')) {
      return fail(res, 502, 'bad_response', 'The AI assistant returned an unusable response.');
    }
    return fail(res, 502, 'upstream', 'The AI assistant is unavailable right now.');
  }

  // The description is deliberately returned raw: the geometry work — scaling,
  // squaring up, closing gaps — happens on the client so it can be re-run
  // without another model call when the user supplies a scale.
  res.json({
    description: result.description,
    model: result.model,
    usage: result.usage
  });
});

module.exports = router;
