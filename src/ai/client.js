/**
 * Thin fetch wrapper for the AI endpoint.
 *
 * Same-origin in production (the Express server hosts both the bundle and the
 * API), and proxied through webpack-dev-server in development, so the default
 * base is simply relative. `window.__AI_API_BASE__` is the escape hatch for
 * anyone hosting the SPA separately from the API.
 */

const REQUEST_TIMEOUT_MS = 60000;

export class AIRequestError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'AIRequestError';
    this.code = code;
    this.status = status;
  }
}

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
            throw new AIRequestError(
              err.code || 'http_error',
              err.message || `Request failed (${response.status}).`,
              response.status
            );
          }
          return body;
        })
    )
    .catch(err => {
      if (err instanceof AIRequestError) throw err;
      if (err && err.name === 'AbortError') {
        throw new AIRequestError('timeout', 'The assistant took too long to respond.');
      }
      throw new AIRequestError('network', 'Could not reach the assistant. Is the server running?');
    })
    .then(result => {
      if (timer) clearTimeout(timer);
      return result;
    }, err => {
      if (timer) clearTimeout(timer);
      throw err;
    });
}

export default requestEdit;
