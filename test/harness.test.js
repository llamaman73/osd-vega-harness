'use strict';
// Unit tests for the parts of the harness that need neither Vega nor OpenSearch.
// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { findDataSources, lint, schemaInfo, getPath } = require('../src/spec');
const { prepareOffline, EDGE_CASES } = require('../src/offline');
const { toSearchRequest } = require('../src/opensearch');
const { pickTracked } = require('../src/versions-update');
const { expandVersions, familyFor, panelPixels, DEFAULTS } = require('../src/config');
const { generateDocs } = require('../src/opensearch');

const versions = {
  pinned: ['1.3.15', '3.6.0'], tracked: ['3.9.1', '3.8.0'], trackFrom: '3.8.0', keepMinors: 3,
  families: [{ prefix: '1.', vegaLite: 'v4' }, { prefix: '3.', vegaLite: 'v5' }]
};

const vlSpec = () => ({
  $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
  data: {
    url: { index: 'idx', '%context%': true, body: { size: 0, aggs: { sw: { terms: { field: 'software' }, aggs: { apps: { cardinality: { field: 'app' } } } } } } },
    format: { property: 'aggregations.sw.buckets' }
  },
  mark: 'bar',
  width: 400
});

const vegaSpec = () => ({
  $schema: 'https://vega.github.io/schema/vega/v5.json',
  data: [
    { name: 'docs', url: { index: 'idx', '%context%': true, '%timefield%': 'when', body: { size: 50 } }, format: { property: 'hits.hits' } },
    { name: 'derived', source: 'docs' },
    { name: 'inline', values: [{ a: 1 }] }
  ]
});

const aggResponse = { aggregations: { sw: { buckets: [{ key: 'A', doc_count: 3, apps: { value: 2 } }, { key: 'B', doc_count: 1, apps: { value: 1 } }, { key: 'C', doc_count: 1, apps: { value: 1 } }] } } };

test('finds OpenSearch queries in Vega and Vega-Lite specs', () => {
  assert.deepEqual(findDataSources(vlSpec()).map((s) => s.name), ['data']);
  assert.deepEqual(findDataSources(vegaSpec()).map((s) => s.name), ['docs']);
  const layered = { $schema: 'https://vega.github.io/schema/vega-lite/v5.json', layer: [{ data: { url: { index: 'a' } } }, { data: { url: { index: 'b' } } }] };
  assert.deepEqual(findDataSources(layered).map((s) => s.name), ['layer-0', 'layer-1']);
});

test('schema detection, defaulting to Vega 5 like OSD', () => {
  assert.equal(schemaInfo(vlSpec()).library, 'vega-lite');
  assert.equal(schemaInfo(vlSpec()).major, 5);
  assert.equal(schemaInfo({}).defaulted, true);
});

test('lint: Vega-Lite v5 spec is flagged on OSD 1.x', () => {
  const rules = lint(vlSpec(), { vegaLiteFamily: 'v4', osdVersion: '1.3.15' }).map((f) => f.rule);
  assert.ok(rules.includes('schema-too-new'));
  assert.ok(!lint(vlSpec(), { vegaLiteFamily: 'v5' }).some((f) => f.rule === 'schema-too-new'));
});

test('lint: catches common OSD query mistakes', () => {
  const s = vlSpec();
  s.data.url.body.query = { match_all: {} };
  s.data.url.body.size = 20000;
  s.data.format.property = 'aggregations.software.buckets';
  const rules = lint(s).map((f) => f.rule);
  for (const r of ['context-and-query', 'size-too-big', 'property-unknown-agg', 'aggs-without-size-0', 'fixed-size']) {
    assert.ok(rules.includes(r), `expected ${r} in ${rules}`);
  }
  const t = vegaSpec();
  delete t.data[0].url['%context%'];
  delete t.data[0].url.index;
  const r2 = lint(t).map((f) => f.rule);
  assert.ok(r2.includes('timefield-needs-context'));
  assert.ok(r2.includes('no-index'));
});

