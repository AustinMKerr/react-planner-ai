'use strict';

/*
 * Remote MCP server for floor plans: New Era's tools, with every project in cloud storage.
 *
 * It keeps no MCP sessions. Each call names its project, so a restart, a second chat or a
 * client that reconnects between messages all find the same plan.
 *
 * Settings: MCP_KEY, STORE_URL, STORE_TOKEN, PORT.
 */

const crypto = require('crypto');
const http = require('http');
const { Engine } = require('./engine');
const { Projects } = require('./projects');
const { Store } = require('./store');
const { Tools, INSTRUCTIONS } = require('./tools');

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_BODY = 4 * 1024 * 1024;

for (const name of ['MCP_KEY', 'STORE_URL', 'STORE_TOKEN']) {
  if (!process.env[name]) {
    console.error(`${name} is not set.`);
    process.exit(1);
  }
}

const sha = value => crypto.createHash('sha256').update(value).digest();
const KEY = sha(process.env.MCP_KEY);

function authorized(request, url) {
  const bearer = (request.headers.authorization || '').replace(/^Bearer /, '');
  return [bearer, url.searchParams.get('key') || ''].some(given => crypto.timingSafeEqual(sha(given), KEY));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); } catch (e) { return null; }
}

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function answer(tools, { method, params = {} }) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'floorplans', title: 'Floor plans', version: '1.0.0' },
        instructions: INSTRUCTIONS
      };
    case 'ping': return {};
    case 'tools/list': return { tools: tools.list };
    case 'tools/call': return tools.call(params.name, params.arguments || {});
    default: return null;
  }
}

async function main() {
  const probe = await new Engine().start();
  const { tools: engineTools } = await probe.request('tools/list', {});
  probe.stop();

  const store = new Store(process.env.STORE_URL, process.env.STORE_TOKEN);
  const projects = new Projects(store);
  const tools = new Tools(projects, store, engineTools);

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/healthz') return reply(response, 200, { ok: true });
      if (url.pathname !== '/mcp') return reply(response, 404, { error: 'not found' });
      if (!authorized(request, url)) return reply(response, 401, { error: 'missing or wrong key' });
      if (request.method !== 'POST') return reply(response, 405, { error: 'POST only' });

      const message = await readBody(request);
      if (!message || typeof message.method !== 'string') {
        return reply(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'not a JSON-RPC request' } });
      }
      if (message.id === undefined) return reply(response, 202);

      const result = await answer(tools, message);
      reply(response, 200, result
        ? { jsonrpc: '2.0', id: message.id, result }
        : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `no method ${message.method}` } });
    } catch (error) {
      console.error('[server]', error);
      if (!response.headersSent) reply(response, 500, { error: 'internal error' });
    }
  });
  server.listen(process.env.PORT || 3000, '0.0.0.0', () => console.log(`listening, ${tools.list.length} tools`));

  // Let calls in progress finish saving before a deploy replaces this process.
  process.on('SIGTERM', () => server.close(() => { projects.closeAll(); process.exit(0); }));
}

main().catch(error => { console.error(error); process.exit(1); });
