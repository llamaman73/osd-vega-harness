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

const INIT = 'state.f = new HashMap(); state.s = new HashMap(); state.n = 0;';

// Runs once per sampled document. Records, per field path: count, nulls, value types,
// min/max (numbers), first/last (short text, e.g. ISO dates), min/max length and up to
// maxValues distinct values. Also keeps up to samplesPerType example documents for each
// value of every field that looks like an object type (name ends in type/class/kind, or
// "category"; or the field given in typeField). These raw copies never leave the server:
// the reduce step anonymises them before the answer is sent.
const MAP = `
state.n = state.n + 1;
def src = params['_source'];
def queue = new ArrayList();
queue.add(['', src]);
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
}
if (params.samplesPerType > 0 && src instanceof Map) {
  List cands = new ArrayList();
  if (params.typeField != '') { cands.add(params.typeField); }
  else {
    for (def k : src.keySet()) {
      String lk = k.toString().toLowerCase();
      if (lk.endsWith('type') || lk.endsWith('class') || lk.endsWith('kind') || lk == 'category') { cands.add(k.toString()); }
    }
  }
  cands.add('(all)');
  for (def c : cands) {
    def tv = '(all)';
    if (c != '(all)') {
      tv = src;
      for (def part : c.splitOnToken('.')) { tv = tv instanceof Map ? tv.get(part) : null; }
    }
    if (tv == null || !(tv instanceof String) || tv.length() > 80) { continue; }
    def byField = state.s.get(c);
    if (byField == null) { byField = new HashMap(); state.s.put(c, byField); }
    def bucket = byField.get(tv);
    if (bucket == null) {
      if (byField.size() >= 60) { continue; }
      bucket = ['n': 0, 'docs': new ArrayList()];
      byField.put(tv, bucket);
    }
    bucket.n = bucket.n + 1;
    if (bucket.docs.size() < params.samplesPerType) { bucket.docs.add(src); }
  }
}`.trim();

const COMBINE = 'return state;';

