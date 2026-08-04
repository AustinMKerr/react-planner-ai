'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');

const aiRouter = require('./routes/ai-edit');
const aiTraceRouter = require('./routes/ai-trace');
const aiGenerateRouter = require('./routes/ai-generate');

const DIST_DIR = path.join(__dirname, '..', 'demo', 'dist');
const INDEX_HTML = path.join(DIST_DIR, 'index.html');
const PORT = process.env.PORT || 3000;

const pkg = require('../package.json');

const app = express();

app.disable('x-powered-by');

// Blueprint images are base64 in the body, so that route needs a far larger
// ceiling than the chat one. Keep them separate rather than raising both.
app.use('/api/ai/trace', express.json({ limit: '12mb' }));
app.use(express.json({ limit: '256kb' }));

/*
 * Health check. Always 200 so a missing API key reports "degraded" instead of
 * putting the service into a crash loop — Render's probe should tell us the
 * process is up, and the payload tells us whether it is actually useful.
 */
app.get('/healthz', (req, res) => {
  res.json({
    ok: true,
    version: pkg.version,
    hasKey: Boolean(process.env.GEMINI_API_KEY),
    hasBundle: fs.existsSync(INDEX_HTML)
  });
});

// Mounted before the static handler so no built file can shadow an API route.
app.use('/api/ai', aiTraceRouter);
app.use('/api/ai', aiGenerateRouter);
app.use('/api/ai', aiRouter);

// Anything else under /api is a client mistake, not an SPA route.
app.use('/api', (req, res) => {
  res.status(404).json({ error: { code: 'not_found', message: `No such endpoint: ${req.originalUrl}` } });
});

/*
 * Bundle filenames are content-hashed ([chunkhash].[name].js), so they can be
 * cached hard. index.html is not hashed and must not be.
 */
app.use(express.static(DIST_DIR, { maxAge: '1y', index: false }));

app.get('*', (req, res) => {
  if (!fs.existsSync(INDEX_HTML)) {
    return res.status(503).type('text/plain').send(
      'The front-end bundle is missing. Run `npm run build-demo` (with ' +
      'NODE_OPTIONS=--openssl-legacy-provider on Node >= 17) before starting the server.'
    );
  }
  res.set('Cache-Control', 'no-cache');
  res.sendFile(INDEX_HTML);
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error('[server] unhandled error:', err);
  if (res.headersSent) return;
  res.status(500).json({ error: { code: 'internal', message: 'Internal server error' } });
});

if (!process.env.GEMINI_API_KEY) {
  console.warn('[server] GEMINI_API_KEY is not set — /api/ai/edit will return 503.');
}

if (!fs.existsSync(INDEX_HTML)) {
  console.error(`[server] No front-end bundle at ${INDEX_HTML}. Serving /healthz only.`);
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] listening on 0.0.0.0:${PORT}`);
});

module.exports = app;
