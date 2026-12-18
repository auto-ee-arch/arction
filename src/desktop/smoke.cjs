const { _electron } = require('playwright-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

async function removeProfile(temp) {
  try {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    // A lingering Windows lock on the disposable profile should not block packaging.
    if (process.platform !== 'win32' || error.code !== 'EBUSY') throw error;
    console.warn('Temporary smoke profile is still locked after retries:', error.message);
  }
}

async function smoke() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
  const root = path.join(temp, 'Vehicle model');
  let app, page;
  let failed = false;
  try {
    fs.cpSync(path.resolve(__dirname, '../../examples/auto_headlight_poc'), root, { recursive: true });
    app = await _electron.launch({
      executablePath: require('electron'),
      args: [__dirname, '--user-data-dir=' + temp, '--disable-gpu'],
    });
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
    await app.evaluate(({ dialog }, [parent, folder]) => {
      dialog.showOpenDialog = async (_window, options) => ({
        canceled: false,
        filePaths: [['Choose parent folder', 'Choose release folder'].includes(options.title) ? parent : folder],
      });
    }, [temp, root]);
    await page.getByText('New Architecture').click();
    await page.getByLabel('Project name').fill('Headlight');
    await page.getByLabel('Choose location').click();
    await page.getByText('Next', { exact: true }).click();
    await page.getByLabel('Single feature').click();
    await page.getByText('Next', { exact: true }).click();
    await page.getByText('Next', { exact: true }).click();
    await page.getByText('Create', { exact: true }).click();
    await page.locator('.projectName').filter({ hasText: 'Headlight' }).waitFor();
    assert.match(fs.readFileSync(path.join(temp, 'Headlight/arction.yaml'), 'utf8'), /design_scope: feature/);
    await require('./headlight.cjs').designHeadlight(page, temp);
    await page.getByTitle('Open project folder (Ctrl+O)').click();
    await page.locator('.part').first().waitFor();
    await checkLogo();
    await page.locator('.part[title="ecu:zonal_front"]').click();
    if (process.env.STUDIO_CAPTURE) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: process.env.STUDIO_CAPTURE });
    }
    await page.getByLabel('Search', { exact: true }).fill('SensorCluster_01');
    const explorer = page.getByRole('region', { name: 'Project sources' });
    const category = explorer.getByRole('button', { name: 'Communication interfaces', exact: true });
    const folder = explorer.getByRole('button', { name: 'pdus_frames', exact: true });
    const file = explorer.getByRole('button', { name: 'body_can_fd.yaml', exact: true });
    const item = explorer.getByRole('button', { name: 'SensorCluster_01', exact: true }).first();
    const headerIcon = await page.locator('.tree h3 svg').first().boundingBox();
    const leadingIcons = [];
    for (const row of [category, folder, file]) {
      assert.equal(await row.evaluate((node) => getComputedStyle(node).justifyContent), 'flex-start');
      const rowBox = await row.boundingBox();
      const iconBox = await row.locator('svg').boundingBox();
      assert.ok(rowBox && iconBox && Math.abs(iconBox.x - rowBox.x) < 10, 'Disclosure icon starts at the left of its row');
      leadingIcons.push(iconBox.x);
    }
    assert.ok(headerIcon && Math.abs(leadingIcons[0] - headerIcon.x) < 8, 'Category aligns with Explorer heading');
    assert.ok(leadingIcons[0] < leadingIcons[1] && leadingIcons[1] < leadingIcons[2], 'Folder and file nesting is indented');
    const itemBox = await item.boundingBox();
    assert.ok(itemBox && itemBox.x > leadingIcons[2], 'Object remains indented under its file');
    assert.equal(await item.evaluate((node) => getComputedStyle(node).textAlign), 'left');
    await item.click();
    await page.locator('.inspectorTabs').getByRole('tab', { name: /Network/i }).click();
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
    for (const view of ['Deployment', 'Functions', 'Logical Network', 'Power', 'Pinout', 'Harness', 'States']) {
      await page.locator('nav').getByText(view, { exact: true }).click();
      await page.locator('.part').first().waitFor();
    }
    await page.getByLabel('Search', { exact: true }).fill('');
    await page.locator('nav').getByText('Physical Topology').click();
    await page.locator('.tools').getByText('Bus', { exact: true }).click();
    if (!(await page.locator('#source').isVisible()))
      await page.locator('summary').filter({ hasText: 'Advanced' }).first().click();
    await page.locator('#source').fill('topology/bus-smoke.yaml');
    await page.getByLabel(/^ID /).first().fill('bus:smoke');
    await page
      .getByLabel(/^Name /)
      .first()
      .fill('Smoke');
    await page.getByLabel(/^Bitrate Kbps/).fill('500');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await page.locator('.part[title="bus:smoke"]').waitFor();
    await page.keyboard.press('Control+s');
    await page.getByText('Save files', { exact: true }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.match(fs.readFileSync(path.join(root, 'topology/bus-smoke.yaml'), 'utf8'), /bus:smoke/);
    const source = page.locator('.part[title="ecu:zonal_front"] .source');
    const target = page.locator('.part[title="bus:smoke"] .target');
    await source.dragTo(target);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByTitle('Review and save (Ctrl+S)').click();
    await page.getByText('Save files', { exact: true }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.match(fs.readFileSync(path.join(root, 'topology/bus-smoke.yaml'), 'utf8'), /ecu:zonal_front/);
    await require('./network-smoke.cjs').designNetwork(page);
    await require('./readiness-smoke.cjs').reviewReadiness(app, page, temp);
  } catch (error) {
    failed = true;
    if (page && !page.isClosed()) {
      try {
        if (process.env.STUDIO_CAPTURE)
          await page.screenshot({ path: process.env.STUDIO_CAPTURE + '.error.png' });
        console.error((await page.locator('body').innerText()).slice(-800));
      } catch (diagnosticError) {
        console.warn('Could not capture smoke diagnostics:', diagnosticError);
      }
    }
    throw error;
  } finally {
    try {
      if (app && failed) {
        // A failed edit can leave the test window waiting for a discard confirmation.
        await app
          .evaluate(({ BrowserWindow }) => {
            for (const win of BrowserWindow.getAllWindows()) win.removeAllListeners('close');
          })
          .catch(() => {});
      }
      // Playwright waits for process exit. Chromium's profile files can stay locked briefly on Windows.
      await app?.close();
      await removeProfile(temp);
    } catch (cleanupError) {
      if (!failed) throw cleanupError;
      console.warn('Smoke cleanup failed for %s:', temp, cleanupError);
    }
  }
  console.log('Electron smoke passed');
}
smoke().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