// Runs once, on the server, after all shards answer. Merges the shards' results, picks the
// field that best identifies object types, and (unless anonymise is false) replaces real values:
//  - text becomes "<field name> <n>" - the same real value always gets the same stand-in,
//    so links between objects (ids, relatedTo lists) still line up;
//  - numbers are scaled by a fixed hidden factor per field (0.75 to 1.25); small whole
//    numbers (-10..10) such as levels and counts are kept;
//  - dates, true/false and empty text are kept;
//  - fields with only a few distinct values (keepEnumsUpTo, e.g. lifecycle status) and the
//    object type names themselves are kept, as they describe the structure, not the content.
const REDUCE = `
boolean isDateLike(String s) {
  if (s.length() < 10) { return false; }
  for (int i = 0; i < 10; i++) {
    char ch = s.charAt(i);
    if (i == 4 || i == 7) { if (ch != (char) '-') { return false; } }
    else if (ch < (char) '0' || ch > (char) '9') { return false; }
  }
  return true;
}

double factor(String p, int seed) {
  int h = (p.hashCode() * 31 + seed) % 501;
  if (h < 0) { h = h + 501; }
  return 0.75 + h / 1000.0;
}

def anon(def v, String p, Map ctx) {
  if (v == null || v instanceof Boolean) { return v; }
  if (v instanceof Map) {
    Map m = new TreeMap();
    for (def e : v.entrySet()) {
      String k = e.getKey().toString();
      m.put(k, anon(e.getValue(), p == '' ? k : p + '.' + k, ctx));
    }
    return m;
  }
  if (v instanceof List) {
    List l = new ArrayList();
    for (def x : v) { l.add(anon(x, p + '[]', ctx)); }
    return l;
  }
  Set enums = ctx.get('enums');
  if (enums.contains(p)) { return v; }
  if (v instanceof Number) {
    double f = factor(p, (int) ctx.get('seed'));
    if (v instanceof Integer || v instanceof Long || v instanceof Short || v instanceof Byte) {
      long x = ((Number) v).longValue();
      if (Math.abs(x) <= 10) { return x; }
      return Math.round(x * f);
    }
    return Math.round(((Number) v).doubleValue() * f * 100.0) / 100.0;
  }
  String s = v.toString();
  if (s.length() == 0 || isDateLike(s)) { return s; }
  Map dict = ctx.get('dict');
  if (dict.containsKey(s)) { return dict.get(s); }
  String label = p.replace('[]', '');
  int dot = label.lastIndexOf('.');
  if (dot >= 0) { label = label.substring(dot + 1); }
  Map counters = ctx.get('counters');
  int n = counters.containsKey(label) ? (int) counters.get(label) + 1 : 1;
  counters.put(label, n);
  String out = label + ' ' + n;
  if (s.length() > 60) { out = out + ' (' + s.length() + ' chars)'; }
  dict.put(s, out);
  return out;
}

Map f = new TreeMap();
Map sm = new HashMap();
long n = 0;
int K = params.samplesPerType;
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
  if (st.s != null) {
    for (def ce : st.s.entrySet()) {
      def byField = sm.get(ce.getKey());
      if (byField == null) { byField = new TreeMap(); sm.put(ce.getKey(), byField); }
      for (def te : ce.getValue().entrySet()) {
        def b = byField.get(te.getKey());
        if (b == null) {
          if (byField.size() >= 60) { continue; }
          b = ['n': 0, 'docs': new ArrayList()];
          byField.put(te.getKey(), b);
        }
        b.n = b.n + te.getValue().n;
        for (def d : te.getValue().docs) { if (b.docs.size() < K) { b.docs.add(d); } }
      }
    }
  }
}

String chosen = params.typeField;
if (chosen == '') {
  chosen = '(all)';
  long best = -1;
  for (def ce : sm.entrySet()) {
    if (ce.getKey() == '(all)') { continue; }
    int distinct = ce.getValue().size();
    long cover = 0;
    for (def b : ce.getValue().values()) { cover = cover + b.n; }
    if (distinct >= 2 && distinct < 60 && cover > best) { best = cover; chosen = ce.getKey(); }
  }
}
def groups = sm.containsKey(chosen) ? sm.get(chosen) : new TreeMap();

Set enums = new HashSet();
for (def e : f.entrySet()) {
  def s = e.getValue();
  if (s.values != null && !s.more && s.values.size() > 0 && s.values.size() <= params.keepEnumsUpTo) { enums.add(e.getKey()); }
}
if (chosen != '(all)') { enums.add(chosen); }
Map ctx = ['enums': enums, 'dict': new HashMap(), 'counters': new HashMap(), 'seed': params.seed];

Map samples = new TreeMap();
Map typeCounts = new TreeMap();
for (def ge : groups.entrySet()) {
  typeCounts.put(ge.getKey(), ge.getValue().n);
  List docs = new ArrayList();
  for (def d : ge.getValue().docs) { docs.add(params.anonymise ? anon(d, '', ctx) : d); }
  samples.put(ge.getKey(), docs);
}

if (params.anonymise) {
  for (def e : f.entrySet()) {
    String p = e.getKey();
    def s = e.getValue();
    if (enums.contains(p)) { s.anonymised = false; continue; }
    s.anonymised = true;
    if (s.types.containsKey('number')) {
      boolean small = s.min != null && s.max != null && Math.abs(s.min) <= 10 && Math.abs(s.max) <= 10;
      if (!small) {
        double fct = factor(p, (int) params.seed);
        if (s.min != null) { s.min = Math.round(s.min * fct * 100.0) / 100.0; }
        if (s.max != null) { s.max = Math.round(s.max * fct * 100.0) / 100.0; }
      }
      s.values = new HashMap();
      s.more = true;
    } else {
      Map nv = new TreeMap();
      for (def ve : s.values.entrySet()) { nv.put(anon(ve.getKey(), p, ctx), ve.getValue()); }
      s.values = nv;
      if (s.first != null) { s.first = anon(s.first, p, ctx); }
      if (s.last != null) { s.last = anon(s.last, p, ctx); }
    }
  }
}
return ['docsProfiled': n, 'anonymised': params.anonymise, 'typeField': chosen, 'typeCounts': typeCounts, 'samples': samples, 'fields': f];`.trim();

