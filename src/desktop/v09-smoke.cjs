// Arction v0.9 live UI acceptance & screenshot verification (Electron Desktop Studio + Web Explorer 2.6.0).
// Runs against disposable copies under Xvfb; never touches historical source directories.
const { _electron, chromium } = require('playwright-core');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const evidence = process.env.ARCTION_SCREENSHOTS;
const errors = [];

const SAMPLE_REQIF_XML = `<?xml version="1.0" encoding="UTF-8"?>
<REQ-IF xmlns="http://www.omg.org/spec/ReqIF/20110401/reqif.xsd">
  <CORE-CONTENT>
    <REQ-IF-CONTENT>
      <SPEC-OBJECTS>
        <SPEC-OBJECT IDENTIFIER="EXT-REQ-001" LONG-NAME="AEB Emergency Braking Updated">
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="AEB must brake within 120ms (updated from external RM tool)."/>
          </VALUES>
        </SPEC-OBJECT>
        <SPEC-OBJECT IDENTIFIER="EXT-REQ-002" LONG-NAME="OTA Safe Park Interlock">
          <VALUES>
            <ATTRIBUTE-VALUE-STRING THE-VALUE="OTA flashing is permitted only when vehicle is parked with driver consent."/>
          </VALUES>
        </SPEC-OBJECT>
      </SPEC-OBJECTS>
    </REQ-IF-CONTENT>
  </CORE-CONTENT>
</REQ-IF>`;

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

