const fs = require('node:fs');
const path = require('node:path');

const commands = new Set([
  'project.getTree',
  'project.getGraph',
  'project.diff',
  'project.validate',
  'project.save',
  'project.restore',
  'project.discard',
  'project.batch',
  'topology.preview',
  'entity.get',
  'entity.create',
  'entity.update',
  'entity.delete',
  'entity.rename',
  'entity.references',
  'relation.connect',
  'relation.disconnect',
  'history.undo',
  'history.redo',
]);

function readRecent(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(data)) {
      return data.filter((p) => typeof p === 'string' && path.isAbsolute(p)).slice(0, 5);
    }
  } catch {
    // History is optional and a new profile has no history file.
  }
  return [];
}

function projectRequests(engine, choose, profile) {
  const history = path.join(profile, 'recent-projects.json');
  let recent = readRecent(history);
  let location;

  async function open(method, params) {
    const result = await engine.request(method, params);
    recent = [result.root, ...recent.filter((p) => p !== result.root)].slice(0, 5);
    try {
      fs.writeFileSync(history, JSON.stringify(recent), { mode: 0o600 });
    } catch (error) {
      console.warn('Could not update project history.', error.message);
    }
    return result;
  }

  return async (method, params = {}) => {
    if (method === 'project.recent') return recent;
    if (method === 'project.location') {
      const parent = await choose({ title: 'Choose parent folder', properties: ['openDirectory'] });
      if (parent) location = parent;
      return parent;
    }
    if (method === 'project.create') {
      const name = params.name?.trim();
      if (!location || location !== params.parent) throw Error('Choose a project location.');
      if (
        !name ||
        /[<>:"/\\|?*\x00-\x1f]|\.$/.test(name) ||
        /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
      )
        throw Error('Enter a valid project folder name.');
      // The renderer supplies a single child name. Only a native dialog grants a parent path.
      const options = { ...params, name, path: path.join(location, name) };
      delete options.parent;
      return open(method, options);
    }
    if (method === 'project.open') {
      if ('recent' in params) {
        const index = params.recent;
        if (!Number.isInteger(index) || !recent[index]) throw Error('Choose a recent project.');
        return open(method, { path: recent[index] });
      }
      const selected = await choose(
        params.folder
          ? { title: 'Open Arction project', properties: ['openDirectory'] }
          : {
              title: 'Open arction.yaml',
              properties: ['openFile'],
              filters: [{ name: 'Project manifest', extensions: ['yaml'] }],
            },
      );
      return selected ? open(method, { path: selected }) : null;
    }
    if (method === 'project.release') {
      const out = await choose({ title: 'Choose release folder', properties: ['openDirectory'] });
      return out ? engine.request(method, { ...params, out }) : null;
    }
    if (!commands.has(method)) throw Error('Unknown command');
    return engine.request(method, params);
  };
}

module.exports = { projectRequests };
