// Run against a disposable migrated fixture in the dev Compose service, under Xvfb.
const { _electron, chromium } = require('playwright-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const evidence = process.env.ARCTION_SCREENSHOTS;
const tabs = ['Overview & SPF', 'HARA & Goals', 'ASIL Propagation', 'Safety Mechanisms',
  'DFA & Independence', 'FMEDA Metrics', 'Fault Scenarios', 'FMEA Actions'];
const errors = [];

function instrument(page) {
  page.on('pageerror', e => { errors.push(e.message); console.error(e); });
  page.setDefaultTimeout(30000);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const nav = name => page.locator('nav').getByText(name, { exact: true }).click();
  const capture = async name => {
    if (!name.endsWith('-failure')) {
      await page.locator('.studio .loading').waitFor({state:'hidden'});
      const notices = await page.locator('.studio .notice').allInnerTexts();
      assert.deepEqual(notices, [], 'Unexpected Studio error during ' + name + ': ' + notices.join(', '));
    }
    await page.waitForTimeout(300);
    console.log(name, await page.locator('.status').first().textContent({timeout: 200}).catch(() => ''));
    if (evidence) await page.screenshot({path: path.join(evidence, name + '.png')});
  };
  return { button, click, nav, capture };
}

async function studio(source) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-review-'));
  const root = path.join(profile, 'project');
  fs.cpSync(source, root, { recursive: true });
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [__dirname, '--user-data-dir=' + profile, '--disable-gpu'],
  });
  const page = await app.firstWindow();
  const { button, click, nav, capture } = instrument(page);
  try {
    await app.evaluate(({dialog}, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, root);
    await click('Open project folder');
    await nav('Safety');
    await click('HARA & Goals');
    await click('Migrate HARA drafts');
    const dialog = page.getByRole('dialog');
    await dialog.getByText(/14 · SG01/i).waitFor();
    await capture('studio-migration');
    await click('Apply changes');
    await page.getByLabel('HARA summary').getByText('14', { exact: true }).first().waitFor();
    await capture('studio-hara');
    await click('Safety Mechanisms');
    await page.getByText('Import mechanisms', { exact: true }).click();
    await click('Preview import');
    await dialog.getByText(/76.*new/).waitFor();
    await capture('studio-mechanisms-preview');
    await click('Apply changes');
    await page.getByLabel('Mechanism summary').getByText('79', { exact: true }).first().waitFor();
    await capture('studio-mechanisms');
    await click('FMEA Actions');
    await page.getByLabel('Search Failure mode reviews').fill('BrakeIntervention');
    const reviews = page.getByRole('table', { name: 'Failure mode reviews' });
    await reviews.locator('button[aria-expanded]').first().click();
    await reviews.getByText('Add action', { exact: true }).click();
    await reviews.getByLabel('Action description').fill('Check brake fallback after relay loss');
    await reviews.getByLabel('Owner', { exact: true }).fill('Brake integration');
    await click('Preview action');
    await dialog.getByText('Review plan').click();
    await dialog.getByText(/Check brake fallback/).first().waitFor();
    await capture('studio-action-preview');
    await click('Apply changes');
    await page.getByLabel('Failure mode review summary').getByText('1', { exact: true }).first().waitFor();
    await page.keyboard.press('Control+s');
    await click('Save files');
    await page.getByText('Saved', { exact: true }).waitFor();
    if (process.env.ARCTION_EXPORT_COPY) {
      fs.cpSync(root, process.env.ARCTION_EXPORT_COPY, { recursive: true, errorOnExist: true, force: false });
    }
    for (const [i, tab] of tabs.entries()) {
      await click(tab);
      if (i > 0) await page.locator('.safety-panel').waitFor();
      if (tab === 'ASIL Propagation') {
        await page.getByPlaceholder('Goal, requirement or chain ID').fill('sg:sg07');
        await click('Analyze impact');
        const changes = page.getByRole('table', {name: /Proposed changes/});
        for (const id of ['sg:sg07', 'fc:sideobjectmask', 'sig:sideobjectmask']) {
          await changes.getByRole('checkbox', {name: id, exact: true}).check();
        }
        await capture('studio-safety-3');
        await click('Preview selected (3)');
        await dialog.getByText('3 object changes').waitFor();
        await capture('studio-asil-preview');
        await click('Apply changes');
        await dialog.waitFor({state:'hidden'});
        await page.getByText(/Validation complete|Preview selected \(3\) · done/).first().waitFor();
        await page.keyboard.press('Control+z');
        await page.getByPlaceholder('Goal, requirement or chain ID').waitFor();
        await page.locator('.studio .loading').waitFor({state:'hidden'});
        await page.getByText('Updating preview…', {exact:true}).waitFor({state:'hidden'});
        continue;
      }
      if (tab === 'FMEDA Metrics') await page.getByLabel('Project FMEDA results').getByText('31.7').waitFor();
      if (tab === 'Fault Scenarios') {
        const csv = fs.readFileSync(path.resolve(__dirname, '../../tests/fixtures/v07_quant/dual_brake_duplicate.csv'), 'utf8');
        await page.locator('textarea[aria-label="trajectory events"]').fill(csv);
        await click('Analyze trajectory');
        const duplicate = page.getByText(/Duplicate actuation/).first();
        await duplicate.waitFor();
        await duplicate.scrollIntoViewIfNeeded();
      }
      await capture('studio-safety-' + (i+1));
    }
    await nav('Variants');
    await page.getByLabel('Variant inheritance').waitFor();
    await capture('studio-variants');
    await click('Validate all');
    await page.getByRole('table', { name: 'Variant validation results' }).waitFor();
    await capture('studio-validation');
    await page.getByRole('tab', { name: 'Compare' }).click();
    await page.getByLabel('Base', { exact: true }).selectOption('low_trim');
    await page.getByLabel('Target', { exact: true }).selectOption('high_trim');
    await page.locator('.vvPane').getByRole('button', { name: 'Compare' }).click();
    await page.getByText(/2 feature differences/).waitFor();
    await capture('studio-compare');
    await click('Derived variant');
    const pane = page.locator('.vvPane');
    await pane.getByLabel('Extends', {exact:true}).selectOption('high_trim');
    await pane.getByLabel('ID', {exact:true}).fill('fleet');
    await pane.getByLabel('hud', {exact:true}).selectOption('false');
    await pane.getByRole('button', {name:'Preview', exact:true}).click();
    await pane.getByText(/Preview: creates/).waitFor();
    await capture('studio-variant-preview');
    await nav('Functions');
    const search = page.getByLabel('Search', {exact: true});
    await search.fill('automaticemergencybraking');
    await page.locator('.part[title="fn:automaticemergencybraking"]').click();
    await click('Focus on selected function');
    await page.getByRole('region', {name:'Related objects'}).getByText(/Indirect/).waitFor();
    await page.getByLabel('Filter related objects').fill('ecu:');
    for (const ecu of ['domain_controller_1', 'ecu_1_2', 'ecu_1_3']) {
      await page.getByRole('region', {name:'Related objects'}).locator('button[title="ecu:' + ecu + '"]').first().waitFor();
    }
    await capture('studio-focus');
    await nav('Deployment');
    await capture('studio-focused-deployment');
    await click('Exit focus');
    assert.equal(await search.inputValue(), 'automaticemergencybraking');
    await search.fill('');
    await nav('Requirements');
    await page.locator('.catalogRow').first().click();
    await click('Batch add children');
    await page.getByLabel(/Child titles/).fill(Array.from({length:6}, (_, i) => 'Diagnostic check ' + (i+1)).join('\n'));
    for (let i=1; i<=6; i++) await page.getByLabel('Function for child '+i).selectOption({index:i});
    await click('Preview');
    await dialog.locator('button.primary:enabled').waitFor();
    await capture('studio-children');
    await click('Apply changes');
    await page.locator('.catalogRow').filter({hasText:'Diagnostic check 6'}).waitFor();
    await click('Review requirement changes');
    await dialog.getByLabel('Title', {exact: true}).fill('Collect ECU versions on demand');
    await click('Preview');
    await page.getByText('6 downstream reviews').waitFor();
    await click('Apply changes');
    await page.getByLabel('Filter requirements').selectOption('suspect');
    await page.locator('.catalogRow').filter({hasText:'Suspect'}).nth(5).waitFor();
    await page.getByLabel('Filter requirements').locator('option[value="suspect"]')
      .filter({ hasText: 'Suspect (6)' }).waitFor({ state: 'attached' });
    await capture('studio-suspect');
    await page.keyboard.press('Control+z');
    await page.locator('.catalogRow').filter({hasText:'Suspect'}).first().waitFor({state:'hidden'});
    await page.keyboard.press('Control+y');
    await page.locator('.catalogRow').filter({hasText:'Suspect'}).nth(5).waitFor();
    await nav('Traceability');
    await page.getByLabel(/^Direct links 57\/57$/).waitFor();
    await capture('studio-trace');
    const trace = page.getByLabel('Trace from');
    await trace.selectOption('alloc:automaticemergencybraking_on_adas');
    await page.locator('.inspector button[title="Delete"]').click();
    await dialog.getByRole('button', {name:'Delete', exact:true}).click();
    await trace.locator('option[value="alloc:automaticemergencybraking_on_adas"]').waitFor({state:'detached'});
    await trace.selectOption('req:adas_brake_for_imminent_frontal_collision');
    await page.getByText('comp:automaticemergencybraking has no software allocation').first().waitFor();
    await page.getByLabel('Direct links 57/57').waitFor();
    await capture('studio-deployment-gap');
    await page.keyboard.press('Control+z');
    await page.getByLabel('End-to-end 57/57').waitFor();
    assert.deepEqual(errors, []);
  } catch (e) {
    await capture('studio-failure');
    console.error((await page.locator('body').innerText()).slice(-1800));
    throw e;
  } finally {
    await app.evaluate(({BrowserWindow}) => {
      for (const window of BrowserWindow.getAllWindows()) window.removeAllListeners('close');
    });
    await app.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function web(url) {
  const browser = await chromium.launch({executablePath: '/usr/bin/chromium'});
  const page = await browser.newPage({viewport: {width: 1580, height: 980}});
  const { click, nav, capture } = instrument(page);
  try {
    await page.goto(url);
    await nav('Safety (FMEA/FTA)');
    for (const [i, tab] of tabs.entries()) {
      await click(tab);
      if (i > 0) await page.locator('.safety-panel').waitFor();
      assert.equal(await page.getByText(/Migrate HARA drafts|Apply changes|Import mechanisms/).count(), 0);
      if (tab === 'FMEA Actions') {
        await page.getByRole('table', {name: 'Failure mode reviews'}).locator('button[aria-expanded]').first().click();
        await page.getByText('Check brake fallback after relay loss', { exact: true }).waitFor();
      }
      await capture('web-safety-' + (i+1));
    }
    await nav('Variants');
    await page.getByLabel('Variant inheritance').waitFor();
    await capture('web-variants');
    await nav('Functional');
    await page.getByRole('button', {name: /^Functions \(/}).click();
    await page.getByPlaceholder('Filter functions or components...').fill('automaticemergencybraking');
    await page.getByRole('button', {name: /fn:automaticemergencybraking/}).first().click();
    await click('Focus on selected function');
    await page.getByRole('region', {name:'Related objects'}).getByText(/Indirect/).waitFor();
    await page.getByLabel('Filter related objects').fill('ecu:');
    for (const ecu of ['domain_controller_1', 'ecu_1_2', 'ecu_1_3']) {
      await page.getByRole('region', {name:'Related objects'}).locator('button[title="ecu:' + ecu + '"]').first().waitFor();
    }
    await capture('web-focus');
    await nav('Physical & Hardware I/O');
    await page.locator('.physical-card[title="ecu:ecu_1_3"]').waitFor();
    await capture('web-physical');
    await click('Exit focus');
    assert.equal(await page.getByPlaceholder('Filter functions or components...').inputValue(), 'automaticemergencybraking');
    await page.getByRole('button', {name: /Traceability/}).first().click();
    await page.getByLabel('End-to-end breakpoints only').check();
    await capture('web-trace');
    assert.deepEqual(errors, []);
  } catch (e) {
    await capture('web-failure');
    console.error((await page.locator('body').innerText()).slice(-1200));
    throw e;
  } finally { await browser.close(); }
}

const [mode, target] = process.argv.slice(2);
if (!target || !['studio', 'web'].includes(mode)) throw Error('Expected studio <fixture> or web <URL>');
(mode === 'studio' ? studio(target) : web(target)).catch(e => { console.error(e); process.exitCode = 1; });
