'use strict';
// Reading Vega specs the way OpenSearch Dashboards does, finding their OpenSearch queries,
// and checking them for common OSD-specific mistakes ("lint" checks).
const fs = require('fs');
const path = require('path');

const SPEC_EXTENSIONS = ['.hjson', '.json', '.vega', '.vl'];

// OSD accepts HJSON (comments, unquoted keys, optional commas). Plain JSON is tried first.
function parseSpecText(text, file = 'spec') {
  try {
    return JSON.parse(text);
  } catch (jsonErr) {
    let Hjson;
    try { Hjson = require('hjson'); } catch (e) {
      throw new Error(`${file}: not valid JSON, and the hjson library is not installed (${jsonErr.message})`);
    }
    try {
      return Hjson.parse(text);
    } catch (e) {
      throw new Error(`${file}: the spec could not be read as JSON or HJSON - ${e.message}`);
    }
  }
}

function listSpecs(specsDir) {
  if (!fs.existsSync(specsDir)) return [];
  return fs.readdirSync(specsDir)
    .filter((f) => SPEC_EXTENSIONS.includes(path.extname(f).toLowerCase()))
    .sort()
    .map((f) => ({
      name: path.basename(f, path.extname(f)),
      file: path.join(specsDir, f),
      text: fs.readFileSync(path.join(specsDir, f), 'utf8')
    }));
}

// { library: 'vega' | 'vega-lite', major: 5, raw } — OSD defaults to Vega 5 when $schema is missing.
function schemaInfo(spec) {
  const raw = spec && spec.$schema;
  if (!raw) return { library: 'vega', major: 5, raw: null, defaulted: true };
  const m = String(raw).match(/schema\/(vega-lite|vega)\/v(\d+)/);
  if (!m) return { library: String(raw).includes('vega-lite') ? 'vega-lite' : 'vega', major: null, raw };
  return { library: m[1], major: Number(m[2]), raw };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isOsdQuery(url) {
  if (!isPlainObject(url)) return false;
  const t = url['%type%'];
  if (t && !['opensearch', 'elasticsearch'].includes(t)) return false;
  return 'index' in url || 'body' in url || '%context%' in url || '%timefield%' in url || t === 'opensearch' || t === 'elasticsearch';
}

// Unnamed Vega-Lite data: top level -> "data", inside layer 0 -> "layer-0".
function pathToName(p) {
  const parts = p.map(String);
  if (parts[parts.length - 1] === 'data') parts.pop();
  return parts.join('-').replace(/[^A-Za-z0-9_-]/g, '_') || 'data';
}

// Finds every data block whose url is an OpenSearch query, in Vega or Vega-Lite (including layers).
function findDataSources(spec) {
  const found = [];
  const seen = new Set();
  (function walk(node, p) {
    if (Array.isArray(node)) { node.forEach((v, i) => walk(v, p.concat(i))); return; }
    if (!isPlainObject(node)) return;
    if (isOsdQuery(node.url)) {
      const name = node.name || pathToName(p);
      let unique = name; let n = 2;
      while (seen.has(unique)) unique = `${name}-${n++}`;
      seen.add(unique);
      found.push({ name: unique, path: p, node, url: node.url, format: node.format || null });
    } else if (isPlainObject(node.url) && node.url['%type%'] === 'emsfile') {
      found.push({ name: node.name || pathToName(p), path: p, node, url: node.url, format: node.format || null, emsfile: true });
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'url') continue;
      walk(v, p.concat(k));
    }
  })(spec, []);
  return found;
}

