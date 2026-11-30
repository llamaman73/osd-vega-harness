'use strict';
// Index profiling: one OpenSearch request that describes every field in an index
// (types seen, how often filled, number/date ranges, text lengths, common values)
// without needing to know the field names in advance. The same request is
//  - printed for pasting into OSD Dev Tools (`harness devtools <index>`), and
//  - run against the local test OpenSearch (`harness profile <index>`).
const fs = require('fs');
const path = require('path');
const { listSpecs, parseSpecText, findDataSources } = require('./spec');
const log = require('./log');

const INIT = 'state.f = new HashMap(); state.n = 0;';

// Walks each sampled document's _source (objects and arrays included) and records, per field path:
// count, nulls, value types, min/max (numbers), first/last (short text, e.g. ISO dates),
// min/max length, and up to maxValues distinct values with counts.
const MAP = `
state.n = state.n + 1;
def queue = new ArrayList();
queue.add(['', params['_source']]);
int i = 0;
while (i < queue.size()) {
  def item = queue.get(i);
  i = i + 1;
  String p = item[0];
  def v = item[1];
  if (v instanceof Map) {
    for (def e : v.entrySet()) {
      queue.add([p == '' ? e.getKey() : p + '.' + e.getKey(), e.getValue()]);
    }
    continue;
  }
  if (v instanceof List) {
    for (def x : v) { queue.add([p + '[]', x]); }
    continue;
  }
  def s = state.f.get(p);
  if (s == null) {
    s = new HashMap();
    s.put('count', 0); s.put('nulls', 0); s.put('types', new HashMap()); s.put('values', new HashMap()); s.put('more', false);
    state.f.put(p, s);
  }
  s.count = s.count + 1;
  if (v == null) { s.nulls = s.nulls + 1; continue; }
  String t = v instanceof String ? 'string' : (v instanceof Boolean ? 'boolean' : (v instanceof Number ? 'number' : 'other'));
  s.types[t] = (s.types.containsKey(t) ? s.types[t] : 0) + 1;
  if (v instanceof Number) {
    double d = ((Number) v).doubleValue();
    if (s.min == null || d < s.min) { s.min = d; }
    if (s.max == null || d > s.max) { s.max = d; }
  }
  String str = v.toString();
  int len = str.length();
  if (s.minLen == null || len < s.minLen) { s.minLen = len; }
  if (s.maxLen == null || len > s.maxLen) { s.maxLen = len; }
  if (v instanceof String && len <= 40) {
    if (s.first == null || str.compareTo(s.first) < 0) { s.first = str; }
    if (s.last == null || str.compareTo(s.last) > 0) { s.last = str; }
  }
  if (params.maxValues > 0) {
    if (len > 80) { str = str.substring(0, 80) + '...'; }
    if (s.values.containsKey(str)) { s.values[str] = s.values[str] + 1; }
    else if (s.values.size() < params.maxValues) { s.values[str] = 1; }
    else { s.more = true; }
  }
}`.trim();

const COMBINE = 'return state;';

const REDUCE = `
Map f = new TreeMap();
long n = 0;
for (def st : states) {
  if (st == null) { continue; }
  n = n + st.n;
  for (def e : st.f.entrySet()) {
    def k = e.getKey();
    def s = e.getValue();
    def t = f.get(k);
    if (t == null) { f.put(k, s); continue; }
    t.count = t.count + s.count;
    t.nulls = t.nulls + s.nulls;
    for (def te : s.types.entrySet()) {
      t.types[te.getKey()] = (t.types.containsKey(te.getKey()) ? t.types[te.getKey()] : 0) + te.getValue();
    }
    if (s.min != null && (t.min == null || s.min < t.min)) { t.min = s.min; }
    if (s.max != null && (t.max == null || s.max > t.max)) { t.max = s.max; }
    if (s.minLen != null && (t.minLen == null || s.minLen < t.minLen)) { t.minLen = s.minLen; }
    if (s.maxLen != null && (t.maxLen == null || s.maxLen > t.maxLen)) { t.maxLen = s.maxLen; }
    if (s.first != null && (t.first == null || s.first.compareTo(t.first) < 0)) { t.first = s.first; }
    if (s.last != null && (t.last == null || s.last.compareTo(t.last) > 0)) { t.last = s.last; }
    for (def ve : s.values.entrySet()) {
      if (t.values.containsKey(ve.getKey())) { t.values[ve.getKey()] = t.values[ve.getKey()] + ve.getValue(); }
      else if (t.values.size() < params.maxValues) { t.values[ve.getKey()] = ve.getValue(); }
      else { t.more = true; }
    }
    if (s.more) { t.more = true; }
  }
}
return ['docsProfiled': n, 'fields': f];`.trim();

