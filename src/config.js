'use strict';
// Loads the harness's own settings (versions.json) and a project's harness.config.json.
const fs = require('fs');
const path = require('path');

const HARNESS_ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  name: 'Unnamed dashboard project',
  specsDir: 'specs',
  fixturesDir: 'fixtures',
  dataDir: 'data',
  baselinesDir: 'baselines',
  reportsDir: 'reports',
  osdVersions: ['pinned', 'tracked'],
  // The screen the dashboards must work on. 1920x1200 at 125% = 1536x960 in browser pixels.
  screen: { width: 1920, height: 1200, scale: 1.25 },
  // Default dashboard panel size in OSD grid units (48 columns wide, rows ~20px tall).
  panel: { w: 48, h: 18 },
  edgeCases: ['sample', 'empty', 'single', 'sparse', 'many'],
  // Vega *warnings* that should count as failures. Vega *errors* always fail.
  failOnWarnings: [
    'Infinite extent',
    'Unrecognized function',
    'Unrecognized signal',
    'Unrecognized scale',
    'Unrecognized data set',
    'Undefined data set',
    'Cannot read prop',
    'is not a function'
  ],
  // Fraction of pixels allowed to differ from the approved screenshot (0.01 = 1%).
  visualThreshold: 0.01,
  // Per-spec overrides, keyed by spec file name without extension:
  // { "my-chart": { "panel": {"w":24,"h":15}, "edgeCases": ["sample","empty"], "skipVersions": ["1.3.15"] } }
  overrides: {}
};

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadVersions() {
  return readJson(path.join(HARNESS_ROOT, 'versions.json'));
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function familyFor(version, versions = loadVersions()) {
  const fam = versions.families.find((f) => version.startsWith(f.prefix));
  if (!fam) throw new Error(`No Vega family configured for OSD ${version} in versions.json`);
  return fam;
}

// Expands words like "pinned", "tracked", "latest", "all" into real version numbers.
function expandVersions(list, versions = loadVersions()) {
  const out = [];
  const tracked = [...versions.tracked].sort(compareVersions);
  for (const item of list) {
    if (item === 'pinned') out.push(...versions.pinned);
    else if (item === 'tracked') out.push(...tracked);
    else if (item === 'latest') { if (tracked.length) out.push(tracked[tracked.length - 1]); }
    else if (item === 'all') out.push(...versions.pinned, ...tracked);
    else if (/^\d+\.\d+\.\d+$/.test(item)) out.push(item);
    else throw new Error(`Unknown OSD version "${item}" (use a number like 3.6.0, or pinned / tracked / latest / all)`);
  }
  return [...new Set(out)].sort(compareVersions);
}

function loadProject(projectDir) {
  const dir = path.resolve(projectDir || process.cwd());
  const file = path.join(dir, 'harness.config.json');
  if (!fs.existsSync(file)) {
    throw new Error(`No harness.config.json found in ${dir}. Run "harness new <folder>" to start a project, or use --project <folder>.`);
  }
  const user = readJson(file);
  const cfg = { ...DEFAULTS, ...user };
  cfg.screen = { ...DEFAULTS.screen, ...(user.screen || {}) };
  cfg.panel = { ...DEFAULTS.panel, ...(user.panel || {}) };
  cfg.dir = dir;
  cfg.abs = (key) => path.join(dir, cfg[key]);
  return cfg;
}

// Settings for one spec, after applying overrides.
function specSettings(cfg, specName) {
  const o = cfg.overrides[specName] || {};
  return {
    panel: { ...cfg.panel, ...(o.panel || {}) },
    edgeCases: o.edgeCases || cfg.edgeCases,
    skipVersions: o.skipVersions || [],
    failOnWarnings: o.failOnWarnings || cfg.failOnWarnings,
    allowWarnings: o.allowWarnings || []
  };
}

// Approximate pixel size of a dashboard panel, so offline renders match real panels.
function panelPixels(cfg, panel) {
  const cssWidth = Math.round(cfg.screen.width / cfg.screen.scale);
  const colWidth = (cssWidth - 32) / 48;
  return {
    width: Math.max(100, Math.round(colWidth * panel.w) - 24),
    height: Math.max(80, panel.h * 20 - 44)
  };
}

// Screenshots differ slightly between machines (fonts), so each environment keeps its own
// approved set: baselines/ci/<version> for GitHub Actions, baselines/local/<version> elsewhere.
function baselineEnv() {
  return process.env.HARNESS_ENV || (process.env.GITHUB_ACTIONS === 'true' ? 'ci' : 'local');
}

module.exports = {
  baselineEnv,
  HARNESS_ROOT, DEFAULTS, loadVersions, loadProject, expandVersions, familyFor,
  compareVersions, specSettings, panelPixels, readJson
};