test('lint: a well-formed spec has no errors', () => {
  const errors = lint(vegaSpec()).filter((f) => f.level === 'error');
  assert.deepEqual(errors, []);
});

test('prepareOffline swaps the query for sample values and applies panel size', () => {
  const out = prepareOffline(vlSpec(), { data: aggResponse }, { size: { width: 900, height: 300 } });
  assert.equal(out.data.url, undefined);
  assert.equal(out.data.values.length, 3);
  assert.equal(out.data.format, undefined);
  assert.equal(out.width, 900);
  assert.equal(out.height, 300);
});

test('prepareOffline reports a wrong format.property clearly', () => {
  const s = vlSpec();
  s.data.format.property = 'aggregations.nope.buckets';
  assert.throws(() => prepareOffline(s, { data: aggResponse }), /format.property "aggregations.nope.buckets" was not found/);
});

test('edge cases: empty, single, sparse and many', () => {
  const rows = aggResponse.aggregations.sw.buckets;
  assert.equal(EDGE_CASES.empty(rows).length, 0);
  assert.equal(EDGE_CASES.single(rows).length, 1);
  const sparse = EDGE_CASES.sparse(rows);
  assert.equal(sparse[0].apps.value, null);
  assert.equal(sparse[1].apps.value, 1);
  assert.equal(rows[0].apps.value, 2, 'original data must not be changed');
  const many = EDGE_CASES.many(rows);
  assert.equal(many.length, 60);
  assert.equal(new Set(many.map((r) => r.key)).size, 60, 'many-case categories should all be distinct');
  const hits = [{ _id: '1', _source: { a: 'x', b: 'y', when: '2026-01-01T00:00:00Z' } }];
  const sh = EDGE_CASES.sparse(hits);
  assert.deepEqual(Object.keys(sh[0]._source), ['a', 'when']);
  const dates = [{ key: 1700000000000 }, { key: 1700086400000 }];
  const md = EDGE_CASES.many(dates, 6);
  assert.equal(new Set(md.map((r) => r.key)).size, 6);
});

test('Vega spec offline prep keeps non-query data untouched', () => {
  const resp = { hits: { hits: [{ _source: { when: '2026-01-01' } }] } };
  const out = prepareOffline(vegaSpec(), { docs: resp });
  assert.equal(out.data[0].values.length, 1);
  assert.equal(out.data[1].source, 'docs');
  assert.deepEqual(out.data[2].values, [{ a: 1 }]);
});

test('capture turns OSD placeholders into a plain OpenSearch query', () => {
  const r = toSearchRequest(vegaSpec().data[0].url);
  assert.equal(r.index, 'idx');
  assert.deepEqual(r.body.query, { bool: { must: [{ range: { when: { gte: 'now-30y', lte: 'now+30y' } } }] } });
  const r2 = toSearchRequest({ index: 'x', body: { query: { bool: { must: '%dashboard_context-must_clause%', filter: [{ range: { t: { '%timefilter%': true } } }] } } } });
  assert.deepEqual(r2.body.query.bool.must, { match_all: {} });
  assert.deepEqual(r2.body.query.bool.filter[0].range.t, { gte: 'now-30y', lte: 'now+30y' });
});

test('version tracking keeps the latest patch of the newest minors', () => {
  const avail = new Set(['3.7.0', '3.8.0', '3.8.1', '3.9.0', '3.10.0', '3.10.2', '3.11.0', '1.3.15']);
  assert.deepEqual(pickTracked(avail, '3.8.0', 3), ['3.9.0', '3.10.2', '3.11.0']);
  assert.deepEqual(pickTracked(avail, '3.8.0', 10), ['3.8.1', '3.9.0', '3.10.2', '3.11.0']);
});

test('version words expand and map to the right Vega-Lite family', () => {
  assert.deepEqual(expandVersions(['pinned', 'tracked'], versions), ['1.3.15', '3.6.0', '3.8.0', '3.9.1']);
  assert.deepEqual(expandVersions(['latest'], versions), ['3.9.1']);
  assert.equal(familyFor('1.3.15', versions).vegaLite, 'v4');
  assert.equal(familyFor('3.8.0', versions).vegaLite, 'v5');
  assert.throws(() => expandVersions(['newest'], versions));
});

