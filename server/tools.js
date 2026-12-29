'use strict';

const fs = require('fs/promises');
const path = require('path');
const { Refusal } = require('./projects');

const INSTRUCTIONS = `Draws buildings: floor plans, several storeys, furniture, 3D views. Projects are kept in cloud storage and shared by every chat, so work can stop in one and go on in another.

Start with \`projects\` to find the project, or \`edit_projects\` action=new. Every other tool takes \`project\`. Every change is saved before its reply; there is no save step. A reply starting NOT SAVED means what it says.

Units are cm; x right, y down the plan; points are [x,y]; z is measured from the ground floor. Id prefixes: w wall, r room, f furniture/door/window, lv storey. Use the ids replies return, never guess one. Tools act on the selected storey (\`edit_levels\` select).

Storeys: walls as tall as the storey (h=300), the next one at elev + 12 cm of slab. The first \`edit_levels\` add turns what is drawn into level 1 with h=250; update it. To repeat a storey, repeat its create and place calls. \`create\` snaps wall ends to walls nearby; line walls up or pass exact. Balconies show as outside_rooms in \`layout\`, which is expected.

After drawing, run \`layout\` with level=all and fix what it finds, then \`render_plan\`. Pictures come with a link: give it to the person, who may not see the picture otherwise. Links last 90 days. Keep \`render_3d\` near its default size; this server is small.

Realistic photos are not made here: \`export\` a .glb and use scripts/photo.sh in a Claude Code session on the react-planner-ai repo.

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
  }
];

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
      if (tool.name === 'export') {
        properties.path = { type: 'string', description: `File name; its extension picks the format (${Object.keys(TYPES).join(' ')}). The reply is a download link` };
      }
      return { ...rest, inputSchema: { ...tool.inputSchema, properties, required: ['project', ...(tool.inputSchema.required || [])] } };
    }));
  }

  async call(name, args) {
    try {
      if (name === 'projects') return text(args.action === 'versions' ? await this.projects.versions(args.project) : await this.projects.list());
      if (name === 'edit_projects') return text(await this.editProjects(args));
      if (!this.writes.has(name)) throw new Refusal(`There is no tool \`${name}\`.`);
      const { project, ...rest } = args;
      if (name === 'export') return await this.export(project, rest);

      const result = await this.projects.call(project, name, rest, this.writes.get(name));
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

  async export(project, args) {
    const file = path.basename(String(args.path || ''));
    const type = TYPES[path.extname(file).toLowerCase()];
    if (!type) throw new Refusal(`path is a file name ending in ${Object.keys(TYPES).join(', ')}.`);
    const dir = await fs.mkdtemp(path.join(require('os').tmpdir(), 'export-'));
    try {
      const result = await this.projects.call(project, 'export', { ...args, path: path.join(dir, file) }, false);
      if (result.isError) return result;
      return text(`ok ${await this.store.share(file, await fs.readFile(path.join(dir, file)), type)}`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
}

module.exports = { Tools, INSTRUCTIONS };
