const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectRequests } = require('./projects.cjs');

function setup(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-profile-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const engine = { request: async (method, params) => ({ method, ...params, root: params.path }) };
  const makeRequest = (choose = async () => parent) => projectRequests(engine, choose, parent);
  return { parent, makeRequest, request: makeRequest() };
}

test('Schema 1.4 and 1.5 commands preserve the session version and reject unknown methods', async (t) => {
  const { request } = setup(t);
  for (const method of [
    'requirements.batchCreateChildrenPreview', 'analysis.relatedObjects',
    'functional.connectPortsApply', 'variants.validateAll', 'variants.compare',
    'safety.migrateHaraDrafts', 'safety.importMechanismsPreview', 'safety.applyAsilPropagation',
    'safety.importFmeda', 'safety.analyzeTrajectory', 'fmea.updateAction',
    'analysis.pduNm', 'analysis.soaInstances', 'analysis.ethernetQos',
    'analysis.diagnostics', 'analysis.cybersecurity',
    'soa.previewMigrateProvider', 'soa.applyMigrateProvider',
    'alternative.list', 'alternative.create', 'alternative.open', 'alternative.updateEntity',
    'alternative.createEntity', 'alternative.deleteEntity', 'alternative.saveSources',
    'alternative.setCost', 'alternative.delete', 'alternative.export',
    'alternative.previewAdopt', 'alternative.adopt', 'alternative.provenance', 'alternative.compare',
  ]) {
    const result = await request(method, { version: 41 });
    assert.equal(result.method, method);
    assert.equal(result.version, 41);
  }
  await assert.rejects(request('safety.unregistered'), /Unknown command/);
  await assert.rejects(request('alternative.unregistered'), /Unknown command/);
});

test('project creation requires a selected parent and a single valid folder name', async (t) => {
  const { parent, request } = setup(t);
  await assert.rejects(request('project.create', { parent, name: 'New' }));
  assert.equal(await request('project.location'), parent);
  for (const name of ['', '.', '..', '../out', '..\\out', 'C:outside', 'CON', 'bad.']) {
    await assert.rejects(request('project.create', { parent, name }));
  }
  await assert.rejects(request('project.create', { parent: '/other', name: 'New' }));
  assert.deepEqual(await request('project.recent'), []);
  const result = await request('project.create', { parent, name: 'New', path: '/other' });
  assert.equal(result.path, path.join(parent, 'New'));
  assert.equal(result.parent, undefined);
});

test('recent list persists successful opens, reorders on access, and limits itself to five', async (t) => {
  const { parent, makeRequest } = setup(t);
  let index = 0;
  const request = makeRequest(async () => path.join(parent, String(++index)));
  for (let i = 0; i < 6; i++) await request('project.open', { folder: true });
  const reopened = makeRequest();
  const recent = await reopened('project.recent');
  assert.equal(recent.length, 5);
  assert.equal(recent[0], path.join(parent, '6'));
  await assert.rejects(reopened('project.open', { recent: 5 }));
  await reopened('project.open', { recent: 2 });
  assert.equal((await reopened('project.recent'))[0], path.join(parent, '4'));
});

test('only a selected directory may receive release output', async (t) => {
  const { request, makeRequest, parent } = setup(t);
  await assert.rejects(request('unknown'));
  assert.equal((await request('project.release', { out: '/elsewhere' })).out, parent);
  const cancel = makeRequest(async () => null);
  assert.equal(await cancel('project.release'), null);
  assert.equal(await cancel('project.open'), null);
});

test('native directory defaults survive restarts and release history is project-local', async (t) => {
  const { parent } = setup(t);
  const a = path.join(parent, 'a', 'project');
  const b = path.join(parent, 'b', 'project');
  const createParent = path.join(parent, 'create');
  const releaseA = path.join(parent, 'released-a');
  for (const dir of [a, b, createParent, releaseA]) fs.mkdirSync(dir, { recursive: true });
  const calls = [];
  let selected;
  let failRelease = false;
  const engine = { request: async (method, params) => {
    if (method === 'project.release') {
      if (failRelease) throw Error('failed release');
      return { path: path.join(params.out, 'release-id'), variants: ['default'] };
    }
    if (method === 'project.verifyRelease') return params;
    return { root: params.path };
  }};
  const make = () => projectRequests(engine, async options => {
    calls.push(options);
    return selected;
  }, parent);
  let request = make();
  selected = createParent;
  await request('project.location');
  await request('project.create', { name: 'new', parent: createParent });
  selected = a;
  await request('project.open', { folder: true });
  selected = releaseA;
  await request('project.release');
  assert.deepEqual(await request('project.verifyRelease', { path: b }), {
    path: path.join(releaseA, 'release-id'), variants: ['default'],
  });
  selected = b;
  failRelease = true;
  await assert.rejects(request('project.release'), /failed release/);

  request = make();
  selected = null;
  await request('project.location');
  assert.equal(calls.at(-1).defaultPath, createParent);
  selected = b;
  await request('project.open', { folder: true });
  assert.equal(calls.at(-1).defaultPath, path.dirname(a));
  selected = null;
  await request('project.release');
  assert.equal(calls.at(-1).defaultPath, undefined);
  await assert.rejects(request('project.verifyRelease'));
  selected = a;
  await request('project.open', { folder: true });
  selected = null;
  await request('project.release');
  assert.equal(calls.at(-1).defaultPath, releaseA);
});

