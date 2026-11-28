'use strict';
// `harness check`: lint + offline render of every spec, for every Vega-Lite family in use,
// for every edge case. Fast, and needs no OpenSearch.
const fs = require('fs');
const path = require('path');
const { listSpecs, parseSpecText, lint, findDataSources } = require('./spec');
const { prepareOffline, renderSpec, judge, loadFixtures, rowsFromResponse, EDGE_CASE_HELP } = require('./offline');
const { expandVersions, familyFor, specSettings, panelPixels, loadVersions } = require('./config');
const { writeReport } = require('./report');
const log = require('./log');

function groupByFamily(versions, all) {
  const groups = {};
  for (const v of versions) {
    const fam = familyFor(v, all).vegaLite;
    (groups[fam] = groups[fam] || []).push(v);
  }
  return groups;
}

async function runCheck(cfg, { versions: requested, only } = {}) {
  const allVersions = loadVersions();
  const versions = expandVersions(requested || cfg.osdVersions, allVersions);
  const specs = listSpecs(cfg.abs('specsDir')).filter((s) => !only || only.includes(s.name));
  const outDir = path.join(cfg.abs('reportsDir'), 'check');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  if (!specs.length) {
    log.warn(`No specs found in ${cfg.abs('specsDir')} (files ending .hjson, .json, .vega or .vl).`);
  }
  log.title(`Checking ${specs.length} spec(s) against OSD ${versions.join(', ')}`);

  const results = [];
  for (const s of specs) {
    const settings = specSettings(cfg, s.name);
    const size = panelPixels(cfg, settings.panel);
    const specVersions = versions.filter((v) => !settings.skipVersions.includes(v));
    const entry = { spec: s.name, file: path.relative(cfg.dir, s.file), families: [], status: 'pass' };
    results.push(entry);
    log.section(s.name);

    let spec;
    try {
      spec = parseSpecText(s.text, s.file);
    } catch (e) {
      entry.status = 'fail';
      entry.parseError = e.message;
      log.fail(e.message);
      continue;
    }

    const sources = findDataSources(spec);
    const { base, custom } = loadFixtures(cfg.abs('fixturesDir'), s.name);
    const missing = sources.filter((src) => !src.emsfile && !(src.name in base)).map((src) => src.name);

    for (const [family, famVersions] of Object.entries(groupByFamily(specVersions, allVersions))) {
      const missingFunctions = [...new Set(famVersions.flatMap((v) => familyFor(v, allVersions).missingFunctions || []))];
      const fam = { family, versions: famVersions, lint: lint(spec, { vegaLiteFamily: family, osdVersion: famVersions.join('/'), missingFunctions }), cases: [] };
      entry.families.push(fam);
      log.info(`Vega-Lite ${family} (OSD ${famVersions.join(', ')})`);
      for (const f of fam.lint) log.finding(f);

      if (missing.length) {
        fam.cases.push({
          name: 'sample', status: 'fail',
          problems: [{ level: 'error', text: `No sample data for: ${missing.join(', ')}. Save OpenSearch responses as fixtures/${s.name}/<name>.json, or run "harness capture".` }]
        });
        log.fail(`missing sample data for ${missing.join(', ')}`);
        continue;
      }

      const caseList = sources.length ? settings.edgeCases : ['sample'];
      const runs = caseList.map((c) => ({ name: c, responses: base, caseName: c }))
        .concat(Object.entries(custom).map(([name, responses]) => ({ name, responses: { ...base, ...responses }, caseName: 'sample' })));

      for (const run of runs) {
        let prepared; let rowCount = 0;
        const c = { name: run.name, help: EDGE_CASE_HELP[run.name] || 'your own extra case', problems: [] };
        try {
          prepared = prepareOffline(spec, run.responses, { caseName: run.caseName, size });
          rowCount = sources.reduce((n, src) => {
            if (src.emsfile) return n;
            try { return n + rowsFromResponse(run.responses[src.name], src.format && src.format.property).length; } catch (e) { return n; }
          }, 0);
        } catch (e) {
          c.status = 'fail';
          c.problems.push({ level: 'error', text: e.message });
          fam.cases.push(c);
          log.fail(`${run.name}: ${e.message}`);
          continue;
        }
        const render = await renderSpec(prepared, family);
        const verdict = judge(render, { caseName: run.caseName, rowCount, failOnWarnings: settings.failOnWarnings, allowWarnings: settings.allowWarnings });
        c.status = verdict.status;
        c.problems = verdict.problems;
        if (render.svg) {
          const svgFile = path.join(s.name, `${family}-${run.name}.svg`);
          fs.mkdirSync(path.join(outDir, s.name), { recursive: true });
          fs.writeFileSync(path.join(outDir, svgFile), render.svg);
          c.svg = svgFile;
        }
        fam.cases.push(c);
        log.result(run.name, c.status, c.problems);
      }
      if (fam.lint.some((f) => f.level === 'error')) fam.lintStatus = 'fail';
    }
    const statuses = entry.families.flatMap((f) => [f.lintStatus || 'pass', ...f.cases.map((c) => c.status)]);
    entry.status = statuses.includes('fail') ? 'fail' : statuses.includes('warn') ? 'warn' : 'pass';
  }

  const summary = {
    kind: 'check', project: cfg.name, generated: new Date().toISOString(), versions, results,
    totals: {
      pass: results.filter((r) => r.status === 'pass').length,
      warn: results.filter((r) => r.status === 'warn').length,
      fail: results.filter((r) => r.status === 'fail').length
    }
  };
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(summary, null, 2));
  writeReport(path.join(outDir, 'index.html'), summary);
  log.summary(summary.totals, path.join(outDir, 'index.html'));
  return summary;
}

module.exports = { runCheck };
