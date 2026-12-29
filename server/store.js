'use strict';

// Client for storage/worker.js.

class Conflict extends Error {}

class Store {
  constructor(url, token) {
    this.url = url.replace(/\/$/, '');
    this.token = token;
  }

  async request(method, path, { headers = {}, body } = {}) {
    for (let attempt = 1; ; attempt++) {
      let response;
      try {
        response = await fetch(this.url + path, {
          method,
          headers: { authorization: `Bearer ${this.token}`, ...headers },
          body,
          signal: AbortSignal.timeout(20000)
        });
      } catch (error) {
        // A conditional write that timed out may have landed, so repeating it would
        // look like somebody else's edit. Everything else is safe to repeat.
        if (attempt === 3 || headers['x-if-version']) throw error;
        continue;
      }
      if (response.status >= 500 && attempt < 3) continue;
      if (response.status === 412) throw new Conflict('changed since it was read');
      if (!response.ok && response.status !== 404) throw new Error(`storage answered ${response.status}`);
      return response;
    }
  }

  static path(key) {
    return '/o/' + key.split('/').map(encodeURIComponent).join('/');
  }

  /** @returns {{body: Buffer, version: string} | null} */
  async get(key) {
    const response = await this.request('GET', Store.path(key));
    if (response.status === 404) return null;
    return { body: Buffer.from(await response.arrayBuffer()), version: response.headers.get('x-version') };
  }

  /** `expected`: a version, 'none' to only create, or undefined to overwrite. Returns the new version. */
  async put(key, body, { expected, type } = {}) {
    const headers = {};
    if (expected) headers['x-if-version'] = expected;
    if (type) headers['content-type'] = type;
    return (await this.request('PUT', Store.path(key), { headers, body })).headers.get('x-version');
  }

  async delete(key) {
    await this.request('DELETE', Store.path(key));
  }

  async list(prefix) {
    return (await this.request('GET', '/list?prefix=' + encodeURIComponent(prefix))).json();
  }

  /** Stores a file behind an unguessable public link. */
  async share(name, body, type) {
    const key = `share/${require('crypto').randomUUID()}/${name}`;
    await this.put(key, body, { type });
    return `${this.url}/${key}`;
  }
}

module.exports = { Store, Conflict };