test('panel size in pixels for a 1920x1200 screen at 125%', () => {
  const px = panelPixels(DEFAULTS, { w: 48, h: 18 });
  assert.ok(px.width > 1400 && px.width < 1536, `width ${px.width}`);
  assert.equal(px.height, 18 * 20 - 44);
  assert.ok(panelPixels(DEFAULTS, { w: 24, h: 18 }).width < px.width / 2 + 20);
});

test('synthetic documents follow the mapping and supplied values', () => {
  const docs = generateDocs({ mappings: { properties: { app: { type: 'keyword' }, when: { type: 'date' }, cost: { type: 'double' }, owner: { properties: { team: { type: 'keyword' } } } } } }, { count: 20, values: { app: ['Payroll', 'Portal'] } });
  assert.equal(docs.length, 20);
  assert.ok(docs.every((d) => ['Payroll', 'Portal'].includes(d.app)));
  assert.ok(docs.every((d) => !Number.isNaN(Date.parse(d.when))));
  assert.ok(docs.every((d) => typeof d.cost === 'number' && typeof d.owner.team === 'string'));
  assert.deepEqual(generateDocs({ properties: { a: { type: 'keyword' } } }, { count: 3 }), generateDocs({ properties: { a: { type: 'keyword' } } }, { count: 3 }), 'same seed gives the same data');
});

test('getPath reads dotted paths', () => {
  assert.equal(getPath(aggResponse, 'aggregations.sw.buckets').length, 3);
  assert.equal(getPath(aggResponse, 'aggregations.none.buckets'), undefined);
});

test('lint flags Vega functions a given OSD line does not have', () => {
  const s = vegaSpec();
  s.scales = [{ name: 'x', domain: { signal: "extent(pluck(data('docs'), 'date'))" } }];
  const on1 = lint(s, { vegaLiteFamily: 'v4', osdVersion: '1.3.15', missingFunctions: ['pluck'] });
  assert.ok(on1.some((f) => f.rule === 'function-not-in-osd' && f.level === 'error'));
  assert.ok(!lint(s, { vegaLiteFamily: 'v5', missingFunctions: [] }).some((f) => f.rule === 'function-not-in-osd'));
  s.scales[0].domain.signal = "extent(myplucker)";
  assert.ok(!lint(s, { missingFunctions: ['pluck'] }).some((f) => f.rule === 'function-not-in-osd'));
});

test('profile: reads the pasted Dev Tools panel and builds data hints', () => {
  const { extractProfile, valuesFromProfile, devtoolsProfile } = require('../src/profile');
  const pasted = `index health docs.count store.size
technology_index_v1 green 1200 2mb
{
  "technology_index_v1" : { "mappings" : { "properties" : { "app" : { "type" : "keyword" } } } }
}
{
  "took" : 12, "hits" : { "total" : { "value" : 1200, "relation" : "eq" }, "hits" : [ ] },
  "aggregations" : { "sample" : { "doc_count" : 1200, "profile" : { "value" : {
    "docsProfiled" : 1200,
    "fields" : {
      "app" : { "count" : 1200, "nulls" : 0, "types" : { "string" : 1200 }, "values" : { "Payroll" : 700, "Portal {x}" : 500 }, "more" : false, "minLen": 6, "maxLen": 10, "first": "Payroll", "last": "Portal {x}" },
      "cost" : { "count" : 1200, "nulls" : 120, "types" : { "number" : 1080 }, "min" : 10.5, "max" : 990.25, "values" : { "10.5" : 1 }, "more" : true },
      "eos" : { "count" : 1200, "nulls" : 0, "types" : { "string" : 1200 }, "first" : "2024-01-01T00:00:00Z", "last" : "2029-12-31T00:00:00Z", "values" : {}, "more" : true },
      "tags[]" : { "count" : 50, "nulls" : 0, "types" : { "string" : 50 }, "values" : { "a" : 25, "b" : 25 }, "more" : false }
    } } } } }
}
{ "hits" : { "hits" : [ { "_source" : { "app" : "Payroll" } } ] } }`;
  const { profile, mapping, total } = extractProfile(pasted);
  assert.equal(total, 1200);
  assert.ok(mapping.technology_index_v1.mappings);
  assert.equal(Object.keys(profile.fields).length, 4);
  const v = valuesFromProfile(profile);
  assert.deepEqual(v.app, ['Payroll', 'Portal {x}']);
  assert.deepEqual(v.cost, { min: 10.5, max: 990.25, integer: false, nullRate: 0.1 });
  assert.equal(v.eos.from, '2024-01-01T00:00:00Z');
  assert.deepEqual(v.tags, ['a', 'b']);
  const text = devtoolsProfile('x*', { maxValues: 0, samplesPerType: 0, typeField: 'objectType' });
  assert.ok(text.includes('GET x*/_mapping') && text.includes('"maxValues": 0') && text.includes('"samplesPerType": 0'));
  assert.ok(text.includes('"typeField": "objectType"') && text.includes('"anonymise": true') && text.includes('"keepEnumsUpTo": 6'));
  assert.ok(devtoolsProfile('x*', { anonymise: false }).includes('"anonymise": false'));
  assert.ok(text.includes('"map_script": """'));
});

