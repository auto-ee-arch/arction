// Arction v0.8 live UI acceptance & screenshot verification (Electron Desktop Studio + Web Explorer 2.5.0).
// Runs against disposable copies under Xvfb; never touches historical source directories.
const { _electron, chromium } = require('playwright-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const evidence = process.env.ARCTION_SCREENSHOTS;
const errors = [];

function instrument(page) {
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error('PAGEERROR:', e);
  });
  page.setDefaultTimeout(30000);
  const nav = (name) => page.locator('nav').getByText(name, { exact: true }).click();
  const capture = async (name) => {
    const loading = page.locator('.studio .loading');
    if (await loading.count()) {
      await loading.waitFor({ state: 'hidden' }).catch(() => {});
    }
    await page.waitForTimeout(500);
    console.log('[capture]', name);
    if (evidence) {
      fs.mkdirSync(evidence, { recursive: true });
      await page.screenshot({ path: path.join(evidence, `${name}.png`), fullPage: false });
    }
  };
  return { nav, capture };
}

async function runStudioUx08(exampleDir) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-v08-ux08-'));
  const root = path.join(profile, 'project');
  fs.cpSync(exampleDir, root, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}.git`),
  });
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [__dirname, '--user-data-dir=' + profile, '--disable-gpu', '--no-sandbox'],
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1560, height: 960 });
  const { nav, capture } = instrument(page);
  try {
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, root);
    await page.getByRole('button', { name: 'Open project folder', exact: true }).click();
    await page.locator('nav').getByText('Functions', { exact: true }).waitFor();

    // 1. Functions BEFORE and AFTER filtering to AEB
    await nav('Functions');
    await page.getByTestId('function-filter-bar').waitFor();
    const fnBeforeCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Functions BEFORE:', fnBeforeCounts);
    await capture('studio-functions-before');

    await page.getByLabel('Function or chain filter').selectOption('fn:automaticemergencybraking');
    await page.waitForTimeout(600);
    const fnAfterCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Functions AFTER AEB:', fnAfterCounts);
    assert.notEqual(fnBeforeCounts, fnAfterCounts, 'Functions counts must narrow after AEB filter');
    await capture('studio-functions-after-aeb');

    // Reset before switching to Interfaces to capture Interfaces BEFORE
    await page.getByTestId('function-filter-bar').getByRole('button', { name: 'Reset' }).click();
    await page.waitForTimeout(400);

    // 2. Interfaces BEFORE and AFTER filtering to AEB
    await nav('Interfaces');
    await page.getByTestId('function-filter-bar').waitFor();
    const ifBeforeCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Interfaces BEFORE:', ifBeforeCounts);
    await capture('studio-interfaces-before');

    await page.getByLabel('Function or chain filter').selectOption('fn:automaticemergencybraking');
    await page.waitForTimeout(600);
    const ifAfterCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Interfaces AFTER AEB:', ifAfterCounts);
    assert.notEqual(ifBeforeCounts, ifAfterCounts, 'Interfaces counts must narrow after AEB filter');
    await capture('studio-interfaces-after-aeb');

    // Reset before Logical Network
    await page.getByTestId('function-filter-bar').getByRole('button', { name: 'Reset' }).click();
    await page.waitForTimeout(400);

    // 3. Logical Network BEFORE, AFTER AEB, and INTERSECTION with NetworkBar Protocol=CAN_FD
    await nav('Logical Network');
    await page.getByTestId('function-filter-bar').waitFor();
    const netBeforeCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Logical Network BEFORE:', netBeforeCounts);
    await capture('studio-network-before');

    await page.getByLabel('Function or chain filter').selectOption('fn:automaticemergencybraking');
    await page.waitForTimeout(700);
    const netAfterCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Logical Network AFTER AEB:', netAfterCounts);
    assert.notEqual(netBeforeCounts, netAfterCounts, 'Logical Network counts must narrow after AEB filter');
    await capture('studio-network-after-aeb');

    await page.getByLabel('Protocol', { exact: true }).selectOption('CAN_FD');
    await page.waitForTimeout(600);
    const netInterCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Logical Network INTERSECTION (AEB ∩ CAN_FD):', netInterCounts);
    assert.ok(netInterCounts.includes('∩'), 'Intersection hint should appear when combining Function + Protocol');
    await capture('studio-network-intersection');

    // Reset restores full Logical Network
    await page.getByTestId('function-filter-bar').getByRole('button', { name: 'Reset' }).click();
    await page.getByLabel('Protocol', { exact: true }).selectOption('');
    await page.waitForTimeout(500);
    const netResetCounts = await page.getByTestId('function-filter-counts').innerText();
    console.log('Logical Network RESET:', netResetCounts);
    assert.equal(netResetCounts, netBeforeCounts, 'Reset must restore original full Logical Network');

    assert.deepEqual(errors, [], 'Unexpected JS errors in UX08 studio run');
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.removeAllListeners('close');
    });
    await app.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function runStudioV08Views(schema15Dir) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-v08-views-'));
  const root = path.join(profile, 'project');
  fs.cpSync(schema15Dir, root, { recursive: true });
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [__dirname, '--user-data-dir=' + profile, '--disable-gpu', '--no-sandbox'],
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1560, height: 960 });
  const { nav, capture } = instrument(page);
  try {
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, root);
    await page.getByRole('button', { name: 'Open project folder', exact: true }).click();
    await page.locator('nav').getByText('Alternatives', { exact: true }).waitFor();

    // 1. Alternatives & Trade-Off Comparison
    await nav('Alternatives');
    await page.getByTestId('alternatives-view').waitFor();
    await page.getByLabel('Alternative name').fill('Option A Gateway');
    await page.getByRole('button', { name: 'Create alternative' }).click();
    await page.waitForTimeout(400);
    await page.getByLabel('Alternative name').fill('Option C MotionCANFD');
    await page.getByRole('button', { name: 'Create alternative' }).click();
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: /Compare Selected/ }).click();
    await page.getByTestId('tradeoff-comparison-matrix').waitFor();
    await capture('studio-alternatives');

    // 2. Comm & QoS (Ethernet QoS, PDUs & NM, SOA Instances)
    await nav('Comm & QoS');
    await page.getByTestId('comm-advanced-view').waitFor();
    await capture('studio-comm-qos');
    await page.getByRole('button', { name: /PDUs & NM/ }).click();
    await capture('studio-comm-pdu');
    await page.getByRole('button', { name: /SOA Instances/ }).click();
    await capture('studio-comm-soa');

    // 3. Offline UDS Diagnostics
    await nav('Diagnostics');
    await page.getByTestId('diagnostics-view').waitFor();
    await capture('studio-diagnostics');

    // 4. ISO/SAE 21434 Cybersecurity & IDPS
    await nav('Cybersecurity');
    await page.getByTestId('cybersecurity-view').waitFor();
    await capture('studio-cybersecurity');

    assert.deepEqual(errors, [], 'Unexpected JS errors in Schema 1.5 studio run');
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.removeAllListeners('close');
    });
    await app.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function runWebExplorer(exampleUrl, schema15Url) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1560, height: 960 } });
  const { nav, capture } = instrument(page);
  try {
    await page.goto(exampleUrl, { waitUntil: 'networkidle' });
    await nav('Functional');
    await page.getByTestId('function-filter-bar').waitFor();
    await capture('web-functional-before');

    const sel = page.getByLabel('Function or chain filter');
    await sel.selectOption('fn:automaticemergencybraking');
    await page.waitForTimeout(500);
    await capture('web-functional-filtered');

    await nav('Network & Signal Matrix');
    await page.waitForTimeout(400);
    await capture('web-network-filtered');

    await page.goto(schema15Url || exampleUrl, { waitUntil: 'networkidle' });
    await nav('QoS & SOA');
    await page.getByTestId('explorer-qos-view').waitFor();
    await capture('web-qos');

    await nav('Diagnostics');
    await page.getByTestId('explorer-diagnostics-view').waitFor();
    await capture('web-diagnostics');

    await nav('Cybersecurity');
    await page.getByTestId('explorer-cybersecurity-view').waitFor();
    await capture('web-cybersecurity');

    assert.deepEqual(errors, [], 'Unexpected JS errors in Web Explorer 2.5.0 run');
  } finally {
    await browser.close();
  }
}

const [mode, target, extra] = process.argv.slice(2);
if (mode === 'studio-ux08') {
  runStudioUx08(target).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else if (mode === 'studio-v08') {
  runStudioV08Views(target).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else if (mode === 'web') {
  runWebExplorer(target, extra).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  throw Error('Usage: node v08-smoke.cjs <studio-ux08|studio-v08|web> <target>');
}
