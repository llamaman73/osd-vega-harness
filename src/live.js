'use strict';
// `harness live`: put each spec into a real OSD dashboard panel, open it in a headless
// browser at the target screen size, catch OSD/Vega error messages, take a screenshot
// and compare it with the approved baseline.
const fs = require('fs');
const path = require('path');
const { listSpecs, parseSpecText } = require('./spec');
const { specSettings, baselineEnv } = require('./config');
const { OSD_URL, osdStatus } = require('./stack');
const { loadData } = require('./opensearch');
const { writeReport } = require('./report');
const log = require('./log');

async function osdApi(method, urlPath, body) {
  const res = await fetch(`${OSD_URL}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json', 'osd-xsrf': 'true', 'kbn-xsrf': 'true' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`OSD ${method} ${urlPath} failed (${res.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const SEARCH_SOURCE = JSON.stringify({ query: { query: '', language: 'kuery' }, filter: [] });

async function createPanel(specName, specText, panel, version) {
  const visId = `harness-vis-${slug(specName)}`;
  const dashId = `harness-dash-${slug(specName)}`;
  await osdApi('POST', `/api/saved_objects/visualization/${visId}?overwrite=true`, {
    attributes: {
      title: `[harness] ${specName}`,
      visState: JSON.stringify({ title: `[harness] ${specName}`, type: 'vega', params: { spec: specText }, aggs: [] }),
      uiStateJSON: '{}', description: '', version: 1,
      kibanaSavedObjectMeta: { searchSourceJSON: SEARCH_SOURCE }
    }
  });
  await osdApi('POST', `/api/saved_objects/dashboard/${dashId}?overwrite=true`, {
    attributes: {
      title: `[harness] ${specName}`, hits: 0, description: '',
      panelsJSON: JSON.stringify([{ version, gridData: { x: 0, y: 0, w: panel.w, h: panel.h, i: '1' }, panelIndex: '1', embeddableConfig: {}, panelRefName: 'panel_0' }]),
      optionsJSON: JSON.stringify({ hidePanelTitles: false, useMargins: true }),
      version: 1, timeRestore: true, timeFrom: 'now-30y', timeTo: 'now+30y',
      refreshInterval: { pause: true, value: 0 },
      kibanaSavedObjectMeta: { searchSourceJSON: SEARCH_SOURCE }
    },
    references: [{ name: 'panel_0', type: 'visualization', id: visId }]
  });
  return { visId, dashId };
}

// OSD will not show dashboards until at least one index pattern exists (it redirects to
// "create an index pattern"). Vega specs do not need one, but the app does, so create one
// per test index and make the first the default.
async function ensureIndexPatterns(cfg) {
  const dataDir = cfg.abs('dataDir');
  const indices = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
    : [];
  if (!indices.length) indices.push('*');
  const ids = [];
  for (const index of indices) {
    const id = `harness-ip-${slug(index)}`;
    await osdApi('POST', `/api/saved_objects/index-pattern/${id}?overwrite=true`, { attributes: { title: index } });
    ids.push(id);
  }
  let ok = false;
  for (const p of ['/api/opensearch-dashboards/settings', '/api/kibana/settings']) {
    try { await osdApi('POST', p, { changes: { defaultIndex: ids[0] } }); ok = true; break; } catch (e) { /* try the next */ }
  }
  log.ok(`Index pattern(s) ready: ${indices.join(', ')}${ok ? '' : ' (could not set the default)'}`);
}

function compareImages(actualFile, baselineFile, diffFile) {
  const { PNG } = require('pngjs');
  const pixelmatch = require('pixelmatch');
  const a = PNG.sync.read(fs.readFileSync(actualFile));
  const b = PNG.sync.read(fs.readFileSync(baselineFile));
  if (a.width !== b.width || a.height !== b.height) {
    return { ratio: 1, sizeChanged: `size changed from ${b.width}x${b.height} to ${a.width}x${a.height}` };
  }
  const diff = new PNG({ width: a.width, height: a.height });
  const n = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
  fs.writeFileSync(diffFile, PNG.sync.write(diff));
  return { ratio: n / (a.width * a.height) };
}

const PANEL_SELECTOR = '.vgaVis, .vgaVis__view, .embPanel__error, .visError, [data-test-subj="embeddableError"], [data-test-subj="embeddablePanelError"]';

// When the chart does not appear, describe the page so the log explains why.
async function diagnose(page) {
  try {
    const info = await page.evaluate(() => {
      const classes = new Set();
      document.querySelectorAll('[class]').forEach((el) => {
        String(el.className).split(/\s+/).forEach((c) => { if (/vga|vis|emb|panel|error|toast|callout|loading/i.test(c)) classes.add(c); });
      });
      const subjects = new Set();
      document.querySelectorAll('[data-test-subj]').forEach((el) => subjects.add(el.getAttribute('data-test-subj')));
      return {
        url: location.href,
        title: document.title,
        text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 700),
        classes: [...classes].slice(0, 40),
        subjects: [...subjects].filter((x) => /vis|emb|panel|error|toast|dashboard|loading/i.test(x)).slice(0, 30)
      };
    });
    return [`address: ${info.url}`, `title: ${info.title}`, `visible text: ${info.text || '(none)'}`,
      `relevant classes: ${info.classes.join(' ') || '(none)'}`, `test ids: ${info.subjects.join(' ') || '(none)'}`];
  } catch (e) {
    return [`could not inspect the page: ${e.message}`];
  }
}

async function inspectPanel(page) {
  return page.evaluate(() => {
    const out = [];
    document.querySelectorAll('.vgaVis__messages li, .vgaVis__message, [class*="vgaVis__message"]').forEach((el) => {
      const cls = el.className || '';
      const text = (el.innerText || '').trim();
      if (text) out.push({ level: /err/i.test(cls) ? 'error' : 'warn', text });
    });
    document.querySelectorAll('.embPanel__error, .visError, [data-test-subj="embeddableStackError"], [data-test-subj="embeddableError"]').forEach((el) => {
      const text = (el.innerText || '').trim();
      if (text) out.push({ level: 'error', text: `Panel error: ${text}` });
    });
    const drawn = !!document.querySelector('.vgaVis__view canvas, .vgaVis__view svg');
    return { messages: out, drawn };
  });
}

async function runLive(cfg, version, { only, skipLoad = false } = {}) {
  const status = await osdStatus();
  if (!status || !status.ready) throw new Error(`OSD is not running. Start it with "harness up ${version}".`);
  if (status.version !== version) throw new Error(`OSD ${status.version} is running, not ${version}. Run "harness up ${version}".`);

  if (!skipLoad) await loadData(cfg);
  await ensureIndexPatterns(cfg);

  let chromium;
  try { ({ chromium } = require('playwright')); } catch (e) {
    throw new Error('Playwright is not installed - run "npm install" and "npx playwright install chromium" in the harness folder.');
  }

  const outDir = path.join(cfg.abs('reportsDir'), `live-${version}`);
  const baseDir = path.join(cfg.abs('baselinesDir'), baselineEnv(), version);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const viewport = { width: Math.round(cfg.screen.width / cfg.screen.scale), height: Math.round(cfg.screen.height / cfg.screen.scale) };
  log.title(`Live test on OSD ${version} - screen ${cfg.screen.width}x${cfg.screen.height} at ${cfg.screen.scale * 100}% (${viewport.width}x${viewport.height} browser pixels)`);

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport, deviceScaleFactor: cfg.screen.scale });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('home:welcome:show', 'false');
      localStorage.setItem('home:newThemePrompt:show', 'false');
    } catch (e) { /* ignore */ }
  });

  const specs = listSpecs(cfg.abs('specsDir')).filter((s) => !only || only.includes(s.name));
  const results = [];
  for (const s of specs) {
    const settings = specSettings(cfg, s.name);
    if (settings.skipVersions.includes(version)) { log.info(`${s.name}: skipped for ${version}`); continue; }
    const r = { spec: s.name, problems: [], status: 'pass' };
    results.push(r);
    try { parseSpecText(s.text, s.file); } catch (e) { r.status = 'fail'; r.problems.push({ level: 'error', text: e.message }); log.result(s.name, 'fail', r.problems); continue; }

    const page = await context.newPage();
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push(e.message));
    const allErrors = [];
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      if (!/Content Security Policy/.test(m.text())) allErrors.push(m.text());
      if (/vega|spec|expression/i.test(m.text())) consoleErrors.push(m.text());
    });
    try {
      const { dashId, visId } = await createPanel(s.name, s.text, settings.panel, version);
      // Preferred: the spec inside a dashboard panel. Fallback: the Visualize editor.
      const attempts = [
        { label: 'dashboard', url: `${OSD_URL}/app/dashboards#/view/${dashId}` },
        { label: 'visualize editor', url: `${OSD_URL}/app/visualize#/edit/${visId}?_g=(time:(from:now-30y,to:now%2B30y))` }
      ];
      let shown = null;
      for (const a of attempts) {
        await page.goto(a.url, { waitUntil: 'domcontentloaded', timeout: 120000 });
        try {
          await page.waitForSelector(PANEL_SELECTOR, { timeout: 60000 });
          shown = a.label;
          break;
        } catch (e) {
          const d = await diagnose(page);
          log.info(`${s.name}: no chart found via the ${a.label}. What the page showed:`);
          for (const line of d) log.info(`    ${line}`);
          for (const err of allErrors.slice(-5)) log.info(`    browser error: ${err.slice(0, 300)}`);
        }
      }
      if (!shown) throw new Error('The chart never appeared (see "What the page showed" in the log above).');
      if (shown !== 'dashboard') r.problems.push({ level: 'warn', text: `Shown in the ${shown}, because the dashboard panel did not appear.` });
      await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1500);

      const found = await inspectPanel(page);
      r.problems.push(...found.messages);
      for (const e of consoleErrors) r.problems.push({ level: 'error', text: `Browser console: ${e}` });
      if (!found.drawn) r.problems.push({ level: 'error', text: 'No chart was drawn in the panel.' });
      for (const p of r.problems) {
        if (p.level === 'warn' && settings.failOnWarnings.some((w) => p.text.includes(w))) p.level = 'error';
        if (settings.allowWarnings.some((w) => p.text.includes(w))) p.level = 'info';
      }

      const target = (await page.$('.react-grid-item')) || (await page.$('.embPanel')) || (await page.$('.vgaVis'));
      const actual = path.join(outDir, `${s.name}.png`);
      if (target) await target.screenshot({ path: actual }); else await page.screenshot({ path: actual, fullPage: true });
      r.actual = `${s.name}.png`;

      const baseline = path.join(baseDir, `${s.name}.png`);
      if (fs.existsSync(baseline)) {
        fs.copyFileSync(baseline, path.join(outDir, `${s.name}.baseline.png`));
        r.baseline = `${s.name}.baseline.png`;
        const cmp = compareImages(actual, baseline, path.join(outDir, `${s.name}.diff.png`));
        if (!cmp.sizeChanged) r.diff = `${s.name}.diff.png`;
        r.diffRatio = cmp.ratio;
        if (cmp.sizeChanged) r.problems.push({ level: 'error', text: `Looks different from the approved screenshot: ${cmp.sizeChanged}.` });
        else if (cmp.ratio > cfg.visualThreshold) r.problems.push({ level: 'error', text: `Looks different from the approved screenshot (${(cmp.ratio * 100).toFixed(2)}% of pixels changed). If the change is intended, run "harness approve ${version}".` });
      } else {
        r.isNew = true;
      }
    } catch (e) {
      r.problems.push({ level: 'error', text: e.message.split('\n')[0] });
      try { await page.screenshot({ path: path.join(outDir, `${s.name}.png`), fullPage: true }); r.actual = `${s.name}.png`; } catch (x) { /* ignore */ }
    } finally {
      await page.close();
    }
    r.status = r.problems.some((p) => p.level === 'error') ? 'fail' : r.problems.some((p) => p.level === 'warn') ? 'warn' : (r.isNew ? 'new' : 'pass');
    log.result(`${s.name}${r.isNew && r.status !== 'fail' ? ' (no approved screenshot yet - run "harness approve")' : ''}`, r.status === 'new' ? 'pass' : r.status, r.problems);
  }
  await browser.close();

  const summary = {
    kind: 'live', project: cfg.name, version, generated: new Date().toISOString(), results,
    totals: {
      pass: results.filter((r) => r.status === 'pass').length,
      warn: results.filter((r) => r.status === 'warn').length,
      fail: results.filter((r) => r.status === 'fail').length,
      new: results.filter((r) => r.status === 'new').length
    }
  };
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(summary, null, 2));
  writeReport(path.join(outDir, 'index.html'), summary);
  log.summary(summary.totals, path.join(outDir, 'index.html'));
  return summary;
}

// Copies this run's screenshots into baselines/<version>/ so future runs compare against them.
function approve(cfg, version, { only } = {}) {
  const outDir = path.join(cfg.abs('reportsDir'), `live-${version}`);
  if (!fs.existsSync(outDir)) throw new Error(`No live results for ${version} yet. Run "harness live ${version}" first.`);
  const baseDir = path.join(cfg.abs('baselinesDir'), baselineEnv(), version);
  fs.mkdirSync(baseDir, { recursive: true });
  const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.png') && !/\.(baseline|diff)\.png$/.test(f));
  let n = 0;
  for (const f of files) {
    const name = path.basename(f, '.png');
    if (only && !only.includes(name)) continue;
    fs.copyFileSync(path.join(outDir, f), path.join(baseDir, f));
    n++;
  }
  log.ok(`Approved ${n} screenshot(s) for OSD ${version} into ${path.relative(cfg.dir, baseDir)}/ - commit them so everyone compares against the same pictures.`);
}

module.exports = { runLive, approve, createPanel };
