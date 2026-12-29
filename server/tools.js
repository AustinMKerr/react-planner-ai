'use strict';

const fs = require('fs/promises');
const path = require('path');
const { Refusal } = require('./projects');
const { listUnits, declaredUnits, UNITS } = require('./sizes');
const { viewerPage, building } = require('./viewer');

const INSTRUCTIONS = `Draws buildings: floor plans, several storeys, furniture, 3D views. Projects are kept in cloud storage and shared by every chat, so work can stop in one and go on in another.

Start with \`projects\` to find the project, or \`edit_projects\` action=new. Every other tool takes \`project\`. Every change is saved before its reply; there is no save step. A reply starting NOT SAVED means what it says.

Units are cm; x right, y down the plan; points are [x,y]; z is measured from the ground floor. Id prefixes: w wall, r room, f furniture/door/window, lv storey. Use the ids replies return, never guess one. Tools act on the selected storey (\`edit_levels\` select).

Storeys: walls as tall as the storey (h=300), the next one at elev + 12 cm of slab. The first \`edit_levels\` add turns what is drawn into level 1 with h=250; update it. To repeat a storey, repeat its create and place calls. \`create\` snaps wall ends to walls nearby; line walls up or pass exact. Balconies show as outside_rooms in \`layout\`, which is expected.

After drawing, run \`layout\` with level=all and fix what it finds, then \`render_plan\`. Pictures come with a link: give it to the person, who may not see the picture otherwise. Links last 90 days. Keep \`render_3d\` near its default size; this server is small.

Realistic photos are not made here: \`export\` a .glb and use scripts/photo.sh in a Claude Code session on the react-planner-ai repo.

Plan drawings (\`render_plan\`, and \`export\` to pdf, svg, png or dxf) write each room's name, square feet and feet-inches on it, so keep sizes out of room names. A unit's total is written in its largest room. Rooms named \`2A Bedroom\`, \`2A Bath\` make up Unit 2A by themselves; for other names say which rooms make a unit with \`edit_units\`.

To show a building to somebody, \`share_viewer\` makes a page they can open on a phone: spin it in 3D, step through the floors, tap a home for its rooms, switch between versions. Homes are counted from room names (\`F1 - 2 bed\`, \`2A Bath\`) and \`edit_units\`; a level named \`Floors 2-4 (same plan)\` stands for three storeys.

These are concept drawings, not checked against the Florida Building Code. Structure, egress, fire separation and permits need a licensed professional.`;

// They need the person's own disk or window, send data upstream, or are too heavy for this server.
const HIDDEN = new Set(['file', 'feedback', 'library', 'edit_library', 'plugins', 'run_plugin', 'video', 'edit_video',
  'background', 'edit_background', 'render_photo', 'sessions', 'show_plan']);

const TYPES = {
  '.pdf': 'application/pdf', '.svg': 'image/svg+xml', '.png': 'image/png', '.dxf': 'image/vnd.dxf',
  '.glb': 'model/gltf-binary', '.csv': 'text/csv'
};

const OWN = [
  {
    name: 'projects',
    description: 'List the saved building projects, newest first, or the earlier versions kept of one. Use it first, to find the project to work on. Change them with edit_projects.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'versions'], description: 'Default `list`' },
        project: { type: 'string', description: 'For `versions`: the project' }
      }
    },
    annotations: { title: 'Projects', readOnlyHint: true, openWorldHint: false }
  },
  {
    name: 'edit_projects',
    description: 'new: start an empty project. copy: duplicate one under the name `to`, to try an alternative. restore: put back an earlier version (projects action=versions lists them); the present one is kept as a version. delete: take it off the list; its versions stay, so restore brings it back.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['new', 'copy', 'restore', 'delete'] },
        project: { type: 'string', description: 'Project name: lowercase letters, digits, dashes, e.g. `bay-tower`' },
        title: { type: 'string', description: 'For `new`: the title shown on drawings' },
        to: { type: 'string', description: 'For `copy`: name of the copy' },
        version: { type: 'string', description: 'For `restore`: the version id' }
      },
      required: ['action', 'project']
    },
    annotations: { title: 'Edit projects', readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  },
  {
    name: 'edit_units',
    description: 'Say which rooms make up a unit (a flat, an office), so plan drawings show its total size. Only needed when the room names do not begin with the unit, as `2A Bath` does. Answers every unit on the plan with its square feet and overall size; without `units` it only answers. A total adds up its indoor rooms: balconies and outdoor rooms are left out, by room_use.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name, from `projects`' },
        units: {
          type: 'object',
          description: 'Unit name to its room ids, e.g. {"Unit 201": ["r4", "r5"]}; null removes one. Units not named stay as they are',
          additionalProperties: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] }
        }
      },
      required: ['project']
    },
    annotations: { title: 'Units', readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'share_viewer',
    description: 'Make an interactive page of a building and answer its link: a 3D block model to spin and spread apart, the plan of each floor, homes coloured by bedrooms, and planned against drawn square feet. Use it when the person wants to see, show or compare whole buildings. The page keeps the plan as it is now: call again after changes for a new link. Anyone with the link can open it, for 90 days.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name, from `projects`' },
        compare: { type: 'array', items: { type: 'string' }, maxItems: 7, description: 'Other projects to switch between on the same page, such as earlier or alternative versions' },
        title: { type: 'string', description: 'Heading of the page. Default: the title of the plan' },
        notes: { type: 'array', items: { type: 'string' }, maxItems: 40, description: 'Lines to list under the plans, such as setbacks, assumptions and open questions. Plain text' }
      },
      required: ['project']
    },
    annotations: { title: 'Share viewer', readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }
];

