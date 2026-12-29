'use strict';

// Runs the real server and engine against the real Worker code over an in-memory bucket.

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { after, before, test } = require('node:test');

const objects = new Map();
let stamp = 0;
const bucket = {
  async get(key) { const o = objects.get(key); return o && { body: o.body, etag: o.etag, httpMetadata: o.meta }; },
  async put(key, body, { onlyIf, httpMetadata }) {
    const now = objects.get(key);
    if (onlyIf && onlyIf.etagDoesNotMatch && now) return null;
    if (onlyIf && onlyIf.etagMatches && (!now || now.etag !== onlyIf.etagMatches)) return null;
    const object = { body: Buffer.from(body), etag: `e${++stamp}`, uploaded: new Date(), meta: httpMetadata };
    objects.set(key, object);
    return object;
  },
  async delete(key) { objects.delete(key); },
  async list({ prefix }) {
    return { objects: [...objects].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.body.length, uploaded: o.uploaded })) };
  }
};

let storage, storeUrl, server;
const port = 20000 + Math.floor(Math.random() * 20000);

async function startServer() {
  server = spawn('node', [path.join(__dirname, 'index.js')], {
    env: { ...process.env, PORT: port, MCP_KEY: 'k', STORE_URL: storeUrl, STORE_TOKEN: 's' }, stdio: ['ignore', 'pipe', 'inherit']
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', d => String(d).includes('listening') && resolve());
    server.on('exit', () => reject(new Error('server did not start')));
  });
}

async function stopServer() {
  const gone = new Promise(resolve => server.on('exit', resolve));
  server.kill();
  await gone;
}

const post = (body, key = 'k') => fetch(`http://127.0.0.1:${port}/mcp?key=${key}`, { method: 'POST', headers: { connection: 'close' }, body: JSON.stringify(body) });
const rpc = async (method, params) => (await (await post({ jsonrpc: '2.0', id: 1, method, params })).json()).result;
async function call(name, args) {
  const result = await rpc('tools/call', { name, arguments: args });
  return { error: Boolean(result.isError), text: result.content.map(c => c.text || '').join('\n'), content: result.content };
}
const room = x => ({ walls: [{ pts: [[x, 0], [x + 400, 0], [x + 400, 300], [x, 300]], closed: true }] });
const walls = async project => JSON.parse((await call('home', { project })).text).walls || [];

before(async () => {
  const source = require('fs').readFileSync(path.join(__dirname, '../storage/worker.js'), 'utf8');
  const worker = (await import('data:text/javascript,' + encodeURIComponent(source))).default;
  const env = { BUCKET: bucket, TOKEN_SHA256: crypto.createHash('sha256').update('s').digest('hex') };
  storage = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request('http://store' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    const answer = await worker.fetch(request, env);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise(resolve => storage.listen(0, '127.0.0.1', resolve));
  storeUrl = `http://127.0.0.1:${storage.address().port}`;
  await startServer();
});

after(async () => {
  await stopServer();
  storage.closeAllConnections();
  storage.close();
});

test('refuses a wrong key, here and in storage', async () => {
  assert.strictEqual((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'wrong')).status, 401);
  assert.strictEqual((await fetch(`${storeUrl}/list`)).status, 401);
  assert.strictEqual((await fetch(`${storeUrl}/o/current/a.newera`, { headers: { authorization: 'Bearer x' } })).status, 401);
});

test('lists tools that all take a project, without the hidden ones', async () => {
  const { tools } = await rpc('tools/list');
  const names = tools.map(t => t.name);
  assert(names.includes('create') && names.includes('render_plan'));
  assert(!names.includes('file') && !names.includes('feedback'));
  for (const t of tools.filter(t => t.name !== 'projects')) assert(t.inputSchema.required.includes('project'), t.name);
});

test('a plan survives a restart', async () => {
  assert(!(await call('edit_projects', { action: 'new', project: 'keep' })).error);
  assert(!(await call('create', { project: 'keep', ...room(0) })).error);
  await stopServer();
  await startServer();
  assert.strictEqual((await walls('keep')).length, 4);
});

