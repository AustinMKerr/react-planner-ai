'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { Engine } = require('./engine');
const { Conflict } = require('./store');
const { withSizes, readHome } = require('./sizes');

const MAX_OPEN = 3;                       // about 60-90 MB each, plus one while drawing; a free instance has 512
const IDLE_MS = 10 * 60 * 1000;
const VERSION_EVERY_MS = 10 * 60 * 1000;

const current = name => `current/${name}.newera`;
const versions = name => `versions/${name}/`;

class Refusal extends Error {}            // the caller can fix it; the message says how

function checkName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,59}$/.test(name)) {
    throw new Refusal('A project name is lowercase letters, digits and dashes, e.g. `bay-tower`.');
  }
  return name;
}

/** Projects in storage, each open one in an engine of its own. Calls on a project take turns. */
class Projects {
  constructor(store) {
    this.store = store;
    this.open = new Map();                // name -> { engine, dir, version, saved, used }
    this.turns = new Map();
    this.drawing = Promise.resolve();
    this.timer = setInterval(() => this.closeIdle(), 60 * 1000);
    this.timer.unref();
  }

  inTurn(name, work) {
    const turn = (this.turns.get(name) || Promise.resolve()).then(work);
    const settled = turn.catch(() => {});
    this.turns.set(name, settled);
    settled.then(() => { if (this.turns.get(name) === settled) this.turns.delete(name); });
    return turn;
  }

  closeIdle() {
    for (const [name, project] of this.open) {
      if (!this.turns.has(name) && Date.now() - project.used > IDLE_MS) this.close(name);
    }
  }

  close(name) {
    const project = this.open.get(name);
    if (!project) return;
    this.open.delete(name);
    project.engine.stop();
    fs.rm(project.dir, { recursive: true, force: true }).catch(() => {});
  }

  makeRoom() {
    const idle = [...this.open].filter(([name]) => !this.turns.has(name)).sort((a, b) => a[1].used - b[1].used);
    while (this.open.size >= MAX_OPEN && idle.length) this.close(idle.shift()[0]);
    if (this.open.size >= MAX_OPEN) throw new Refusal('Too many projects are being edited at once. Try again in a minute.');
  }

  /** The project with its engine running; call inside its turn. */
  async load(name) {
    const running = this.open.get(name);
    if (running && !running.engine.dead) {
      running.used = Date.now();
      return running;
    }
    this.close(name);
    const stored = await this.store.get(current(name));
    if (!stored) throw new Refusal(`There is no project \`${name}\`. \`projects\` lists them; \`edit_projects\` action=new starts one.`);

    this.makeRoom();
    const project = { engine: new Engine(), version: stored.version, saved: stored.body, used: Date.now(), dir: '' };
    this.open.set(name, project);
    try {
      project.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
      const file = path.join(project.dir, 'plan.newera');
      await fs.writeFile(file, stored.body);
      await project.engine.start();
      await project.engine.mustCall('file', { action: 'open', path: file });
      return project;
    } catch (error) {
      this.close(name);
      throw error;
    }
  }

  /** Runs a tool. When it writes, the plan is in storage before this resolves. */
  call(name, tool, args, writes) {
    checkName(name);
    return this.inTurn(name, async () => {
      const project = await this.load(name);
      const result = await project.engine.call(tool, args);
      if (writes && !result.isError) await this.save(name, project);
      project.used = Date.now();
      return result;
    });
  }

  /** The plan as saved, which is as it stands: every change is saved before its call ends. */
  home(name) {
    checkName(name);
    return this.inTurn(name, async () => readHome((await this.load(name)).saved));
  }

  /** The plan as saved, read from storage without starting an engine for it. */
  async peek(name) {
    const stored = await this.store.get(current(checkName(name)));
    if (!stored) throw new Refusal(`There is no project \`${name}\`. \`projects\` lists them.`);
    return readHome(stored.body);
  }

