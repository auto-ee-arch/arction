const fs = require('node:fs');
const path = require('node:path');

const commands = new Set([
  'project.close',
  'project.getTree',
  'project.getGraph',
  'project.diff',
  'project.validate',
  'validation.cancel',
  'validation.forceFull',
  'project.recoveryPreview',
  'project.revert',
  'file.revert',
  'entity.revert',
  'diagnostic.previewFix',
  'diagnostic.applyFix',
  'safety.compare',
  'requirements.batchCreateChildrenPreview',
  'requirements.batchCreateChildren',
  'requirements.updatePreview',
  'requirements.update',
  'requirements.clearSuspect',
  'requirements.markDriftSuspectsPreview',
  'requirements.markDriftSuspects',
  'requirements.governanceInfo',
  'functional.validateConnection',
  'functional.connectPortsPreview',
  'functional.connectPortsApply',
  'analysis.relatedObjects',
  'analysis.requirementGovernance',
  'analysis.traceCoverage',
  'analysis.pduNm',
  'analysis.soaInstances',
  'analysis.ethernetQos',
  'analysis.diagnostics',
  'analysis.cybersecurity',
  'soa.previewMigrateProvider',
  'soa.applyMigrateProvider',
  'alternative.create',
  'alternative.list',
  'alternative.open',
  'alternative.updateEntity',
  'alternative.createEntity',
  'alternative.deleteEntity',
  'alternative.saveSources',
  'alternative.setCost',
  'alternative.delete',
  'alternative.export',
  'alternative.previewAdopt',
  'alternative.adopt',
  'alternative.provenance',
  'alternative.compare',
  'safety.suggestAsil',
  'safety.approveHazardousEvent',
  'safety.approveSafetyGoal',
  'safety.editHaraSourcePreview',
  'safety.editHaraSource',
  'safety.reconcileApprovalsPreview',
  'safety.reconcileApprovals',
  'safety.migrateHaraDraftsPreview',
  'safety.migrateHaraDrafts',
  'safety.analyzeAsilPropagation',
  'safety.applyAsilPropagation',
  'safety.listMechanismTemplates',
  'safety.loadTemplatePack',
  'safety.instantiateMechanismPreview',
  'safety.instantiateMechanism',
  'safety.setMechanismStatus',
  'safety.listMechanisms',
  'safety.importMechanismsPreview',
  'safety.importMechanisms',
  'safety.getHaraPayload',
  'safety.analyzeDfa',
  'safety.analyzeFmeda',
  'safety.importFmedaPreview',
  'safety.importFmeda',
  'safety.analyzeTrajectory',
  'safety.analyzeFaultScenarios',
  'safety.recordFaultRunPreview',
  'safety.recordFaultRun',
  'safety.quantPayload',
  'fmea.closure',
  'fmea.addActionPreview',
  'fmea.addAction',
  'fmea.updateAction',
  'fmea.setRatings',
  'fmea.reconcileExpiryPreview',
  'fmea.reconcileExpiry',
  'variants.validateAll',
  'variants.compare',
  'variants.createDerivedPreview',
  'variants.createDerived',
  'variants.upsertConstraintPreview',
  'variants.upsertConstraint',
  'network.createFromSelection',
  'network.attachNodes',
  'network.migrateNodes',
  'frame.autoPack',
  'e2e.previewBatch',
  'e2e.applyBatch',
  'routing.suggestPaths',
  'routing.queryWithoutGateway',
  'io.previewBatch',
  'io.applyBatch',
  'baseline.compare',
  'exchange.matrix',
  'exchange.previewImport',
  'exchange.applyImport',
  'exchange.export',
  'reqif.previewImport',
  'reqif.applyImport',
  'reqif.export',
  'pr.summary',
  'bom.report',
  'optimizer.run',
  'optimizer.adopt',
  'ota.report',
  'ota.simulate',
  'project.externalStatus',
  'project.externalReview',
  'project.externalApply',
  'project.migrationPreview',
  'project.migrate',
  'project.save',
  'project.restore',
  'project.discard',
  'project.batch',
  'topology.preview',
  'entity.get',
  'entity.create',
  'entity.update',
  'entity.delete',
  'entity.rename',
  'entity.references',
  'relation.connect',
  'relation.disconnect',
  'history.undo',
  'history.redo',
]);

const CREATE_FIELDS = new Set([
  'name',
  'description',
  'scope',
  'author',
  'project_version',
  'variants',
  'architecture',
  'zones',
  'central',
  'network',
  'ethernet_layout',
  'speed_mbps',
  'vlan',
  'switch_ports',
  'local_buses',
  'custom_edges',
  'additional_buses',
]);

const RELEASE_FIELDS = new Set(['version', 'variants', 'formats', 'ecus', 'strict_warnings']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickFields(source, allowed) {
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key)) out[key] = value;
  }
  return out;
}