async function runStudioV09(schema16Dir) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-v09-studio-'));
  const root = path.join(profile, 'project');
  fs.cpSync(schema16Dir, root, { recursive: true });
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
    await page.locator('nav').getByText('Power', { exact: true }).waitFor();

    // 1. HW03 Hardware BOM & Cost Summary in Power view
    await nav('Power');
    await page.getByTestId('bom-cost-panel').waitFor();
    await page.getByTestId('bom-cost-panel').scrollIntoViewIfNeeded();
    await capture('v09-studio-bom-power');

    // 2. ALT03 Multi-Objective Pareto Optimizer in Alternatives view
    await nav('Alternatives');
    await page.getByTestId('pareto-optimizer-panel').waitFor();
    await page.getByTestId('pareto-optimizer-panel').scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: 'Run Pareto Optimizer' }).click();
    await page.getByTestId('pareto-frontier-results').waitFor();
    await page.getByTestId('pareto-frontier-results').scrollIntoViewIfNeeded();
    await capture('v09-studio-pareto-optimizer');

    // 3. SEC02 Offline OTA Orchestration & Power-Loss Simulator in Cybersecurity view
    await nav('Cybersecurity');
    await page.getByTestId('cybersecurity-view').waitFor();
    await page.getByRole('button', { name: /OTA Orchestration/i }).click();
    await page.getByTestId('ota-orchestration-panel').waitFor();
    const powerLossSelect = page.getByLabel(/Inject Power Loss/i);
    await powerLossSelect.selectOption('ecu:adas');
    await page.getByRole('button', { name: 'Simulate Offline' }).click();
    await page.getByTestId('ota-simulation-output').waitFor();
    await page.getByTestId('ota-simulation-output').scrollIntoViewIfNeeded();
    await capture('v09-studio-ota-orchestration');

    // 4. COL03 Local ReqIF 1.2 Preview (Update + Suspect Review + External Deleted Retention)
    await page.getByRole('button', { name: 'ReqIF', exact: true }).click();
    await page.getByTestId('reqif-modal').waitFor();
    await page.getByLabel('ReqIF XML content').fill(SAMPLE_REQIF_XML);
    await page.getByRole('button', { name: 'Preview ReqIF Import' }).click();
    await page.getByTestId('reqif-preview-summary').waitFor();
    await page.getByTestId('reqif-ext-deleted').waitFor();
    await capture('v09-studio-reqif-preview');
    await page.getByRole('button', { name: 'Apply ReqIF Import' }).click();
    await page.waitForTimeout(500);
    await page.getByTestId('reqif-modal').getByRole('button', { name: 'Close' }).click();

    // Save ReqIF import so workspace is clean before PR Summary & 3-way merge
    await page.getByRole('button', { name: /^Save/ }).click();
    await page.getByRole('button', { name: 'Save files' }).click();
    await page.waitForTimeout(600);

    // 5. COL02-GH Release Modal -> Export GitHub PR Summary
    await page.getByRole('button', { name: 'Release', exact: true }).click();
    await page.getByRole('dialog', { name: 'Release architecture' }).waitFor();
    await page.getByRole('button', { name: 'Export GitHub PR Summary' }).click();
    await page.getByTestId('pr-summary-preview').waitFor();
    await capture('v09-studio-pr-summary');
    await page.getByRole('dialog', { name: 'Release architecture' }).getByRole('button', { name: 'Cancel' }).click();

    // 6. COL01 Object-Level 3-Way Merge (Studio edit + concurrent Git/disk edit on same & disjoint fields)
    await nav('Physical Topology');
    await page.locator('.tree').getByRole('button', { name: 'Expand all' }).click();
    await page.waitForTimeout(300);
    await page.locator('.tree').getByText('Central Gateway', { exact: true }).first().click();
    await page.waitForTimeout(300);
    const nameInput = page.locator('.inspector [data-field="name"] input').first();
    await nameInput.fill('Central Gateway Local Edit');
    await nameInput.blur();
    await page.getByRole('button', { name: 'Save *', exact: true }).waitFor({ timeout: 10000 });

    // Simulate teammate git pull editing topology/hw.yaml on disk (conflicting ecu:gw.name + disjoint ecu:gw.weight_g & ecu:adas.weight_g)
    const hwPath = path.join(root, 'topology', 'hw.yaml');
    let hwYaml = fs.readFileSync(hwPath, 'utf8');
    hwYaml = hwYaml.replace('name: Central Gateway\n', 'name: Central Gateway Disk Pull\n');
    hwYaml = hwYaml.replace('weight_g: 450', 'weight_g: 495');
    hwYaml = hwYaml.replace('weight_g: 700', 'weight_g: 740');
    fs.writeFileSync(hwPath, hwYaml, 'utf8');

    const reviewExtBtn = page.locator('button', { hasText: 'External changes · Review' });
    await reviewExtBtn.waitFor({ timeout: 15000 });
    await reviewExtBtn.click();
    await page.getByTestId('external-sync-modal').waitFor();
    await page.getByTestId('merge-field-conflicts').waitFor();
    await capture('v09-studio-3way-merge');

    // Resolve field conflict and apply cleanly
    await page.getByLabel('Resolve ecu:gw.name').selectOption('local');
    await page.getByRole('button', { name: 'Reload and keep edits' }).click();
    await page.waitForTimeout(600);

    assert.deepEqual(errors, [], 'Unexpected JS errors in v0.9 Studio run');
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.removeAllListeners('close');
    });
    await app.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function runStudioLegacyCompat(exampleDir) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'arction-v09-compat-'));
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
  const { capture } = instrument(page);
  try {
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, root);
    await page.getByRole('button', { name: 'Open project folder', exact: true }).click();
    await page.getByRole('button', { name: 'Upgrade to 1.6', exact: true }).waitFor();
    await capture('v09-studio-example1-upgrade16');
    assert.deepEqual(errors, [], 'Unexpected JS errors in legacy Schema 1.2 compat run');
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) win.removeAllListeners('close');
    });
    await app.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function runWebExplorer(schema16Url) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 1560, height: 960 } });
  const { nav, capture } = instrument(page);
  try {
    await page.goto(schema16Url, { waitUntil: 'networkidle' });
    await page.getByText('v2.6.0').first().waitFor();

    // 1. Read-only HW03 BOM Cost Summary in Power Architecture
    await nav('Power Architecture');
    await page.getByTestId('bom-cost-panel').waitFor();
    await page.getByTestId('bom-cost-panel').scrollIntoViewIfNeeded();
    await capture('v09-web-bom-power');

    // 2. Read-only SEC02 OTA Orchestration in Cybersecurity
    await nav('Cybersecurity');
    await page.getByTestId('explorer-cybersecurity-view').waitFor();
    await page.getByTestId('explorer-ota-section').waitFor();
    await page.getByTestId('explorer-ota-section').scrollIntoViewIfNeeded();
    await capture('v09-web-cyber-ota');

    assert.deepEqual(errors, [], 'Unexpected JS errors in Web Explorer 2.6.0 run');
  } finally {
    await browser.close();
  }
}

const [mode, target] = process.argv.slice(2);
if (mode === 'studio-v09') {
  runStudioV09(target).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else if (mode === 'studio-compat') {
  runStudioLegacyCompat(target).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else if (mode === 'web') {
  runWebExplorer(target).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  throw Error('Usage: node v09-smoke.cjs <studio-v09|studio-compat|web> <target>');
}
