const { _electron } = require('playwright-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

async function smoke() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
  const root = path.join(temp, 'Vehicle model');
  fs.cpSync(path.resolve(__dirname, '../../examples/auto_headlight_poc'), root, { recursive: true });
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [__dirname, '--user-data-dir=' + temp, '--disable-gpu'],
  });
  let page;
  try {
    page = await app.firstWindow();
    page.on('console', (m) => {
      if (m.type() === 'error') console.warn(m.text());
    });
    page.on('pageerror', (e) => console.error(e.message));
    page.setDefaultTimeout(15000);
    async function checkLogo() {
      const logo = page.locator('.brand img');
      await logo.waitFor();
      await logo.evaluate((image) => image.decode());
      assert.equal(await logo.evaluate((image) => new URL(image.src).pathname.split('/').pop()), 'Arction_1.png');
    }
    await checkLogo();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, root);
    await page.getByText('Open project folder').click();
    await page.locator('.part').first().waitFor();
    await checkLogo();
    await page.locator('.part[title="ecu:zonal_front"]').click();
    if (process.env.STUDIO_CAPTURE) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: process.env.STUDIO_CAPTURE });
    }
    await page.getByLabel('Search', { exact: true }).fill('SensorCluster_01');
    await page.getByRole('button', { name: 'SensorCluster_01', exact: true }).first().click();
    await page.getByLabel('Cycle Time Ms').fill('25');
    await page.keyboard.press('Control+s');
    await page.getByText('Save files', { exact: true }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.match(
      fs.readFileSync(path.join(root, 'interfaces/pdus_frames/body_can_fd.yaml'), 'utf8'),
      /cycle_time_ms: 25/,
    );
    await page.getByLabel('Variant preview').selectOption('base_ev');
    await page.locator('.part').first().waitFor();
    await page.getByLabel('Variant preview').selectOption('');
    for (const view of ['Deployment', 'Functions', 'Network', 'Power', 'Pinout', 'Harness', 'States']) {
      await page.locator('nav').getByText(view, { exact: true }).click();
      await page.locator('.part').first().waitFor();
    }
    await page.getByLabel('Search', { exact: true }).fill('');
    await page.locator('nav').getByText('Topology').click();
    await page.locator('.tools').getByText('Bus', { exact: true }).click();
    await page.locator('#source').fill('topology/bus-smoke.yaml');
    await page.getByLabel(/^ID /).first().fill('bus:smoke');
    await page
      .getByLabel(/^Name /)
      .first()
      .fill('Smoke');
    await page.getByLabel(/^Bitrate Kbps/).fill('500');
    await page.getByText('Apply', { exact: true }).click();
    await page.locator('.part[title="bus:smoke"]').waitFor();
    await page.keyboard.press('Control+s');
    await page.getByText('Save files', { exact: true }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.match(fs.readFileSync(path.join(root, 'topology/bus-smoke.yaml'), 'utf8'), /bus:smoke/);
    const source = page.locator('.part[title="ecu:zonal_front"] .source');
    const target = page.locator('.part[title="bus:smoke"] .target');
    await source.dragTo(target);
    await page.getByText('Apply', { exact: true }).click();
    await page.getByTitle('Review and save (Ctrl+S)').click();
    await page.getByText('Save files', { exact: true }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.match(fs.readFileSync(path.join(root, 'topology/bus-smoke.yaml'), 'utf8'), /ecu:zonal_front/);
    console.log('Electron smoke passed');
  } catch (error) {
    if (page && process.env.STUDIO_CAPTURE)
      await page.screenshot({ path: process.env.STUDIO_CAPTURE + '.error.png' });
    if (page) console.error((await page.locator('body').innerText()).slice(-800));
    throw error;
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}
smoke().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
