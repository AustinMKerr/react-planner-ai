/**
 * Thin fetch wrapper for the AI endpoint.
 *
 * Same-origin in production (the Express server hosts both the bundle and the
 * API), and proxied through webpack-dev-server in development, so the default
 * base is simply relative. `window.__AI_API_BASE__` is the escape hatch for
 * anyone hosting the SPA separately from the API.
 */

const REQUEST_TIMEOUT_MS = 60000;

/**
 * A typed request failure.
 *
 * Deliberately NOT `class extends Error`: this is compiled by Babel for the
 * browser, where subclassing a built-in can break the prototype chain and make
 * `instanceof` return false. When that happens every real server error — "no
 * API key", "Gemini rejected the request" — gets swallowed by the network
 * fallback and reported as "could not reach the assistant", which is both wrong
 * and impossible to debug. Tagging the object is immune to that.
 */
export function AIRequestError(code, message, status) {
  const err = new Error(message);
  err.name = 'AIRequestError';
  err.isAIRequestError = true;
  err.code = code;
  err.status = status;
  return err;
}

export const isAIRequestError = err => Boolean(err && err.isAIRequestError);

function apiBase() {
  if (typeof window !== 'undefined' && window.__AI_API_BASE__) return window.__AI_API_BASE__;
  return '';
}

/**
 * @param {Object} params { prompt, digest, history }
 * @returns {Promise<{message: string, ops: Array, rejected?: Array}>}
 */
export function requestEdit({ prompt, digest, history }) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    : null;

  return fetch(`${apiBase()}/api/ai/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, digest, history }),
    signal: controller ? controller.signal : undefined
  })
    .then(response =>
      response
        .json()
        .catch(() => ({}))
        .then(body => {
          if (!response.ok) {
            const err = (body && body.error) || {};
            throw AIRequestError(
              err.code || 'http_error',
              err.message || `Request failed (${response.status}).`,
              response.status
            );
          }
          return body;
        })
    )
    .catch(err => {
      if (isAIRequestError(err)) throw err;
      if (err && err.name === 'AbortError') {
        throw AIRequestError('timeout', 'The assistant took too long to respond.');
      }
      throw AIRequestError('network', 'Could not reach the assistant. Is the server running?');
    })
    .then(result => {
      if (timer) clearTimeout(timer);
      return result;
    }, err => {
      if (timer) clearTimeout(timer);
      throw err;
    });
}

/**
 * Read a floorplan image. Returns the model's structural description; the
 * geometry work happens locally in `trace.js`, so a scale correction can be
 * applied without paying for another vision call.
 *
 * @param params { image: {data, mimeType}, imageWidth, imageHeight, catalog, hint }
 */
export function requestTrace({ image, imageWidth, imageHeight, catalog, hint }) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  // Vision over a detailed drawing is slow; give it well over the chat timeout.
  const timer = controller ? setTimeout(() => controller.abort(), 180000) : null;

  return fetch(`${apiBase()}/api/ai/trace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, imageWidth, imageHeight, catalog, hint }),
    signal: controller ? controller.signal : undefined
  })
    .then(response =>
      response
        .json()
        .catch(() => ({}))
        .then(body => {
          if (!response.ok) {
            const err = (body && body.error) || {};
            throw AIRequestError(
              err.code || 'http_error',
              err.message || `Request failed (${response.status}).`,
              response.status
            );
          }
          return body;
        })
    )
    .catch(err => {
      if (isAIRequestError(err)) throw err;
      if (err && err.name === 'AbortError') {
        throw AIRequestError('timeout', 'Reading that image took too long.');
      }
      throw AIRequestError('network', 'Could not reach the assistant. Is the server running?');
    })
    .then(result => {
      if (timer) clearTimeout(timer);
      return result;
    }, err => {
      if (timer) clearTimeout(timer);
      throw err;
    });
}


/**
 * Turn a plain-language brief into a building program. The layout itself is
 * computed locally by `generate.js`, so parameters can be adjusted and redrawn
 * without another model call.
 */
export function requestProgram({ prompt, catalog, program }) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

  return fetch(`${apiBase()}/api/ai/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, catalog, program }),
    signal: controller ? controller.signal : undefined
  })
    .then(response =>
      response.json().catch(() => ({})).then(body => {
        if (!response.ok) {
          const err = (body && body.error) || {};
          throw AIRequestError(
            err.code || 'http_error',
            err.message || `Request failed (${response.status}).`,
            response.status
          );
        }
        return body;
      })
    )
    .catch(err => {
      if (isAIRequestError(err)) throw err;
      if (err && err.name === 'AbortError') {
        throw AIRequestError('timeout', 'Working out the layout took too long.');
      }
      throw AIRequestError('network', 'Could not reach the assistant. Is the server running?');
    })
    .then(result => {
      if (timer) clearTimeout(timer);
      return result;
    }, err => {
      if (timer) clearTimeout(timer);
      throw err;
    });
}

/**
 * Read a File into the shape the trace endpoint wants, along with its pixel
 * dimensions — the model is told the pixel space it is working in.
 */
export function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(AIRequestError('read_failed', 'Could not read that file.'));
    reader.onload = () => {
      const dataUri = String(reader.result || '');
      const comma = dataUri.indexOf(',');
      if (comma === -1) {
        reject(AIRequestError('read_failed', 'That file did not look like an image.'));
        return;
      }

      const img = new Image();
      img.onerror = () => reject(AIRequestError('read_failed', 'That file is not a readable image.'));
      img.onload = () => resolve({
        image: { mimeType: file.type, data: dataUri.slice(comma + 1) },
        dataUri,
        imageWidth: img.naturalWidth,
        imageHeight: img.naturalHeight
      });
      img.src = dataUri;
    };
    reader.readAsDataURL(file);
  });
}

export default requestEdit;
