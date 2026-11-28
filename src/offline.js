'use strict';
// Offline checks: swap each OpenSearch query for saved sample responses ("fixtures"),
// automatically derive awkward data ("edge cases"), and draw the chart with the same
// Vega / Vega-Lite library versions that each OSD release bundles.
const fs = require('fs');
const path = require('path');
const { findDataSources, getPath, schemaInfo, isPlainObject } = require('./spec');

const OSD_FUNCTIONS = [
  'kibanaAddFilter', 'kibanaRemoveFilter', 'kibanaRemoveAllFilters', 'kibanaSetTimeFilter',
  'opensearchDashboardsAddFilter', 'opensearchDashboardsRemoveFilter',
  'opensearchDashboardsRemoveAllFilters', 'opensearchDashboardsSetTimeFilter'
];

// ---------- edge cases -------------------------------------------------------------------

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function sparsifyRow(row, parity = 1) {
  const r = clone(row);
  let changed = false;
  (function walk(o) {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!isPlainObject(o)) return;
    // Metric aggregations return { value: null } when there is nothing to measure.
    if ('value' in o && (typeof o.value === 'number' || o.value === null)) { o.value = null; changed = true; }
    if (isPlainObject(o._source)) {
      Object.keys(o._source).forEach((k, i) => { if (i % 2 === parity) { delete o._source[k]; changed = true; } });
    }
    Object.values(o).forEach(walk);
  })(r);
  if (!changed && isPlainObject(r)) {
    Object.keys(r).forEach((k, i) => { if (i % 2 === parity && k !== 'key') delete r[k]; });
  }
  return r;
}

function multiplyRow(row, n, step) {
  const r = clone(row);
  (function walk(o) {
    if (!isPlainObject(o)) return;
    for (const [k, v] of Object.entries(o)) {
      if (k === 'key' && typeof v === 'number') o[k] = v + n * step;
      else if (typeof v === 'string' && !/^\d{4}-\d\d-\d\d/.test(v)) o[k] = `${v} ${n}`;
      else if (isPlainObject(v)) walk(v);
    }
  })(r);
  return r;
}

const EDGE_CASES = {
  sample: (rows) => rows,
  empty: () => [],
  single: (rows) => rows.slice(0, 1),
  // Alternates which fields go missing, so every field is missing somewhere.
  sparse: (rows) => rows.map((row, i) => (i % 2 === 0 ? sparsifyRow(row, (i / 2) % 2 === 0 ? 1 : 0) : row)),
  many: (rows, target) => {
    if (!rows.length) return rows;
    target = target || Math.max(60, rows.length * 3);
    // Numeric keys (e.g. date histogram buckets) are shifted past the existing range.
    const keys = rows.map((r) => (r && typeof r.key === 'number' ? r.key : null)).filter((k) => k !== null);
    let interval = 1;
    if (keys.length > 1) interval = Math.max(1, (Math.max(...keys) - Math.min(...keys)) / (keys.length - 1));
    else if (keys.length === 1 && keys[0] > 1e11) interval = 86400000;
    const step = interval * rows.length;
    const out = rows.slice();
    for (let n = 1; out.length < target; n++) {
      for (const row of rows) { if (out.length >= target) break; out.push(multiplyRow(row, n, step)); }
    }
    return out;
  }
};

const EDGE_CASE_HELP = {
  sample: 'your sample data, as saved',
  empty: 'the query returns nothing',
  single: 'only one result',
  sparse: 'every other row has missing or null values',
  many: 'many more results and categories than usual (label overlap, legend overflow)'
};

// ---------- preparing a spec for offline rendering ----------------------------------------

function rowsFromResponse(response, property) {
  const v = property ? getPath(response, property) : response;
  if (v === undefined) {
    throw new Error(`format.property "${property}" was not found in the sample response`);
  }
  return Array.isArray(v) ? v : [v];
}

// Replaces every OpenSearch query in the spec with inline values built from the response.
function prepareOffline(spec, responses, { caseName = 'sample', size = null } = {}) {
  const s = clone(spec);
  const sources = findDataSources(s);
  for (const src of sources) {
    if (src.emsfile) { src.node.values = []; delete src.node.url; continue; }
    const resp = responses[src.name];
    if (resp === undefined) throw new Error(`no sample data for data source "${src.name}"`);
    const prop = src.format && src.format.property;
    const rows = rowsFromResponse(resp, prop);
    const fn = EDGE_CASES[caseName] || EDGE_CASES.sample;
    src.node.values = fn(rows);
    delete src.node.url;
    if (isPlainObject(src.node.format)) {
      delete src.node.format.property;
      if (Object.keys(src.node.format).length === 0) delete src.node.format;
    }
  }
  if (isPlainObject(s.config)) {
    delete s.config.kibana;
    delete s.config.opensearchDashboards;
    if (Object.keys(s.config).length === 0) delete s.config;
  }
  const composite = ['concat', 'hconcat', 'vconcat', 'facet', 'repeat'].some((k) => k in s);
  if (size && !composite) {
    // OSD always overrides the spec's own size with the panel size.
    s.width = size.width;
    s.height = size.height;
  }
  return s;
}