  /** Draws the plan with sizes on it, from a copy in an engine of its own that is then dropped. */
  draw(name, tool, args, view) {
    checkName(name);
    return this.inTurn(name, async () => {
      const project = await this.load(name);
      // One at a time, whatever the project: the server has memory for one more engine, not several.
      const turn = this.drawing.then(async () => {
        const { body, small } = withSizes(project.saved, view);
        const file = path.join(project.dir, 'drawing.newera');
        const engine = new Engine();
        try {
          await fs.writeFile(file, body);
          await engine.start();
          await engine.mustCall('file', { action: 'open', path: file });
          return { result: await engine.call(tool, args), small };
        } finally {
          engine.stop();
        }
      });
      this.drawing = turn.catch(() => {});
      const drawn = await turn;
      project.used = Date.now();
      return drawn;
    });
  }

  async save(name, project) {
    try {
      const file = path.join(project.dir, 'plan.newera');
      await project.engine.mustCall('file', { action: 'save', path: file });
      const body = await fs.readFile(file);
      if (body.equals(project.saved)) return;
      await this.keepVersion(name, project.saved);
      project.version = await this.store.put(current(name), body, { expected: project.version });
      project.saved = body;
    } catch (error) {
      this.close(name);                   // next call starts again from what is stored
      throw new Refusal(error instanceof Conflict
        ? 'NOT SAVED: this project was changed somewhere else at the same time. It has been reloaded; read it again and redo this change.'
        : `NOT SAVED (${error.message}). The last change was dropped; check the plan and try it again.`);
    }
  }

  /** Keeps what is about to be replaced, at most once every ten minutes. */
  async keepVersion(name, body, always = false) {
    const kept = await this.versions(name);
    if (!always && kept.length && Date.now() - Date.parse(kept[0].id) < VERSION_EVERY_MS) return;
    await this.store.put(versions(name) + new Date().toISOString() + '.newera', body);
  }

  async list() {
    const objects = await this.store.list('current/');
    return objects
      .map(o => ({ name: o.key.slice('current/'.length, -'.newera'.length), saved: o.saved }))
      .sort((a, b) => (a.saved < b.saved ? 1 : -1));
  }

  async versions(name) {
    const prefix = versions(checkName(name));
    const objects = await this.store.list(prefix);
    return objects.map(o => ({ id: o.key.slice(prefix.length, -'.newera'.length) })).sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  async create(name, body) {
    try {
      await this.store.put(current(checkName(name)), body, { expected: 'none' });
    } catch (error) {
      if (error instanceof Conflict) throw new Refusal(`There is already a project \`${name}\`. Choose another name.`);
      throw error;
    }
  }

  async createEmpty(name, title) {
    checkName(name);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
    const engine = new Engine();
    try {
      await engine.start();
      const file = path.join(dir, 'plan.newera');
      await engine.mustCall('edit_home', { name: title || name });
      await engine.mustCall('file', { action: 'save', path: file });
      await this.create(name, await fs.readFile(file));
    } finally {
      engine.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async copy(name, to) {
    const stored = await this.store.get(current(checkName(name)));
    if (!stored) throw new Refusal(`There is no project \`${name}\`.`);
    await this.create(to, stored.body);
  }

  restore(name, id) {
    checkName(name);
    return this.inTurn(name, async () => {
      const found = (await this.versions(name)).some(v => v.id === id);
      if (!found) throw new Refusal(`\`${name}\` has no version \`${id}\`. \`projects\` action=versions lists them.`);
      const old = await this.store.get(versions(name) + id + '.newera');
      const now = await this.store.get(current(name));
      if (now) await this.keepVersion(name, now.body, true);
      await this.store.put(current(name), old.body, { expected: now ? now.version : 'none' });
      this.close(name);
    });
  }

  /** Off the list, but its versions stay, so `restore` can bring it back. */
  delete(name) {
    checkName(name);
    return this.inTurn(name, async () => {
      const now = await this.store.get(current(name));
      if (!now) throw new Refusal(`There is no project \`${name}\`.`);
      await this.keepVersion(name, now.body, true);
      await this.store.delete(current(name));
      this.close(name);
    });
  }

  closeAll() {
    clearInterval(this.timer);
    for (const name of [...this.open.keys()]) this.close(name);
  }
}

module.exports = { Projects, Refusal };
