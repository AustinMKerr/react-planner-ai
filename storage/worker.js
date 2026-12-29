// Cloudflare Worker in front of the private R2 bucket `floorplans`.
//
//   /o/<key>          GET, PUT, DELETE  needs the bearer token
//   /list?prefix=     GET               needs the bearer token
//   /share/<id>/<f>   GET               open to whoever has the link; <id> is random
//
// Only the token's SHA-256 is kept here (TOKEN_SHA256), so reading this Worker's
// settings does not give access.

async function allowed(request, env) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  const hex = [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
  return hex === env.TOKEN_SHA256;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);

    if (path.startsWith('/share/') && request.method === 'GET') {
      const object = await env.BUCKET.get(path.slice(1));
      if (!object) return new Response('This link has expired or never existed.', { status: 404 });
      const type = object.httpMetadata?.contentType || 'application/octet-stream';
      return new Response(object.body, {
        headers: {
          'content-type': type,
          // Viewer pages need their script; the sandbox still keeps them apart from this address.
          'content-security-policy': type.startsWith('text/html') ? 'sandbox allow-scripts' : 'sandbox',
          'x-content-type-options': 'nosniff',
          'x-robots-tag': 'noindex'
        }
      });
    }

    if (!(await allowed(request, env))) return new Response('unauthorized', { status: 401 });

    if (path === '/list') {
      const objects = [];
      let cursor;
      do {
        const page = await env.BUCKET.list({ prefix: url.searchParams.get('prefix') || '', cursor });
        objects.push(...page.objects.map(o => ({ key: o.key, size: o.size, saved: o.uploaded })));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return Response.json(objects);
    }

    if (!path.startsWith('/o/')) return new Response('not found', { status: 404 });
    const key = path.slice(3);

    if (request.method === 'GET') {
      const object = await env.BUCKET.get(key);
      if (!object) return new Response('not found', { status: 404 });
      return new Response(object.body, { headers: { 'x-version': object.etag } });
    }
    if (request.method === 'PUT') {
      // `x-if-version: <etag>` replaces only that version; `none` only creates.
      const expected = request.headers.get('x-if-version');
      const onlyIf = expected === 'none' ? { etagDoesNotMatch: '*' } : expected ? { etagMatches: expected } : undefined;
      const object = await env.BUCKET.put(key, await request.arrayBuffer(), {
        onlyIf,
        httpMetadata: { contentType: request.headers.get('content-type') || 'application/octet-stream' }
      });
      if (!object) return new Response('changed since it was read', { status: 412 });
      return new Response(null, { status: 204, headers: { 'x-version': object.etag } });
    }
    if (request.method === 'DELETE') {
      await env.BUCKET.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response('method not allowed', { status: 405 });
  }
};
