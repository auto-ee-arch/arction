// Run from the dev Compose service with a display and the built Studio renderer.
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fixture(root) {
  fs.mkdirSync(path.join(root, 'functional'), { recursive: true });
  fs.mkdirSync(path.join(root, 'interfaces'));
  fs.writeFileSync(path.join(root, 'arction.yaml'), "project_name: BrakeControl\nschema_version: '1.4'\n");
  fs.writeFileSync(path.join(root, 'functional/design.yaml'), [
    'functions:',
    '  - {id: "fn:adas", name: Driver assistance}',
    '  - {id: "fn:aeb", name: Emergency braking, parent_ref: "fn:adas",',
    '     component_refs: ["comp:radar", "comp:fusion", "comp:decision", "comp:actuation"]}',
    'logical_components:',
    '  - {id: "comp:radar", name: Front radar}',
    '  - {id: "comp:fusion", name: Sensor fusion}',
    '  - {id: "comp:decision", name: Brake decision}',
    '  - {id: "comp:actuation", name: Brake actuation}', '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'interfaces/signals.yaml'), [
    'signals:',
    '  - {id: "sig:brakedemand", name: BrakeDemand, datatype: uint8, bit_length: 8}', '',
  ].join('\n'));
}

async function smoke() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-wiring-'));
  const root = path.join(temp, 'project');
  fixture(root);
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [__dirname, '--user-data-dir=' + temp, '--disable-gpu'],
  });
  const errors = [];
  const page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => { errors.push(e.message); console.error(e); });
  const card = id => page.locator('.part[title="' + id + '"]');
  const port = ref => page.locator('[data-handleid="' + ref + '"]');
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const dialog = page.getByRole('dialog');
  const field = name => ['Data type', 'Functional chain'].includes(name)
    ? dialog.getByRole('combobox', { name, exact: true })
    : dialog.getByLabel(name, { exact: true });
  const shots = process.env.ARCTION_SCREENSHOTS;
  async function capture(name) {
    if (shots) await page.screenshot({ path: path.join(shots, 'wiring-' + name + '.png') });
  }
  async function drag(from, to) {
    await from.dragTo(to);
    await dialog.waitFor();
  }
  async function addStep(from, to, name, type, first) {
    await drag(card('comp:' + from).locator('[data-handleid="new-output"]'),
      card('comp:' + to).locator('[data-handleid="new-input"]'));
    await field('Interface name').fill(name);
    await field('Data type').selectOption(type);
    if (first) {
      await field('Chain name').fill('AEB path');
      await field('Latency budget (ms)').fill('100');
    } else assert.equal(await field('Functional chain').inputValue(), 'fc:aeb_path');
    await click('Preview');
    const plan = dialog.getByRole('table', { name: 'Connection plan' });
    await plan.waitFor();
    assert.match(await plan.innerText(), first ? /create\s+AEB path/i : /extend\s+AEB path/i);
    if (to === 'actuation') {
      assert.match(await plan.innerText(), /reuse\s+BrakeDemand.*matched by name/i);
      await capture('preview');
    }
    await click('Apply connection');
    await dialog.waitFor({ state: 'hidden' });
    await port('comp:' + to + '.in.' + name.toLowerCase()).waitFor();
    await page.waitForTimeout(350);
  }
  try {
    await app.evaluate(({dialog}, project) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] });
    }, root);
    await click('Open project folder');
    await page.locator('nav').getByText('Functions', { exact: true }).click();
    const parent = card('fn:adas');
    await parent.waitFor();
    await page.waitForTimeout(500);
    const box = await parent.boundingBox();
    await page.mouse.move(box.x + 40, box.y + 35);
    await page.mouse.down();
    await page.mouse.move(box.x + 130, box.y + 90, { steps: 10 });
    await page.mouse.up();
    const transform = () => parent.evaluate(el => el.closest('.react-flow__node').style.transform);
    const initial = await transform();
    const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)),
      'layout:' + JSON.stringify([root, 'Functions', '']));
    assert.ok(saved['fn:adas']);
    await parent.dblclick();
    await card('fn:aeb').dblclick();
    await card('comp:radar').waitFor();
    await page.waitForTimeout(400);
    await addStep('radar', 'fusion', 'ObjectList', 'uint16', true);
    await addStep('fusion', 'decision', 'FusedTrack', 'uint32', false);
    await addStep('decision', 'actuation', 'brakedemand', 'uint8', false);
    const out = port('comp:radar.out.objectlist');
    const input = port('comp:fusion.in.objectlist');
    await drag(input, out);
    await dialog.getByText(/Reversed connection/).waitFor();
    assert.ok(await dialog.getByRole('button', { name: 'Preview' }).isDisabled());
    await click('Cancel');
    await drag(out, port('comp:decision.in.fusedtrack'));
    await dialog.getByText(/Incompatible types/).waitFor();
    await capture('incompatible');
    await click('Cancel');
    await drag(out, input);
    await field('Functional chain').waitFor();
    await click('Preview');
    await dialog.getByText(/No changes needed/).waitFor();
    assert.ok(await dialog.getByRole('button', { name: 'Apply connection' }).isDisabled());
    await click('Cancel');
    await page.keyboard.press('Control+s');
    await click('Save files');
    await page.getByText('Saved', { exact: true }).waitFor();
    const chain = fs.readFileSync(path.join(root, 'functional/functional_chains.yaml'), 'utf8');
    assert.equal(chain.match(/from: /g).length, 3);
    const signals = fs.readFileSync(path.join(root, 'interfaces/signals.yaml'), 'utf8');
    assert.equal(signals.match(/brakedemand/gi).length, 2);
    await page.locator('.react-flow__edge[aria-label*="AEB path"]').nth(2).waitFor();
    await capture('three-hops');
    await page.locator('.crumbs button').filter({ hasText: 'Driver assistance' }).click();
    await parent.waitFor();
    await click('All functions');
    await card('fn:aeb').waitFor({ state: 'detached' });
    assert.equal(await transform(), initial);
    assert.deepEqual(errors, []);
    console.log('ARC02 Electron smoke passed: 3 steps, same-name reuse, reversed and incompatible ports, idempotent retry, save and breadcrumb layout.');
  } catch (error) {
    await capture('failure');
    console.error((await page.locator('body').innerText()).slice(-1800));
    throw error;
  } finally {
    await app.evaluate(({BrowserWindow}) => {
      for (const win of BrowserWindow.getAllWindows()) win.removeAllListeners('close');
    });
    await app.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

smoke().catch(e => { console.error(e); process.exitCode = 1; });