test('two projects at once do not mix, and calls at once on one all count', async () => {
  await Promise.all(['one', 'two'].map(project => call('edit_projects', { action: 'new', project })));
  await Promise.all([call('create', { project: 'one', ...room(0) }), call('create', { project: 'one', ...room(1000) }), call('create', { project: 'two', ...room(0) })]);
  assert.strictEqual((await walls('one')).length, 8);
  assert.strictEqual((await walls('two')).length, 4);
});

test('more projects than fit at once are closed and reopened', async () => {
  for (let i = 0; i < 6; i++) {
    await call('edit_projects', { action: 'new', project: `many-${i}` });
    assert(!(await call('create', { project: `many-${i}`, ...room(0) })).error);
  }
  assert.strictEqual((await walls('many-0')).length, 4);
});

test('an edit made elsewhere is not overwritten', async () => {
  await call('edit_projects', { action: 'new', project: 'shared' });
  await call('create', { project: 'shared', ...room(0) });
  objects.get('current/shared.newera').etag = 'changed-elsewhere';
  const refused = await call('create', { project: 'shared', ...room(1000) });
  assert(refused.error && refused.text.startsWith('NOT SAVED'), refused.text);
  assert.strictEqual((await walls('shared')).length, 4);
  assert(!(await call('create', { project: 'shared', ...room(1000) })).error);
});

test('versions, copy, delete and restore', async () => {
  await call('edit_projects', { action: 'new', project: 'old' });
  await call('create', { project: 'old', ...room(0) });
  await call('edit_projects', { action: 'copy', project: 'old', to: 'old-b' });
  assert.strictEqual((await walls('old-b')).length, 4);
  assert((await call('edit_projects', { action: 'copy', project: 'old', to: 'old-b' })).error);
  await call('edit_projects', { action: 'delete', project: 'old' });
  assert((await call('home', { project: 'old' })).error);
  const versions = JSON.parse((await call('projects', { action: 'versions', project: 'old' })).text);
  assert(!(await call('edit_projects', { action: 'restore', project: 'old', version: versions[0].id })).error);
  assert.strictEqual((await walls('old')).length, 4);
});

test('pictures and exports come with a working link', async () => {
  const drawn = await call('render_plan', { project: 'keep' });
  assert(drawn.content.some(c => c.type === 'image'));
  const [link] = drawn.text.match(/http\S+/);
  assert.strictEqual((await fetch(link)).headers.get('content-type'), 'image/png');
  const [glb] = (await call('export', { project: 'keep', path: '../../model.glb' })).text.match(/http\S+/);
  assert.strictEqual(Buffer.from(await (await fetch(glb)).arrayBuffer()).subarray(0, 4).toString(), 'glTF');
  assert((await call('export', { project: 'keep', path: 'x.sh' })).error);
});

