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