function writeJsonAtomic(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readRecent(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(data)) {
      return data.filter((p) => typeof p === 'string' && path.isAbsolute(p)).slice(0, 5);
    }
  } catch {
    // History is optional and a new profile has no history file.
  }
  return [];
}

function preferences(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // Older and new profiles can safely start with defaults.
  }
  return {};
}

function withDefault(options, candidate) {
  try {
    if (
      typeof candidate === 'string' &&
      path.isAbsolute(candidate) &&
      fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()
    ) {
      return { ...options, defaultPath: candidate };
    }
  } catch {
    // A disconnected or inaccessible location is not a suitable default.
  }
  return options;
}

function projectRequests(engine, choose, profile) {
  const history = path.join(profile, 'recent-projects.json');
  let recent = readRecent(history);
  let location;
  let activeRoot;
  let openGeneration = 0;
  let lastRelease;
  const preferenceFile = path.join(profile, 'project-directories.json');
  const prefs = preferences(preferenceFile);
  const releaseParents = new Map(
    Object.entries(prefs.releaseParents ?? {}).filter(
      ([root, parent]) => path.isAbsolute(root) && typeof parent === 'string' && path.isAbsolute(parent),
    ),
  );

  function saveDirectories() {
    try {
      writeJsonAtomic(preferenceFile, {
        ...prefs,
        releaseParents: Object.fromEntries(releaseParents),
      });
    } catch (error) {
      console.warn('Could not update project directory preferences.', error.message);
    }
  }

  async function open(method, params) {
    const result = await engine.request(method, params);
    activeRoot = result.root;
    openGeneration += 1;
    lastRelease = undefined;
    if (method === 'project.create') prefs.createParent = path.dirname(result.root);
    if (method === 'project.open') prefs.openParent = path.dirname(result.root);
    saveDirectories();
    recent = [result.root, ...recent.filter((p) => p !== result.root)].slice(0, 5);
    try {
      writeJsonAtomic(history, recent);
    } catch (error) {
      console.warn('Could not update project history.', error.message);
    }
    return result;
  }

  return async (method, rawParams = {}) => {
    const params = rawParams === undefined ? {} : rawParams;
    if (!isPlainObject(params)) throw Error('Invalid request parameters.');
    if (method === 'project.recent') return recent;
    if (method === 'project.close') {
      activeRoot = undefined;
      openGeneration += 1;
      lastRelease = undefined;
      return engine.request(method, {});
    }
    if (method === 'project.location') {
      const parent = await choose(
        withDefault({ title: 'Choose parent folder', properties: ['openDirectory'] }, prefs.createParent),
      );
      if (parent) location = parent;
      return parent;
    }
    if (method === 'project.create') {
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      if (!location || location !== params.parent) throw Error('Choose a project location.');
      if (
        !name ||
        /[<>:"/\\|?*\x00-\x1f]|\.$/.test(name) ||
        /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
      )
        throw Error('Enter a valid project folder name.');
      // The renderer supplies a single child name. Only a native dialog grants a parent path.
      const options = { ...pickFields(params, CREATE_FIELDS), name, path: path.join(location, name) };
      return open(method, options);
    }
    if (method === 'project.open') {
      if ('recent' in params) {
        const index = params.recent;
        if (!Number.isInteger(index) || !recent[index]) throw Error('Choose a recent project.');
        return open(method, { path: recent[index] });
      }
      const selected = await choose(withDefault(
        params.folder
          ? { title: 'Open Arction project', properties: ['openDirectory'] }
          : {
              title: 'Open arction.yaml',
              properties: ['openFile'],
              filters: [{ name: 'Project manifest', extensions: ['yaml'] }],
            },
        prefs.openParent,
      ));
      return selected ? open(method, { path: selected }) : null;
    }
    if (method === 'project.release') {
      const root = activeRoot;
      const generation = openGeneration;
      const out = await choose(withDefault(
        { title: 'Choose release folder', properties: ['openDirectory'] },
        releaseParents.get(root),
      ));
      if (!out) return null;
      if (generation !== openGeneration) {
        throw Error('The active project changed. Choose a release folder again.');
      }
      const result = await engine.request(method, { ...pickFields(params, RELEASE_FIELDS), out });
      if (result?.path && Array.isArray(result.variants) && root) {
        releaseParents.set(root, out);
        saveDirectories();
        if (generation === openGeneration) {
          lastRelease = { path: result.path, variants: result.variants };
        }
      }
      return result;
    }
    if (method === 'project.verifyRelease') {
      if (!lastRelease) throw Error('Complete a release before verifying it.');
      return engine.request(method, lastRelease);
    }
    if (!commands.has(method)) throw Error('Unknown command');
    return engine.request(method, params);
  };
}

module.exports = { projectRequests };