test('generator follows ranges and null rates from a profile', () => {
  const docs = generateDocs({ properties: { cost: { type: 'double' }, eos: { type: 'date' }, n: { type: 'integer' } } },
    { count: 400, values: { cost: { min: 10, max: 20, integer: false, nullRate: 0.25 }, eos: { from: '2025-01-01', to: '2025-12-31' }, n: { min: 1, max: 3, integer: true } } });
  const costs = docs.map((d) => d.cost).filter((c) => c !== null);
  assert.ok(costs.every((c) => c >= 10 && c <= 20));
  const nulls = docs.filter((d) => d.cost === null).length;
  assert.ok(nulls > 60 && nulls < 140, `nulls ${nulls}`);
  assert.ok(docs.every((d) => d.eos.startsWith('2025')));
  assert.ok(docs.every((d) => [1, 2, 3].includes(d.n)));
});

test('PowerShell script in tools/ is up to date with the generator', () => {
  const fs = require('fs');
  const path = require('path');
  const { buildPowerShell } = require('../src/powershell');
  const committed = fs.readFileSync(path.join(__dirname, '..', 'tools', 'Get-OsdIndexProfile.ps1'), 'utf8');
  assert.equal(committed, buildPowerShell(), 'run: node src/cli.js powershell --out tools/Get-OsdIndexProfile.ps1');
});

test('profile import understands the OSD search-service route', () => {
  const { extractProfile } = require('../src/profile');
  const fieldsAnswer = JSON.stringify({ fields: [
    { name: '_id', type: 'string', esTypes: ['_id'] },
    { name: 'app', type: 'string', esTypes: ['text'] },
    { name: 'app.keyword', type: 'string', esTypes: ['keyword'], subType: { multi: { parent: 'app' } } },
    { name: 'owner.team', type: 'string', esTypes: ['keyword'] },
    { name: 'eos', type: 'date', esTypes: ['date'] }
  ] });
  const searchAnswer = JSON.stringify({ rawResponse: { hits: { total: { value: 9 } }, aggregations: { sample: { profile: { value: { docsProfiled: 9, fields: { app: { count: 9, nulls: 0 } } } } } } } });
  const r = extractProfile(`# 2. Field definitions\n${fieldsAnswer}\n# 3. profile\n${searchAnswer}`);
  assert.equal(r.total, 9);
  assert.equal(r.profile.docsProfiled, 9);
  const props = r.mapping['from-index-pattern'].mappings.properties;
  assert.deepEqual(props.app, { type: 'text' });
  assert.deepEqual(props.owner, { properties: { team: { type: 'keyword' } } });
  assert.equal(props.eos.type, 'date');
  assert.equal(props._id, undefined);
});
