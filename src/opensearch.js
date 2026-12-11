'use strict';
// Talking to the local test OpenSearch: loading sample data, capturing query responses
// as offline fixtures, and generating synthetic documents from an index mapping.
const fs = require('fs');
const path = require('path');
const { OS_URL } = require('./stack');
const { listSpecs, parseSpecText, findDataSources, isPlainObject } = require('./spec');
const log = require('./log');

async function os(method, urlPath, body, { ndjson = false, okStatuses = [] } = {}) {
  const res = await fetch(`${OS_URL}${urlPath}`, {
    method,
    headers: { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
    body: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch (e) { json = text; }
  if (!res.ok && !okStatuses.includes(res.status)) {
    throw new Error(`${method} ${urlPath} failed (${res.status}): ${explainError(json, text)}`);
  }
  return json;
}

// Digs the useful part out of an OpenSearch error: the deepest reason, and for script
// errors the offending script line and position.
function explainError(json, text) {
  if (!json || !json.error || typeof json.error !== 'object') return String(text).slice(0, 500);
  const parts = [];
  const seen = new Set();
  (function walk(e) {
    if (!e || typeof e !== 'object' || seen.has(e)) return;
    seen.add(e);
    if (e.reason && !parts.includes(e.reason)) parts.push(e.reason);
    if (Array.isArray(e.script_stack)) parts.push(`script: ${e.script_stack.join(' | ')}`);
    if (e.position && e.position.offset != null) parts.push(`at script character ${e.position.offset}`);
    (e.root_cause || []).forEach(walk);
    (e.failed_shards || []).forEach((f) => walk(f.reason));
    walk(e.caused_by);
  })(json.error);
  return parts.join(' / ') || json.error.type;
}

// ---------- loading data ----------------------------------------------------------------------

function normaliseMapping(raw) {
  if (!raw) return undefined;
  if (raw.properties) return raw;
  if (raw.mappings) return raw.mappings;
  const first = Object.values(raw)[0];               // output of GET <index>/_mapping
  if (first && first.mappings) return first.mappings;
  return raw;
}

function readDocs(dir) {
  const nd = path.join(dir, 'docs.ndjson');
  const js = path.join(dir, 'docs.json');
  if (fs.existsSync(nd)) {
    return fs.readFileSync(nd, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
      try { return JSON.parse(l); } catch (e) { throw new Error(`${nd} line ${i + 1} is not valid JSON`); }
    });
  }
  if (fs.existsSync(js)) return JSON.parse(fs.readFileSync(js, 'utf8'));
  return [];
}

// Every folder in data/ is one index: data/<index>/mapping.json (optional) + docs.ndjson or docs.json.
async function loadData(cfg) {
  const dataDir = cfg.abs('dataDir');
  if (!fs.existsSync(dataDir)) { log.warn(`No ${cfg.dataDir}/ folder - nothing to load.`); return; }
  const indices = fs.readdirSync(dataDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  log.title(`Loading ${indices.length} index(es) into ${OS_URL}`);
  for (const index of indices) {
    const dir = path.join(dataDir, index);
    const mappingFile = path.join(dir, 'mapping.json');
    const mappings = fs.existsSync(mappingFile) ? normaliseMapping(JSON.parse(fs.readFileSync(mappingFile, 'utf8'))) : undefined;
    const docs = readDocs(dir);
    await os('DELETE', `/${encodeURIComponent(index)}`, null, { okStatuses: [404] });
    await os('PUT', `/${encodeURIComponent(index)}`, { settings: { number_of_shards: 1, number_of_replicas: 0 }, ...(mappings ? { mappings } : {}) });
    for (let i = 0; i < docs.length; i += 1000) {
      const chunk = docs.slice(i, i + 1000);
      const bulk = chunk.map((d) => `{"index":{}}\n${JSON.stringify(d)}`).join('\n') + '\n';
      const res = await os('POST', `/${encodeURIComponent(index)}/_bulk`, bulk, { ndjson: true });
      if (res.errors) {
        const bad = res.items.find((it) => it.index && it.index.error);
        throw new Error(`Some documents in ${index} were rejected: ${bad.index.error.reason}`);
      }
    }
    await os('POST', `/${encodeURIComponent(index)}/_refresh`);
    log.ok(`${index}: ${docs.length} documents${mappings ? ' (with mapping)' : ''}`);
  }
}

// ---------- turning an OSD Vega query into a plain OpenSearch query -----------------------------

const WIDE_RANGE = { gte: 'now-30y', lte: 'now+30y' };

function resolvePlaceholders(body) {
  const b = JSON.parse(JSON.stringify(body || {}));
  (function walk(o) {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!isPlainObject(o)) return;
    for (const [k, v] of Object.entries(o)) {
      if (v === '%dashboard_context-must_clause%') o[k] = { match_all: {} };
      else if (v === '%dashboard_context-must_not_clause%' || v === '%dashboard_context-filter_clause%') o[k] = [];
      else if (isPlainObject(v) && v['%timefilter%']) {
        const rest = { ...v }; delete rest['%timefilter%']; delete rest.shift; delete rest.unit;
        o[k] = { ...rest, ...WIDE_RANGE };
      } else if (isPlainObject(v) && v['%autointerval%'] && k === 'interval') {
        delete o[k]; o.fixed_interval = '1d';
      } else walk(v);
    }
  })(b);
  return b;
}

function toSearchRequest(url) {
  const body = resolvePlaceholders(url.body);
  const tf = url['%timefield%'];
  if (url['%context%'] || url['%context_query%']) {
    body.query = tf ? { bool: { must: [{ range: { [tf]: WIDE_RANGE } }] } } : { match_all: {} };
  }
  return { index: url.index, body };
}

async function capture(cfg, { only } = {}) {
  const specs = listSpecs(cfg.abs('specsDir')).filter((s) => !only || only.includes(s.name));
  log.title(`Capturing sample responses from ${OS_URL}`);
  for (const s of specs) {
    let spec;
    try { spec = parseSpecText(s.text, s.file); } catch (e) { log.fail(e.message); continue; }
    const sources = findDataSources(spec).filter((src) => !src.emsfile);
    if (!sources.length) { log.info(`${s.name}: no OpenSearch queries`); continue; }
    const dir = path.join(cfg.abs('fixturesDir'), s.name);
    fs.mkdirSync(dir, { recursive: true });
    for (const src of sources) {
      const { index, body } = toSearchRequest(src.url);
      try {
        const res = await os('POST', `/${encodeURIComponent(index)}/_search`, body);
        delete res.took; delete res._shards; delete res.timed_out;
        fs.writeFileSync(path.join(dir, `${src.name}.json`), JSON.stringify(res, null, 2) + '\n');
        const hits = res.hits && res.hits.total != null ? (res.hits.total.value ?? res.hits.total) : '?';
        log.ok(`${s.name} / ${src.name}: saved (${hits} matching documents)`);
      } catch (e) {
        log.fail(`${s.name} / ${src.name}: ${e.message}`);
      }
    }
  }
}

// ---------- synthetic data ------------------------------------------------------------------------

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function generateDocs(mapping, { count = 200, values = {}, seed = 42 } = {}) {
  const rand = rng(seed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const now = Date.now(); const year = 365 * 86400000;
  function make(props, prefix, i) {
    const doc = {};
    for (const [field, def] of Object.entries(props || {})) {
      const full = prefix ? `${prefix}.${field}` : field;
      const hint = values[full];
      if (hint && !Array.isArray(hint) && hint.nullRate && rand() < hint.nullRate) { doc[field] = null; continue; }
      if (Array.isArray(hint) && hint.length) { doc[field] = pick(hint); continue; }
      if (hint && Array.isArray(hint.examples) && hint.examples.length) { doc[field] = pick(hint.examples); continue; }
      if (hint && hint.min != null && hint.max != null) {
        const x = hint.min + rand() * (hint.max - hint.min);
        doc[field] = hint.integer ? Math.round(x) : Math.round(x * 100) / 100;
        continue;
      }
      if (hint && hint.from && hint.to) {
        const a = Date.parse(hint.from); const b = Date.parse(hint.to);
        if (!Number.isNaN(a) && !Number.isNaN(b)) { doc[field] = new Date(a + rand() * (b - a)).toISOString(); continue; }
      }
      const t = def.type || (def.properties ? 'object' : 'keyword');
      switch (t) {
        case 'object': doc[field] = make(def.properties, full, i); break;
        case 'nested': doc[field] = [make(def.properties, full, i), make(def.properties, full, i + 1)]; break;
        case 'date': doc[field] = new Date(now - 3 * year + rand() * 6 * year).toISOString(); break;
        case 'boolean': doc[field] = rand() > 0.5; break;
        case 'integer': case 'long': case 'short': case 'byte': doc[field] = Math.floor(rand() * 1000); break;
        case 'float': case 'double': case 'half_float': case 'scaled_float': doc[field] = Math.round(rand() * 1000000) / 100; break;
        case 'ip': doc[field] = `10.0.${Math.floor(rand() * 255)}.${Math.floor(rand() * 255)}`; break;
        default: doc[field] = `${field}-${1 + Math.floor(rand() * 10)}`;
      }
    }
    return doc;
  }
  const props = normaliseMapping(mapping).properties;
  return Array.from({ length: count }, (_, i) => make(props, '', i));
}

function generate(cfg, index, { count = 200 } = {}) {
  const dir = path.join(cfg.abs('dataDir'), index);
  const mappingFile = path.join(dir, 'mapping.json');
  if (!fs.existsSync(mappingFile)) {
    throw new Error(`Put the index mapping in ${path.relative(cfg.dir, mappingFile)} first (in Dev Tools: GET ${index}/_mapping).`);
  }
  const valuesFile = path.join(dir, 'values.json');
  const values = fs.existsSync(valuesFile) ? JSON.parse(fs.readFileSync(valuesFile, 'utf8')) : {};
  const docs = generateDocs(JSON.parse(fs.readFileSync(mappingFile, 'utf8')), { count, values });
  fs.writeFileSync(path.join(dir, 'docs.ndjson'), docs.map((d) => JSON.stringify(d)).join('\n') + '\n');
  log.ok(`Wrote ${docs.length} synthetic documents to ${path.relative(cfg.dir, path.join(dir, 'docs.ndjson'))}`);
}

module.exports = { os, loadData, capture, generate, generateDocs, toSearchRequest, resolvePlaceholders, normaliseMapping };