const PROFILE_DEFAULTS = { maxValues: 25, sampleSize: 2000, samplesPerType: 3, typeField: '', anonymise: true, keepEnumsUpTo: 6, seed: 1 };

function profileParams(opts = {}) {
  const o = { ...PROFILE_DEFAULTS, ...opts };
  return { maxValues: o.maxValues, samplesPerType: o.samplesPerType, typeField: o.typeField, anonymise: o.anonymise, keepEnumsUpTo: o.keepEnumsUpTo, seed: o.seed };
}

function profileBody(opts = {}) {
  const o = { ...PROFILE_DEFAULTS, ...opts };
  return {
    size: 0,
    track_total_hits: true,
    query: { function_score: { query: { match_all: {} }, random_score: { seed: 42, field: '_seq_no' } } },
    aggs: {
      sample: {
        sampler: { shard_size: o.sampleSize },
        aggs: {
          profile: {
            scripted_metric: {
              params: opts.paramsPlaceholder || profileParams(o),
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

function devtoolsProfile(index, opts = {}) {
  const o = { ...PROFILE_DEFAULTS, ...opts };
  const lines = [
    `# ---- OSD Vega harness: profile of ${index} ----`,
    '# Select everything below (Ctrl+A), press the green play button, then copy the whole',
    '# response panel (click in it, Ctrl+A, Ctrl+C). Paste it into a file or into the chat.',
    '#',
    '# The answer describes the structure of the index and gives a few example objects of',
    '# each type. Real values are replaced on the server before the answer is sent:',
    '#   text      -> "<field> <n>" (the same value always gets the same stand-in, so links still match)',
    '#   numbers   -> scaled by a hidden factor per field; small whole numbers (-10..10) kept',
    '#   dates, true/false, field names, object type names and fields with few distinct',
    '#   values (status, lifecycle...) are kept.',
    '#',
    '# Settings (in "params" below):',
    `#   maxValues ${o.maxValues}       common values listed per field (0 = none)`,
    `#   samplesPerType ${o.samplesPerType}   example objects per type (0 = none)`,
    `#   typeField "${o.typeField}"     field holding the object type ("" = find it automatically)`,
    `#   keepEnumsUpTo ${o.keepEnumsUpTo}   fields with this many distinct values or fewer are kept as they are (0 = none)`,
    `#   anonymise ${o.anonymise}     set to false ONLY if the real values may be shared`,
    '',
    '# 1. Which indices match, and how big they are',
    `GET _cat/indices/${index}?v&s=index&h=index,health,docs.count,store.size`,
    '',
    '# 2. Field definitions (structure only, no data)',
    `GET ${index}/_mapping`,
    '',
    `# 3. Field-by-field profile and example objects, from up to ${o.sampleSize} random documents per shard`,
    `GET ${index}/_search`,
    devtoolsJson(profileBody(o))
  ];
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
async function runProfile(cfg, index, { save = true, ...opts } = {}) {
  const { os } = require('./opensearch');
  const res = await os('POST', `/${encodeURIComponent(index)}/_search`, profileBody(opts));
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
  if (profile.samples && Object.keys(profile.samples).length) {
    fs.writeFileSync(path.join(dir, 'samples.json'), JSON.stringify({ typeField: profile.typeField, anonymised: profile.anonymised, typeCounts: profile.typeCounts, samples: profile.samples }, null, 2) + '\n');
  }
  if (profile.anonymised === false) log.warn('This profile contains REAL values (it was taken with anonymise switched off). Keep it out of public repositories.');
  log.ok(`Imported ${Object.keys(profile.fields).length} fields for ${index}${mapping ? ' (with mapping)' : ' (no mapping found - add mapping.json)'} into ${path.relative(cfg.dir, dir)}/`);
  log.info(`Next: check values.json (remove anything confidential), then "harness generate ${index}".`);
}

module.exports = { PROFILE_DEFAULTS, profileParams, mappingFromFieldList, profileBody, devtoolsProfile, devtoolsSpecQueries, runProfile, extractProfile, valuesFromProfile, importProfile, MAP, REDUCE };