const SIZES = { type: 'boolean', description: 'Write square feet and feet-inches on units and rooms (default true). false: name and m2 only' };
const PLAN_W = 1280, PLAN_H = 960;         // room for the sizes to be read
const PLAN_FILES = new Set(['.pdf', '.svg', '.png', '.dxf']);

const text = value => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });

class Tools {
  constructor(projects, store, engineTools) {
    this.projects = projects;
    this.store = store;
    this.writes = new Map();
    this.list = OWN.concat(engineTools.filter(t => !HIDDEN.has(t.name)).map(tool => {
      this.writes.set(tool.name, !(tool.annotations && tool.annotations.readOnlyHint));
      // Replies are passed through with links added, so the engine's output schema no longer describes them.
      const { outputSchema, ...rest } = tool;
      const properties = { project: { type: 'string', description: 'Project name, from `projects`' }, ...tool.inputSchema.properties };
      if (tool.name === 'render_plan') {
        properties.sizes = SIZES;
        properties.w = { ...properties.w, description: `Width px (default ${PLAN_W}, max 2048)` };
        properties.h = { ...properties.h, description: `Height px (default ${PLAN_H}, max 2048)` };
      }
      if (tool.name === 'export') {
        properties.sizes = { ...SIZES, description: `For \`plan\`, not .glb: ${SIZES.description}` };
        properties.path = { type: 'string', description: `File name; its extension picks the format (${Object.keys(TYPES).join(' ')}). The reply is a download link` };
      }
      return { ...rest, inputSchema: { ...tool.inputSchema, properties, required: ['project', ...(tool.inputSchema.required || [])] } };
    }));
  }

  async call(name, args) {
    try {
      if (name === 'projects') return text(args.action === 'versions' ? await this.projects.versions(args.project) : await this.projects.list());
      if (name === 'edit_projects') return text(await this.editProjects(args));
      if (name === 'edit_units') return text(await this.editUnits(args));
      if (name === 'share_viewer') return text(await this.shareViewer(args));
      if (!this.writes.has(name)) throw new Refusal(`There is no tool \`${name}\`.`);
      const { project, ...rest } = args;
      if (name === 'export') return await this.export(project, rest);

      const result = name === 'render_plan'
        ? await this.renderPlan(project, rest)
        : await this.projects.call(project, name, rest, this.writes.get(name));
      delete result.structuredContent;
      return result.isError ? result : await this.linkPictures(project, name, result);
    } catch (error) {
      if (!(error instanceof Refusal)) console.error(`[tools] ${name}:`, error);
      return { ...text(error.message), isError: true };
    }
  }

  async editProjects({ action, project, title, to, version }) {
    switch (action) {
      case 'new': await this.projects.createEmpty(project, title); return `ok \`${project}\` is ready`;
      case 'copy': await this.projects.copy(project, to); return `ok \`${to}\` is a copy of \`${project}\``;
      case 'restore': await this.projects.restore(project, version); return `ok \`${project}\` is back to ${version}`;
      case 'delete': await this.projects.delete(project); return `ok \`${project}\` is off the list; its versions are kept`;
      default: throw new Refusal('action is new, copy, restore or delete.');
    }
  }

