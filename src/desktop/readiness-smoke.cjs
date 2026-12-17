const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Exercise the full Studio bridge using a disposable version of the repository fixture.
async function reviewReadiness(app, page, temp) {
  const root = path.join(temp, 'Zonal EV');
  const output = path.join(temp, 'Bundles');
  fs.mkdirSync(output);
  fs.cpSync(path.resolve(__dirname, '../../examples/zonal_ev_1_2'), root, { recursive: true });
  const topology = path.join(root, 'topology/architecture.yaml');
  const original = fs.readFileSync(topology, 'utf8').replaceAll('\r\n', '\n');
  const [inventory, backbone] = original.split('networks:\n');
  const models = [20, 21, 40].map(vlan => backbone
    .replace('    modeling_stage: physical\n', '')
    .replace('vlan_id: 20', 'vlan_id: ' + vlan)
    .replace('Zonal Ethernet Backbone', 'Backbone VLAN ' + vlan)
    .replace('bus:eth_backbone', vlan === 20 ? 'bus:eth_backbone' : 'bus:vlan_' + vlan));
  const mixed = inventory.replaceAll('vlan_ids: [20]', 'vlan_ids: [20, 21, 40]')
    .replace('    name: Central Compute HPC', '    name: Central Compute HPC\n' +
      '    connectors: [{id: X1, pins: [{pin: A1, role: ADC_IN}]}]')
    .replace('    speed_mbps: 1000\n    a:', '    speed_mbps: 1000\n    harness_ref: hrn:old\n    a:') +
    'networks:\n' + models.join('\n') + '\nharnesses:\n  - id: hrn:old\n    name: Legacy harness\n';
  fs.writeFileSync(topology, mixed);
  fs.appendFileSync(path.join(root, 'variants/variants.yaml'),
    '\n  - id: extended_ev\n    name: Extended EV\n    features: {}\n');

  await app.evaluate(({ dialog }, [project, releases]) => {
    dialog.showOpenDialog = async (_window, options) => ({
      canceled: false,
      filePaths: [options.title === 'Choose release folder' ? releases : project],
    });
  }, [root, output]);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const view = name => button(name, page.locator('nav')).click();
  const modal = page.getByRole('dialog');
  const summary = page.getByLabel('Validation summary');
  async function capture(label) {
    if (process.env.STUDIO_CAPTURE) {
      await page.screenshot({ path: process.env.STUDIO_CAPTURE + '.' + label + '.png' });
    }
  }

  await page.getByTitle('Open project folder (Ctrl+O)').click();
  await button('Repair legacy wiring').waitFor();
  await page.getByLabel('Search', { exact: true }).fill('hrn:old');
  await click('Legacy harness');
  await page.getByText(/This source contains legacy wiring/).waitFor();
  await page.getByLabel('Search', { exact: true }).fill('');
  const initialSize = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const previous = win.getSize();
    win.setSize(1120, 710);
    return previous;
  });
  await page.waitForFunction(() => window.innerWidth <= 1120);
  assert.ok(await page.locator('main > header').evaluate(el => el.scrollWidth <= el.clientWidth));
  await click('Repair legacy wiring');
  await modal.getByText(/ECU connectors and pins/).click();
  await modal.getByText(/X1 pins/).waitFor();
  await capture('repair');
  await click('Cancel');
  assert.equal(fs.readFileSync(topology, 'utf8'), mixed);
  await click('Repair legacy wiring');
  await click('Back up and repair');
  await modal.getByText('Legacy wiring repair complete').waitFor();
  await click('Done');
  const backups = root + '-backups';
  const [backup] = fs.readdirSync(backups);
  assert.equal(fs.readFileSync(path.join(backups, backup, 'electrical-data/topology/architecture.yaml'),
    'utf8'), mixed);
  await summary.getByText('6 blockers').waitFor();
  await button('Issues 0').waitFor();
  assert.match(await summary.innerText(), /Unassessed networks\s+3/);
  const fits = el => el.scrollWidth <= el.clientWidth;
  assert.ok(await page.locator('.bottom .results').evaluate(fits), 'Findings fit the narrow panel');
  await click('Release');
  assert.ok(await button('Choose folder and release').isDisabled());
  const blockers = modal.getByRole('list', { name: 'Release blockers' }).getByRole('button');
  assert.equal(await blockers.count(), 3);
  assert.match(await blockers.first().innerText(), /base_ev, extended_ev/);
  assert.ok(await modal.locator('section').evaluate(fits), 'Release text wraps in a small window');
  await capture('release');
  await click('Cancel');
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), initialSize);
  if (initialSize[0] > 1150) await page.waitForFunction(() => window.innerWidth > 1120);
  await capture('overview');
  await click('Release');
  await modal.getByLabel('extended_ev').uncheck();
  await modal.getByText(/3 release blockers/).waitFor();
  await blockers.first().click();
  await page.locator('[data-field="modeling_stage"] select:focus').waitFor();
  await click('Edit network stages');
  await click('Preview');
  await modal.getByText('Review network stage changes').waitFor();
  await capture('stages');
  await click('Apply changes');
  await summary.getByText('No blockers reported').waitFor();
  await page.getByTitle('Undo (Ctrl+Z)').click();
  await summary.getByText('6 blockers').waitFor();
  await page.getByTitle('Redo (Ctrl+Y)').click();
  await summary.getByText('No blockers reported').waitFor();
  await page.getByTitle('Review and save (Ctrl+S)').click();
  await click('Save files');
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.equal(fs.readFileSync(topology, 'utf8').match(/modeling_stage: physical/g).length, 3);
  await view('Network Analysis');
  assert.equal(await page.getByText('Normal operation', { exact: true }).count(), 3);
  assert.equal(await page.getByText(/Disconnected:/).count(), 0);
  await view('Timing');
  await page.getByLabel('Timing summary').getByText(/0 of 1 over budget/).waitFor();
  await capture('timing');
  await click('View WCRT');
  await page.locator('h2:focus').filter({ hasText: 'WCRT End-to-End' }).waitFor();
  await capture('wcrt');

  await click('Release');
  await click('Choose folder and release');
  await modal.getByText('Not verified').waitFor();
  await capture('unverified');
  await click('Verify integrity');
  await modal.getByText(/Integrity verified/).waitFor();
  await capture('verified');
  const [name] = fs.readdirSync(output);
  for (const variant of ['base_ev', 'extended_ev']) {
    const file = path.join(output, name, variant, 'graph.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).drc_summary.warning_count, 0);
  }
  fs.appendFileSync(path.join(output, name, 'extended_ev/graph.json'), ' ');
  await click('Verify again');
  await modal.getByText(/Integrity check failed/).waitFor();
  await modal.getByText(/mismatched/).first().waitFor();
  await capture('mismatch');
  await click('Done');

  // A missing physical channel must still be actionable in both variants.
  const missing = path.join(temp, 'Missing channel');
  fs.cpSync(root, missing, { recursive: true });
  fs.writeFileSync(path.join(missing, 'topology/architecture.yaml'),
    fs.readFileSync(topology, 'utf8').replace('name: ai_temp_1', 'name: other'));
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, missing);
  await page.getByTitle('Open project folder (Ctrl+O)').click();
  await page.locator('.results').getByText(/ECU channel not found/).first().waitFor();
  await click('Release');
  assert.ok(await button('Choose folder and release').isDisabled());
  const warning = modal.getByRole('button', { name: /DRC-NET-003/ });
  assert.equal(await warning.count(), 1);
  assert.match(await warning.innerText(), /base_ev, extended_ev/);
  assert.match(await warning.innerText(), /interfaces\/interfaces.yaml:2/);
  await warning.scrollIntoViewIfNeeded();
  await capture('allocation');
  await warning.click();
  await page.locator('.inspector .summary').getByText('interfaces/interfaces.yaml').waitFor();
  assert.equal(await page.locator('.inspector [data-field="id"] input').inputValue(), 'sig:thermal_adc');
  await click('Release');
  await button('I/O allocation · alloc:io_thermal_adc', modal).click();
  await page.locator('[data-field="channel"] :focus').waitFor();
  assert.equal(await page.locator('[data-field="channel"] :focus').inputValue(), 'ai_temp_1');
}

module.exports = { reviewReadiness };