function profileBody({ maxValues = 25, sampleSize = 2000 } = {}) {
  return {
    size: 0,
    track_total_hits: true,
    query: { function_score: { query: { match_all: {} }, random_score: { seed: 42, field: '_seq_no' } } },
    aggs: {
      sample: {
        sampler: { shard_size: sampleSize },
        aggs: {
          profile: {
            scripted_metric: {
              params: { maxValues },
              init_script: INIT,
              map_script: MAP,
              combine_script: COMBINE,
              reduce_script: REDUCE
            }
          }
        }
      }
    }
  };
}

// Dev Tools accepts """triple-quoted""" strings, which keeps the scripts readable when pasted.
function devtoolsJson(body) {
  const scripts = {};
  const text = JSON.stringify(body, (k, v) => {
    if (typeof v === 'string' && /_script$/.test(k)) { const id = `@@${Object.keys(scripts).length}@@`; scripts[id] = v; return id; }
    return v;
  }, 2);
  return text.replace(/"(@@\d+@@)"/g, (m, id) => `"""\n${scripts[id]}\n"""`);
}

function devtoolsProfile(index, { maxValues = 25, sampleSize = 2000, samples = 3 } = {}) {
  const lines = [
    `# ---- OSD Vega harness: profile of ${index} ----`,
    '# Select everything below (Ctrl+A), press the green play button, then copy the whole',
    '# response panel (click in it, Ctrl+A, Ctrl+C). Paste it into a file or into the chat.',
    `# Common values are listed (up to ${maxValues} per field). For structure only, change`,
    '# "maxValues" to 0 and delete the last request (sample documents).',
    '',
    '# 1. Which indices match, and how big they are',
    `GET _cat/indices/${index}?v&s=index&h=index,health,docs.count,store.size`,
    '',
    '# 2. Field definitions',
    `GET ${index}/_mapping`,
    '',
    `# 3. Field-by-field profile of up to ${sampleSize} randomly sampled documents per shard`,
    `GET ${index}/_search`,
    devtoolsJson(profileBody({ maxValues, sampleSize }))
  ];
  if (samples > 0) {
    lines.push('', `# 4. ${samples} example documents`, `GET ${index}/_search`, JSON.stringify({
      size: samples,
      query: { function_score: { query: { match_all: {} }, random_score: { seed: 7, field: '_seq_no' } } }
    }, null, 2));
  }
  return lines.join('\n') + '\n';
}

// Prints Dev Tools requests that run a spec's own queries, so the answers can be saved as fixtures.
function devtoolsSpecQueries(cfg, specName) {
  const { toSearchRequest } = require('./opensearch');
  const spec = listSpecs(cfg.abs('specsDir')).find((s) => s.name === specName);
  if (!spec) throw new Error(`No spec called "${specName}" in ${cfg.specsDir}/`);
  const sources = findDataSources(parseSpecText(spec.text, spec.file)).filter((s) => !s.emsfile);
  const out = [`# ---- OSD Vega harness: queries used by ${specName} ----`,
    '# Run each request; save each answer as the file named above it, in this project.',
    '# %context% / %timefield% are replaced with "everything" (all time, no filters).', ''];
  for (const src of sources) {
    const { index, body } = toSearchRequest(src.url);
    out.push(`# save as: ${cfg.fixturesDir}/${specName}/${src.name}.json`, `GET ${index}/_search`, JSON.stringify(body, null, 2), '');
  }
  return out.join('\n');
}

// Runs the profile against the local test OpenSearch.
async function runProfile(cfg, index, { maxValues = 25, save = true } = {}) {
  const { os } = require('./opensearch');
  const res = await os('POST', `/${encodeURIComponent(index)}/_search`, profileBody({ maxValues }));
  const profile = res.aggregations.sample.profile.value;
  const total = res.hits.total && (res.hits.total.value ?? res.hits.total);
  const out = { index, totalDocs: total, ...profile };
  if (save && cfg) {
    const dir = path.join(cfg.abs('dataDir'), index);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(out, null, 2) + '\n');
    log.ok(`Profile of ${index}: ${Object.keys(profile.fields).length} fields from ${profile.docsProfiled} documents -> ${path.relative(cfg.dir, path.join(dir, 'profile.json'))}`);
  }
  return out;
}

