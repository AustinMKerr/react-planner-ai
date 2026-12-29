'use strict';

const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'newera.sh');
const CALL_TIMEOUT_MS = 90000;

/** One New Era process, spoken to over MCP on stdin/stdout. Holds one open plan. */
class Engine {
  constructor() {
    // A clean environment: the engine has no use for this server's secrets.
    this.child = spawn('bash', [SCRIPT, 'mcp', '--standalone'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp' }
    });
    this.waiting = new Map();
    this.nextId = 1;
    this.dead = false;
    readline.createInterface({ input: this.child.stdout }).on('line', line => this.receive(line));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', code => this.fail(new Error(`the drawing engine stopped (${code})`)));
    this.child.stdin.on('error', () => {});
  }

  async start() {
    this.info = await this.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'floorplans', version: '1' }
    });
    this.send({ method: 'notifications/initialized' });
    return this;
  }

  send(message) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch (e) { return; }
    if (message.method) {
      if (message.id !== undefined) this.send({ id: message.id, result: {} }); // ping
      return;
    }
    const waiter = this.waiting.get(message.id);
    if (!waiter) return;
    this.waiting.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  }

  request(method, params) {
    if (this.dead) return Promise.reject(new Error('the drawing engine is not running'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // It may still finish and change the plan later, so it cannot be trusted any more.
        this.fail(new Error('that took too long and was stopped; try something smaller'));
        this.stop();
      }, CALL_TIMEOUT_MS);
      this.waiting.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  call(name, args) {
    return this.request('tools/call', { name, arguments: args });
  }

  /** For our own calls, where a refusal is a failure. */
  async mustCall(name, args) {
    const result = await this.call(name, args);
    if (result.isError) throw new Error(result.content.map(c => c.text || '').join(' '));
    return result;
  }

  fail(error) {
    this.dead = true;
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.waiting.clear();
  }

  stop() {
    this.dead = true;
    this.child.kill();
  }
}

module.exports = { Engine };