function getPath(obj, dotted) {
  if (!dotted) return obj;
  return String(dotted).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, dotted, value) {
  const keys = String(dotted).split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (o[keys[i]] == null || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
}

// Checks that run without OpenSearch. Each finding: { level: error|warn|info, rule, message, where }.
function lint(spec, { vegaLiteFamily = 'v5', osdVersion = null, missingFunctions = [] } = {}) {
  const out = [];
  const add = (level, rule, message, where = '') => out.push({ level, rule, message, where });
  const schema = schemaInfo(spec);

  if (schema.defaulted) {
    add('warn', 'schema-missing', 'No $schema given, so OSD will assume Vega v5. Add "$schema" so the intent is clear.');
  } else if (schema.library === 'vega-lite' && schema.major != null) {
    const bundled = Number(vegaLiteFamily.replace('v', ''));
    if (schema.major > bundled) {
      add('error', 'schema-too-new', `Spec declares Vega-Lite v${schema.major}, but OSD ${osdVersion || ''} bundles Vega-Lite v${bundled}. Newer features may not exist there.`.replace('  ', ' '));
    } else if (schema.major < bundled) {
      add('info', 'schema-older', `Spec declares Vega-Lite v${schema.major}; OSD ${osdVersion || ''} runs v${bundled}. Usually fine, and OSD may show a version notice.`.replace('  ', ' '));
    }
  } else if (schema.library === 'vega' && schema.major != null && schema.major !== 5) {
    add('error', 'schema-vega-version', `Spec declares Vega v${schema.major}; OSD bundles Vega v5.`);
  }

  const isLite = schema.library === 'vega-lite';
  const composite = ['concat', 'hconcat', 'vconcat', 'facet', 'repeat'].some((k) => k in spec);
  if (!composite && (typeof spec.width === 'number' || typeof spec.height === 'number')) {
    add('info', 'fixed-size', 'width/height are fixed numbers. OSD resizes Vega panels to fit, so layouts should react to the width/height signals rather than rely on these numbers.');
  }

  const sources = findDataSources(spec);
  if (sources.length === 0) {
    add('info', 'no-query', 'No OpenSearch query found - this spec only uses inline or external data.');
  }

  for (const src of sources) {
    const where = `data "${src.name}"`;
    if (src.emsfile) { add('info', 'emsfile', 'Uses an EMS map file; offline renders skip this data source.', where); continue; }
    const url = src.url;
    const body = isPlainObject(url.body) ? url.body : {};
    const aggs = body.aggs || body.aggregations;

    if (!url.index) add('error', 'no-index', 'The query has no "index", so OSD does not know what to search.', where);
    if (url['%context%'] && body.query) {
      add('error', 'context-and-query', '"%context%: true" and "body.query" cannot be used together - OSD replaces the query with the dashboard context. Remove one of them.', where);
    }
    if (url['%timefield%'] && !url['%context%'] && !url['%context_query%']) {
      add('error', 'timefield-needs-context', '"%timefield%" only works together with "%context%: true".', where);
    }
    if (typeof body.size === 'number' && body.size > 10000) {
      add('error', 'size-too-big', `body.size is ${body.size}; OpenSearch returns at most 10,000 hits by default.`, where);
    }

    const prop = src.format && src.format.property;
    if (aggs) {
      if (body.size === undefined || body.size > 0) {
        add('warn', 'aggs-without-size-0', 'This is an aggregation query but body.size is not 0, so raw documents are returned as well. Add "size: 0".', where);
      }
      if (!prop) {
        add('warn', 'no-format-property', 'Aggregation results need format: { property: "aggregations.<name>.buckets" }, otherwise Vega gets the whole response object.', where);
      } else {
        const parts = String(prop).split('.');
        if (parts[0] === 'aggregations' && parts[1] && isPlainObject(aggs) && !(parts[1] in aggs)) {
          add('error', 'property-unknown-agg', `format.property "${prop}" refers to aggregation "${parts[1]}", but the query only defines: ${Object.keys(aggs).join(', ') || '(none)'}.`, where);
        }
        if (parts[0] === 'hits') {
          add('warn', 'property-hits-on-aggs', `format.property "${prop}" reads hits, but this query is an aggregation.`, where);
        }
      }
    } else if (!prop) {
      add('warn', 'no-format-property', 'Document (hits) queries usually need format: { property: "hits.hits" }.', where);
    } else if (String(prop).startsWith('aggregations')) {
      add('error', 'property-aggs-without-aggs', `format.property "${prop}" reads aggregations, but the query has none.`, where);
    }
  }

  if (missingFunctions.length) {
    const text = JSON.stringify(spec);
    for (const fn of missingFunctions) {
      if (new RegExp(`\\b${fn}\\s*\\(`).test(text)) {
        add('error', 'function-not-in-osd', `Uses the Vega function ${fn}(), which OSD ${osdVersion || ''} does not have. The chart will fail there.`.replace('  ', ' '));
      }
    }
  }

  if (isLite && Array.isArray(spec.data)) {
    add('error', 'vl-data-array', 'In Vega-Lite, "data" must be a single object. A list of data sets is Vega syntax.');
  }
  if (!isLite && isPlainObject(spec.data)) {
    add('error', 'vega-data-object', 'In Vega, "data" must be a list [ ... ]. A single object is Vega-Lite syntax - check the $schema.');
  }
  return out;
}

module.exports = {
  parseSpecText, listSpecs, schemaInfo, findDataSources, lint, getPath, setPath, isPlainObject
};
