const assert = require('node:assert/strict');

async function designNetwork(page) {
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const click = (name) => button(name).click();
  const dialog = page.getByRole('dialog');
  const choice = (name, value) =>
    dialog.getByRole('combobox', { name, exact: true }).selectOption(value);
  const number = (name, value) => dialog.getByLabel(name, { exact: true }).fill(String(value));
  const links = page.locator('.physical .wire-hit');
  const switches = page.locator('.physical .physical-switch');
  const rails = page.locator('.physical .trunk');
  const network = page.getByLabel('Network filter');
  const protocol = page.getByLabel('Protocol', { exact: true });
  const details = page.locator('.network-info');
  const capture = async (label) => {
    if (!process.env.STUDIO_CAPTURE) return;
    await page.waitForTimeout(500);
    await page.screenshot({ path: process.env.STUDIO_CAPTURE + '.' + label + '.png' });
  };
  async function apply() {
    await button('Preview', dialog).click();
    await button('Apply changes', dialog).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('.loading').waitFor({ state: 'hidden' });
  }

  await click('New');
  await click('New Architecture');
  await page.getByLabel('Project name').fill('Network lab');
  await page.getByLabel('Choose location').click();
  for (let i = 0; i < 3; i++) await click('Next');
  await click('Create');
  await page.locator('.projectName').filter({ hasText: 'Network lab' }).waitFor();
  await button('Physical Topology', page.locator('nav')).click();
  await click('Generate topology');
  await choice('Backbone network', 'AUTOMOTIVE_ETHERNET');
  await number('Switch ports', 3);
  await apply();
  await switches.first().waitFor();
  assert.equal(await switches.count(), 1);
  assert.equal(await links.count(), 2);
  await capture('star');
  // A free switch socket preselects the exact port on the cable form.
  await page
    .locator('.part[title="ecu:central_computer_1"] .ethernet-socket')
    .nth(2)
    .dragTo(page.locator('.part[title="ecu:zone_controller_2"] .target:not(.ethernet-socket)'));
  await dialog.waitFor();
  assert.equal(
    await dialog
      .locator('fieldset select')
      .evaluateAll((fields) => fields.filter((field) => field.value === 'eth3').length),
    1,
  );
  await button('Preview', dialog).click();
  await button('Cancel', dialog).click();
  assert.equal(await links.count(), 2);
  await page.getByTitle('Undo (Ctrl+Z)').click();
  await switches.first().waitFor({ state: 'hidden' });
  await click('Generate topology');
  await choice('Backbone network', 'AUTOMOTIVE_ETHERNET');
  await number('Controllers', 3);
  await choice('Ethernet layout', 'cascade');
  await choice('Link speed (Mbit/s)', '1000');
  await number('VLAN', 12);
  await number('Local CAN FD', 1);
  await number('Local LIN', 1);
  await apply();
  await switches.first().waitFor();
  assert.equal(await switches.count(), 2);
  assert.equal(await rails.count(), 6);
  assert.equal(await links.count(), 15);
  assert.equal(await page.locator('.part[title="bus:automotive_ethernet"]').count(), 0);
  await capture('mixed');
  await protocol.selectOption('AUTOMOTIVE_ETHERNET');
  await network.selectOption('bus:automotive_ethernet');
  assert.equal(await links.count(), 3);
  assert.equal(await rails.count(), 0);
  assert.match(await details.innerText(), /VLAN 12.*4 members.*3 physical links/);
  await capture('cascade');
  const cable = page.getByRole('button', {
    name: 'Select wire ecu:central_computer_1 to ecu:zone_controller_1',
  });
  await button('Auto layout').click();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const { x, y } = await cable.evaluate((path) => {
    const point = path
      .getPointAtLength(path.getTotalLength() * 0.5)
      .matrixTransform(path.getScreenCTM());
    return { x: point.x, y: point.y };
  });
  await page.mouse.dblclick(x, y);
  const point = page.locator('.physical .waypoint');
  await point.waitFor();
  const initialY = await point.getAttribute('cy');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 18, y + 28, { steps: 5 });
  await page.mouse.up();
  assert.notEqual(await point.getAttribute('cy'), initialY);
  await click('Lock route');
  await click('Auto layout');
  await page.locator('.waypoint.locked').waitFor();
  await click('Show logical');
  await page.locator('.part[title="bus:automotive_ethernet"]').waitFor();
  await capture('logical');
  await page
    .getByLabel('Locate physical link')
    .selectOption({ label: 'Central computer 1 to Zone controller 1' });
  await page.locator('.waypoint.locked').waitFor();
  await click('Unlock route');
  await click('Reset route');
  assert.equal(await point.count(), 0);
  await click('Show logical');
  await click('Show physical');
  assert.equal(await links.count(), 3);

  // Add a direct, separate host connection with two new ports.
  await click('Connect Ethernet');
  const endpoints = dialog.locator('fieldset');
  await endpoints.nth(0).locator('select').first().selectOption('ecu:central_computer_1');
  await endpoints.nth(1).locator('select').first().selectOption('ecu:zone_controller_3');
  await choice('Logical membership', '+');
  await number('VLAN ID', 42);
  await apply();
  await network.selectOption('bus:ethernet_42');
  assert.match(await details.innerText(), /Physical reachability not assessed/);
  assert.equal(await links.count(), 0);
  await button('Overview', page.locator('nav')).click();
  await click('Edit network stages');
  await dialog.getByText('Ethernet 42', { exact: true }).waitFor();
  await apply();
  await button('Physical Topology', page.locator('nav')).click();
  await network.selectOption('bus:ethernet_42');
  assert.equal(await links.count(), 1);
  assert.equal(await switches.count(), 0);
  await page.keyboard.press('Control+s');
  await click('Save files');
  await page.getByText('Saved', { exact: true }).waitFor();
  await click('New');
  await page.locator('.start-recent button').first().click();
  await button('Physical Topology', page.locator('nav')).click();
  await network.selectOption('bus:ethernet_42');
  assert.match(await details.innerText(), /VLAN 42.*2 members.*1 physical link/);
  assert.equal(await links.count(), 1);
  await capture('direct');
  await page.getByLabel('Locate physical link').selectOption({ index: 1 });
  await page.locator('.inspector [data-field="speed_mbps"] select').selectOption('100');
  await click('Apply');
  const error = page.locator('.results button').filter({ hasText: 'ETH-SPEED' }).first();
  await error.waitFor();
  await page.keyboard.press('Control+s');
  await click('Save files');
  await page.getByText('Saved', { exact: true }).waitFor();
  await click('New');
  await page.locator('.start-recent button').first().click();
  await page.getByRole('heading', { name: 'Architecture Overview', exact: true }).waitFor();
  await error.click();
  await button('Physical Topology', page.locator('nav')).click();
  assert.equal(
    await page.locator('.inspector [data-field="speed_mbps"] select').inputValue(),
    '100',
  );
  await click('Release');
  assert.ok(await button('Choose folder and release').isDisabled());
  await click('Cancel');
}
module.exports = { designNetwork };