  async editUnits({ project, units }) {
    let home = await this.projects.home(project);
    if (units) {
      const known = new Set((home.rooms || []).map(r => r.id));
      const all = declaredUnits(home);
      for (const [unit, rooms] of Object.entries(units)) {
        if (rooms === null) { delete all[unit]; continue; }
        if (!Array.isArray(rooms) || !rooms.length) throw new Refusal(`\`${unit}\` needs a list of room ids, or null to remove it.`);
        const missing = rooms.filter(id => !known.has(id));
        if (missing.length) throw new Refusal(`There is no room ${missing.join(', ')}. \`home\` kinds=["rooms"] level=all lists them.`);
        for (const other of Object.keys(all)) {
          all[other] = all[other].filter(id => !rooms.includes(id));  // a room is in one unit
          if (!all[other].length) delete all[other];
        }
        all[unit] = [...new Set(rooms)];
      }
      const value = Object.keys(all).length ? JSON.stringify(all) : null;
      const result = await this.projects.call(project, 'edit_home', { properties: { [UNITS]: value } }, true);
      if (result.isError) throw new Refusal(result.content.map(c => c.text || '').join(' '));
      home = await this.projects.home(project);
    }
    return listUnits(home);
  }

  async shareViewer({ project, compare = [], title, notes = [] }) {
    const lines = value => Array.isArray(value) && value.every(v => typeof v === 'string');
    if (!lines(compare) || compare.length > 7) throw new Refusal('`compare` is a list of up to 7 project names.');
    if (!lines(notes)) throw new Refusal('`notes` is a list of lines of text.');
    const names = [...new Set([project, ...compare])];
    const options = await Promise.all(names.map(async name => ({ project: name, home: await this.projects.peek(name) })));
    const page = viewerPage(options, { title: title && String(title), notes });
    const link = await this.store.share(`${project}.html`, Buffer.from(page), 'text/html; charset=utf-8');

    const says = options.map(({ project: name, home }) => {
      const { floors } = building(home);
      const count = test => floors.reduce((sum, f) => sum + f.times * f.spaces.filter(test).length, 0);
      const loose = count(s => s.kind === 'room');
      return `${name}: ${floors.reduce((sum, f) => sum + f.times, 0)} floors, ${count(s => s.kind === 'home')} homes`
        + (loose ? `; ${loose} rooms belong to no home and are not counted (edit_units groups them)` : '');
    });
    return `Link for the person: ${link}\n${says.join('\n')}`;
  }

  async renderPlan(project, { sizes = true, ...args }) {
    args = { w: PLAN_W, h: PLAN_H, ...args };
    if (!sizes) return this.projects.call(project, 'render_plan', args, false);
    if (args.room) {                      // the copy drawn has no room names, so frame it by id
      const wanted = String(args.room).toLowerCase();
      const { rooms = [], selected_level: shown } = await this.projects.home(project);
      const named = rooms.filter(r => (r.name || '').toLowerCase() === wanted);
      const found = rooms.find(r => r.id === args.room) || named.find(r => r.level === shown) || named[0];
      if (!found) throw new Refusal(`There is no room \`${args.room}\`.`);
      args.room = found.id;
    }
    const { result, small } = await this.projects.draw(project, 'render_plan', args, args);
    if (small.length && !result.isError && !args.room && !args.region) {
      result.content.push({ type: 'text', text: `Sizes too small to read here: ${small.join(', ')}. Frame them with \`room\` or \`region\`, or export a pdf.` });
    }
    return result;
  }

  async linkPictures(project, tool, result) {
    const links = [];
    for (const part of result.content) {
      if (part.type !== 'image') continue;
      try {
        links.push(await this.store.share(`${project}-${tool}.png`, Buffer.from(part.data, 'base64'), part.mimeType));
      } catch (error) {
        console.error('[tools] no link for a picture:', error.message);
      }
    }
    if (links.length) result.content.push({ type: 'text', text: `Link for the person: ${links.join(' ')}` });
    return result;
  }

  async export(project, { sizes = true, ...args }) {
    const file = path.basename(String(args.path || ''));
    const extension = path.extname(file).toLowerCase();
    const type = TYPES[extension];
    if (!type) throw new Refusal(`path is a file name ending in ${Object.keys(TYPES).join(', ')}.`);
    const dir = await fs.mkdtemp(path.join(require('os').tmpdir(), 'export-'));
    try {
      const call = { ...args, path: path.join(dir, file) };
      const labelled = sizes && PLAN_FILES.has(extension) && (args.what || 'plan') === 'plan';
      // Text is sized as on a 1600 px picture, which the other formats' sheets are close to.
      const view = extension === '.png' ? { w: args.w || 1600, h: args.h || 1200 } : { w: 1600, h: 1131, scale: args.scale };
      const result = labelled
        ? (await this.projects.draw(project, 'export', call, view)).result
        : await this.projects.call(project, 'export', call, false);
      if (result.isError) return result;
      return text(`ok ${await this.store.share(file, await fs.readFile(path.join(dir, file)), type)}`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}

module.exports = { Tools, INSTRUCTIONS };