// Pulls the profile out of whatever was pasted: a bare profile, a search response,
// or the whole Dev Tools response panel (several JSON answers one after another).
function extractProfile(text) {
  const found = [];
  let depth = 0; let start = -1; let inStr = false; let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}') { depth--; if (depth === 0 && start >= 0) { try { found.push(JSON.parse(text.slice(start, i + 1))); } catch (e) { /* skip */ } start = -1; } }
  }
  let profile = null; let mapping = null; let total = null; let fieldList = null;
  for (let obj of found) {
    if (obj.rawResponse) obj = obj.rawResponse;            // OSD dashboard search service wraps answers
    if (Array.isArray(obj.fields) && obj.fields.length && obj.fields[0].name && !obj.docsProfiled) {
      fieldList = obj.fields;                               // OSD index pattern service field list
      continue;
    }
    const p = (obj.aggregations && obj.aggregations.sample && obj.aggregations.sample.profile && obj.aggregations.sample.profile.value) || (obj.fields && obj.docsProfiled != null ? obj : null);
    if (p) { profile = p; total = obj.hits && obj.hits.total ? (obj.hits.total.value ?? obj.hits.total) : obj.totalDocs; continue; }
    const first = Object.values(obj)[0];
    if (!mapping && first && first.mappings) mapping = obj;
  }
  if (!mapping && fieldList) mapping = mappingFromFieldList(fieldList);
  return { profile, mapping, total };
}

// Rebuilds a mapping from OSD's index pattern field list (used when the raw mapping is not reachable).
function mappingFromFieldList(fields) {
  const properties = {};
  for (const f of fields) {
    if (!f.name || f.name.startsWith('_')) continue;
    const type = (f.esTypes && f.esTypes[0]) || ({ string: 'keyword', number: 'double', date: 'date', boolean: 'boolean', ip: 'ip' }[f.type]) || 'keyword';
    if (f.subType && f.subType.multi) continue;            // e.g. name.keyword under a text field
    const parts = f.name.split('.');
    let node = properties;
    for (let i = 0; i < parts.length - 1; i++) {
      node[parts[i]] = node[parts[i]] || { properties: {} };
      node[parts[i]].properties = node[parts[i]].properties || {};
      node = node[parts[i]].properties;
    }
    const leaf = parts[parts.length - 1];
    if (!node[leaf]) node[leaf] = { type };
  }
  return { 'from-index-pattern': { mappings: { properties } } };
}

// Turns a profile into values.json hints for `harness generate`.
function valuesFromProfile(profile) {
  const values = {};
  for (const [field, s] of Object.entries(profile.fields || {})) {
    const key = field.replace(/\[\]/g, '');
    const filled = s.count ? (s.count - s.nulls) / s.count : 1;
    if (s.types && s.types.number && s.min != null) {
      values[key] = { min: s.min, max: s.max, integer: Number.isInteger(s.min) && Number.isInteger(s.max), nullRate: round(1 - filled) };
    } else if (s.first && /^\d{4}-\d\d-\d\d/.test(s.first)) {
      values[key] = { from: s.first, to: s.last, nullRate: round(1 - filled) };
    } else if (s.values && Object.keys(s.values).length) {
      const list = Object.keys(s.values);
      values[key] = s.more || list.length > 20 ? { examples: list, nullRate: round(1 - filled) } : list;
    }
  }
  return values;
}
const round = (x) => Math.round(x * 100) / 100;

function importProfile(cfg, index, file) {
  const text = fs.readFileSync(file, 'utf8');
  const { profile, mapping, total } = extractProfile(text);
  if (!profile) throw new Error(`No profile found in ${file}. Paste the whole Dev Tools response panel into it.`);
  const dir = path.join(cfg.abs('dataDir'), index);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ index, totalDocs: total, ...profile }, null, 2) + '\n');
  if (mapping) fs.writeFileSync(path.join(dir, 'mapping.json'), JSON.stringify(mapping, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'values.json'), JSON.stringify(valuesFromProfile(profile), null, 2) + '\n');
  log.ok(`Imported ${Object.keys(profile.fields).length} fields for ${index}${mapping ? ' (with mapping)' : ' (no mapping found - add mapping.json)'} into ${path.relative(cfg.dir, dir)}/`);
  log.info(`Next: check values.json (remove anything confidential), then "harness generate ${index}".`);
}

module.exports = { mappingFromFieldList, profileBody, devtoolsProfile, devtoolsSpecQueries, runProfile, extractProfile, valuesFromProfile, importProfile, MAP, REDUCE };