// ---------- rendering ----------------------------------------------------------------------

let registered = false;
function loadLibraries(vlFamily) {
  const vega = require('vega');
  if (!registered) {
    for (const name of OSD_FUNCTIONS) {
      try { vega.expressionFunction(name, () => true); } catch (e) { /* already defined */ }
    }
    registered = true;
  }
  const vl = require(`vega-lite-${vlFamily}`);
  return { vega, vl };
}

function makeLogger(vega, messages) {
  let level = vega.Warn;
  const push = (lvl) => function (...args) {
    messages.push({ level: lvl, text: args.map((a) => (a && a.message) || String(a)).join(' ') });
    return this;
  };
  return {
    level(l) { if (arguments.length) { level = l; return this; } return level; },
    error: push('error'),
    warn: push('warn'),
    info() { return this; },
    debug() { return this; }
  };
}

function countDataMarks(scene) {
  let count = 0;
  (function walk(node) {
    if (!node) return;
    if (node.marktype && node.items) {
      if (node.marktype !== 'group' && node.role === 'mark') count += node.items.length;
      node.items.forEach(walk);
    } else if (node.items) node.items.forEach(walk);
  })(scene);
  return count;
}

async function renderSpec(prepared, vlFamily) {
  const messages = [];
  const result = { messages, svg: null, dataMarks: 0, compiled: null };
  let vega; let vl;
  try {
    ({ vega, vl } = loadLibraries(vlFamily));
  } catch (e) {
    messages.push({ level: 'error', text: `Vega libraries are not installed - run "npm install" in the harness folder (${e.message.split("\n")[0]})` });
    return result;
  }
  const logger = makeLogger(vega, messages);
  let view;
  try {
    let vgSpec = prepared;
    if (schemaInfo(prepared).library === 'vega-lite') {
      vgSpec = vl.compile(prepared, { logger }).spec;
    }
    result.compiled = vgSpec;
    view = new vega.View(vega.parse(vgSpec), { renderer: 'none', logger, logLevel: vega.Warn });
    view.logger(logger);
    await view.runAsync();
    result.svg = await view.toSVG();
    result.dataMarks = countDataMarks(view.scenegraph().root);
  } catch (e) {
    messages.push({ level: 'error', text: e.message || String(e) });
  } finally {
    if (view) view.finalize();
  }
  return result;
}

// ---------- judging a render -----------------------------------------------------------------

function judge(render, { caseName, rowCount, failOnWarnings, allowWarnings }) {
  const problems = [];
  for (const m of render.messages) {
    if (allowWarnings.some((p) => m.text.includes(p))) continue;
    if (m.level === 'error') problems.push({ level: 'error', text: m.text });
    else if (failOnWarnings.some((p) => m.text.includes(p))) problems.push({ level: 'error', text: `Warning treated as failure: ${m.text}` });
    else problems.push({ level: 'warn', text: m.text });
  }
  if (render.svg && /NaN/.test(render.svg)) {
    problems.push({ level: 'error', text: 'The drawing contains NaN (not-a-number) positions - usually a missing, null or text value used as a number.' });
  }
  if (render.svg && caseName === 'sample' && rowCount > 0 && render.dataMarks === 0) {
    problems.push({ level: 'warn', text: 'Sample data was supplied but nothing was drawn. Check field names and format.property.' });
  }
  if (render.svg && caseName === 'empty' && render.dataMarks === 0) {
    problems.push({ level: 'info', text: 'With no data the panel is blank. Consider showing a "No data" message.' });
  }
  const status = problems.some((p) => p.level === 'error') ? 'fail' : problems.some((p) => p.level === 'warn') ? 'warn' : 'pass';
  return { status, problems };
}

// ---------- fixtures ----------------------------------------------------------------------------

// fixtures/<spec>/<data source>.json holds the raw OpenSearch response for that query.
// Any sub-folder fixtures/<spec>/<case name>/ holds an extra hand-made case.
function loadFixtures(fixturesDir, specName) {
  const dir = path.join(fixturesDir, specName);
  const base = {};
  const custom = {};
  if (!fs.existsSync(dir)) return { base, custom };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.json')) {
      base[path.basename(entry.name, '.json')] = JSON.parse(fs.readFileSync(p, 'utf8'));
    } else if (entry.isDirectory()) {
      custom[entry.name] = {};
      for (const f of fs.readdirSync(p)) {
        if (f.endsWith('.json')) custom[entry.name][path.basename(f, '.json')] = JSON.parse(fs.readFileSync(path.join(p, f), 'utf8'));
      }
    }
  }
  return { base, custom };
}

module.exports = {
  EDGE_CASES, EDGE_CASE_HELP, prepareOffline, renderSpec, judge, loadFixtures, rowsFromResponse,
  countDataMarks, OSD_FUNCTIONS
};