test('drawings give sizes in feet, and the plan itself stays as it was', async () => {
  const flat = x => ({
    // Rooms of 12 x 15 ft and 10 x 15 ft.
    rooms: [{ name: 'A Bedroom', pts: [[x, 0], [x + 365.76, 0], [x + 365.76, 457.2], [x, 457.2]] },
      { name: 'A Bath', pts: [[x + 365.76, 0], [x + 670.56, 0], [x + 670.56, 457.2], [x + 365.76, 457.2]] }]
  });
  await call('edit_projects', { action: 'new', project: 'sized' });
  await call('create', { project: 'sized', ...flat(0) });
  await call('create', { project: 'sized', rooms: [{ name: 'Shop', pts: [[0, 1000], [600, 1000], [600, 1300], [300, 1300], [300, 1600], [0, 1600]] }, { name: 'Terrace', room_use: 'outdoor', pts: [[600, 1000], [900, 1000], [900, 1300], [600, 1300]] }] });
  const plan = async () => JSON.parse((await call('home', { project: 'sized' })).text);
  const before = await plan();
  const svg = async args => (await fetch((await call('export', { project: 'sized', path: 'p.svg', ...args })).text.match(/http\S+/)[0])).text();

  let drawn = await svg();
  const words = drawn.replace(/&quot;|&#34;/g, '"').replace(/&apos;|&#39;/g, "'");
  for (const expected of ['A Bedroom', '180 sq ft', `12'-0" x 15'-0"`, '150 sq ft', 'Unit A', '330 sq ft', `22'-0" x 15'-0"`, `19'-8" x 19'-8" max`]) {
    assert(words.includes(expected), expected);
  }
  assert(!drawn.includes('m²'));
  assert((await svg({ sizes: false })).includes('m²'));

  // Units whose rooms are not named after them.
  const id = Object.fromEntries(before.rooms.map(r => [r.name, r.id]));
  const units = async args => JSON.parse((await call('edit_units', { project: 'sized', ...args })).text);
  const shop = (await units({ units: { 'Suite 1': [id.Shop, id.Terrace] } })).find(u => u.unit === 'Suite 1');
  assert.strictEqual(shop.area, '291 sq ft');           // the terrace is not counted
  drawn = await svg();
  assert(drawn.includes('Suite 1') && drawn.includes('Unit A'));
  assert((await call('edit_units', { project: 'sized', units: { X: ['r999'] } })).error);
  assert.deepStrictEqual((await units({ units: { 'Suite 1': null } })).map(u => u.unit), ['Unit A']);

  assert.deepStrictEqual((await plan()).rooms, before.rooms);
  assert.strictEqual((await plan()).labels, undefined);
  for (const args of [{}, { room: 'a bath' }, { room: id.Shop }, { sizes: false }]) {
    assert((await call('render_plan', { project: 'sized', ...args })).content.some(c => c.type === 'image'), JSON.stringify(args));
  }
  assert((await call('render_plan', { project: 'sized', room: 'nowhere' })).error);
  for (const file of ['p.pdf', 'p.png', 'p.dxf', 'p.glb']) assert(!(await call('export', { project: 'sized', path: file })).error, file);
});

test('a viewer page counts homes and storeys, and can run only in a sandbox', async () => {
  const flat = (x, name) => ({ name, pts: [[x, 0], [x + 600, 0], [x + 600, 500], [x, 500]] });
  await call('edit_projects', { action: 'new', project: 'view-a', title: 'View <b>' });
  await call('create', { project: 'view-a', rooms: [flat(0, 'Shop A (street door) ~320 sf'), flat(700, 'Meters (door to drive)')] });
  await call('edit_levels', { project: 'view-a', action: 'add', name: 'Floors 2-4 (same plan)', h: 300, elev: 312 });
  await call('create', { project: 'view-a', rooms: [flat(0, 'F1 - 2 bed corner'), flat(700, '2A Bedroom'), flat(1300, '2A Bath'), flat(2000, 'Hall </script>')] });
  await call('edit_projects', { action: 'copy', project: 'view-a', to: 'view-b' });
  await call('create', { project: 'view-b', rooms: [flat(3000, 'Bedroom')] });

  const made = await call('share_viewer', { project: 'view-a', compare: ['view-b'], notes: ['$& </script>'] });
  assert(made.text.includes('view-a: 4 floors, 6 homes\n'), made.text);
  assert(made.text.includes('view-b: 4 floors, 6 homes; 3 rooms belong to no home'), made.text);
  const response = await fetch(made.text.match(/http\S+/)[0]);
  assert.strictEqual(response.headers.get('content-security-policy'), 'sandbox allow-scripts');
  const html = await response.text();
  const data = JSON.parse(html.match(/const DATA = (.*);\n/)[1]);
  assert.deepStrictEqual(data.options.map(o => o.label), ['a', 'b']);
  assert.deepStrictEqual(data.notes, ['$& </script>']);
  assert.strictEqual(html.match(/<\/script>/g).length, 3);
  const [ground, upper] = data.options[0].floors;
  assert.deepStrictEqual(ground.spaces.map(s => [s.name, s.kind, s.planned]), [['Shop A', 'shop', 320], ['Meters', 'other', null]]);
  assert.deepStrictEqual(upper.spaces.map(s => [s.name, s.kind, s.beds]).sort(), [['F1', 'home', 2], ['Hall </script>', 'hall', undefined], ['Unit 2A', 'home', 1]]);
  assert((await call('share_viewer', { project: 'view-a', compare: ['nowhere'] })).error);
});

test('bad names are refused', async () => {
  for (const project of ['../x', 'A', '', undefined]) assert((await call('home', { project })).error);
});