test('projects IPC validates params shape, strips unknown fields, and supports close', async (t) => {
  const { parent, request } = setup(t);
  await assert.rejects(request('project.open', null), /Invalid request parameters/);
  await assert.rejects(request('project.open', ['bad']), /Invalid request parameters/);
  await request('project.location');
  const created = await request('project.create', {
    parent,
    name: 'CleanProj',
    evilFlag: true,
    scope: 'vehicle',
  });
  assert.equal(created.evilFlag, undefined);
  assert.equal(created.scope, 'vehicle');
  const closed = await request('project.close');
  assert.equal(closed.method, 'project.close');
});

test('bridge tolerates stray non-JSON stdout and enforces request timeout', async () => {
  const { startEngine } = require('./bridge.cjs');
  const script = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "process.stdout.write('stray startup log\\n');",
    'rl.on("line", (line) => {',
    '  const req = JSON.parse(line);',
    '  if (req.method === "ping") process.stdout.write(JSON.stringify({ id: req.id, result: "pong" }) + "\\n");',
    '});',
  ].join('\n');
  const engine = startEngine(process.execPath, ['-e', script], { timeoutMs: 250 });
  try {
    assert.equal(await engine.request('ping', {}), 'pong');
    await assert.rejects(engine.request('hang', {}), /timed out/);
  } finally {
    engine.stop();
  }
});

test('bridge dispatches server-push validation events without disturbing requests', async () => {
  const { startEngine } = require('./bridge.cjs');
  const script = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    'rl.on("line", (line) => {',
    '  const req = JSON.parse(line);',
    '  process.stdout.write(JSON.stringify({ event: "validation.progress", params: { version: 1, stage: "drc", percent: 50 } }) + "\\n");',
    '  process.stdout.write(JSON.stringify({ id: req.id, result: { ok: true } }) + "\\n");',
    '  process.stdout.write(JSON.stringify({ event: "validation.updated", params: { version: 1, state: { validation_status: "fresh" } } }) + "\\n");',
    '});',
  ].join('\n');
  const events = [];
  const engine = startEngine(process.execPath, ['-e', script], {
    timeoutMs: 1000,
    onEvent: (event, params) => events.push({ event, params }),
  });
  try {
    const res = await engine.request('entity.update', { version: 0 });
    assert.deepEqual(res, { ok: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 2);
    assert.equal(events[0].event, 'validation.progress');
    assert.equal(events[1].event, 'validation.updated');
  } finally {
    engine.stop();
  }
});

test('clampBoundsToDisplays recovers pop-out window after disconnecting external monitor', () => {
  const { clampBoundsToDisplays } = require('./windowBounds.cjs');
  const primaryOnly = [{ workArea: { x: 0, y: 0, width: 1366, height: 768 } }];
  // Window previously lived on a disconnected secondary monitor at x=2600
  const recovered = clampBoundsToDisplays({ x: 2600, y: 120, width: 460, height: 700 }, primaryOnly);
  assert.ok(recovered.x >= 0 && recovered.x + recovered.width <= 1366);
  assert.ok(recovered.y >= 0 && recovered.y + recovered.height <= 768);
});

test('electron-builder build.files includes every local module required by main process', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const packaged = new Set(pkg.build.files);
  const visited = new Set();
  const queue = [pkg.main, 'preload.cjs'];
  const relRequire = /require\(\s*['"]\.\/([^'"]+)['"]\s*\)/g;
  while (queue.length) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    assert.ok(packaged.has(file), `Missing packaged desktop file in package.json build.files: ${file}`);
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    for (const match of src.matchAll(relRequire)) {
      queue.push(match[1]);
    }
  }
});
