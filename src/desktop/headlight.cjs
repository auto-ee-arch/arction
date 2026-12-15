const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Drive the renderer through public controls. The native directory picker is
// the only mocked integration. All source edits travel through the real engine.
async function designHeadlight(page, temp) {
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click();
  const view = (name) => button(name, page.locator('nav')).click();
  const modal = page.getByRole('dialog');
  async function wizard(name, fields = {}) {
    await click(name);
    for (const [label, value] of Object.entries(fields)) {
      const field = modal.getByLabel(label, { exact: true });
      if (typeof value === 'string') await field.fill(value);
      else await modal.getByRole('combobox', { name: label, exact: true }).selectOption(value);
    }
    await button('Preview', modal).click();
    await button('Apply changes', modal).click();
    await modal.waitFor({ state: 'hidden' });
    await page.locator('.loading').waitFor({ state: 'hidden' });
  }
  async function save() {
    await page.keyboard.press('Control+s');
    await click('Save files');
    await page.getByText('Saved', { exact: true }).waitFor();
  }
  const lines = 'Names · one per line';
  await page.getByRole('heading', {name: 'Architecture Overview'}).waitFor();
  await page.getByText('No requirements authored.', {exact:true}).first().waitFor();
  await view('Requirements');
  await wizard('Add requirements', { [lines]: 'Vehicle lighting' });
  // Simulate renderer loss before saving. Only the recovery area should have changed.
  assert.deepEqual(fs.readdirSync(path.join(temp, 'Headlight/requirements')), []);
  await page.reload();
  await page.locator('.start-recent button').first().click();
  await click('Restore edits');
  await view('Requirements');
  await page.locator('.catalog button').filter({ hasText: 'Vehicle lighting' }).click();
  await wizard('Add child', { [lines]: 'Headlights' });
  await wizard('Add child', { [lines]: 'Automatic beam' });
  await save();
  await click('New');
  await page.locator('.start-recent button').first().click();
  await click('Release');
  await modal.getByText(/Link 'Automatic beam'/).waitFor();
  assert.ok(await button('Choose folder and release').isDisabled());
  await click('Cancel');
  await view('Requirements');
  await page.locator('.catalog button').filter({ hasText: 'Automatic beam' }).click();
  await wizard('Create or link function', { [lines]: 'Control lights' });
  await wizard('Add subfunction', { [lines]: 'Sense light\nDecide beam' });
  await page.locator('.part[title="fn:sense_light"]').click();
  await wizard('Implement function');
  await page.locator('.part[title="fn:decide_beam"]').click();
  await wizard('Implement function');
  await view('Interfaces');
  await wizard('Connect components', {
    Producer: { label: 'Sense light' },
    Consumer: { label: 'Decide beam' },
    'Data name': 'Ambient light',
    Unit: 'lux',
  });
  await view('Physical Topology');
  await wizard('Generate topology', { Architecture: { value: 'distributed' } });
  await view('Deployment');
  await wizard('Deploy components', {
    'Sense light': { label: 'ECU 1' },
    'Decide beam': { label: 'ECU 2' },
  });
  await view('Logical Network');
  await wizard('Bind signal to bus', {
    Signal: { label: 'Ambient light' },
    Sender: { label: 'ECU 1' },
    Receiver: { label: 'ECU 2' },
  });
  await view('Variants');
  await wizard('Create variant', { 'Variant name': 'Premium' });
  await view('Traceability');
  await page.locator('.designTrace select').selectOption({ value: 'req:vehicle_lighting' });
  await page.locator('.designTrace button').filter({ hasText: 'ECU 1' }).first().waitFor();
  await save();
  await click('Release');
  await click('Choose folder and release');
  await page.getByText('Release complete').waitFor();
  await click('Done');
  const released = fs.readdirSync(temp).find((name) => name.startsWith('release-'));
  assert.ok(released);
  for (const trim of ['default', 'premium'])
    assert.ok(fs.existsSync(path.join(temp, released, trim, 'manifest.sha256')));
}
module.exports = { designHeadlight };
