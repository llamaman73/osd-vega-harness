'use strict';
// Writes a single self-contained HTML page summarising a check or live run.
const fs = require('fs');
const path = require('path');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const BADGE = { pass: 'Pass', warn: 'Warning', fail: 'Fail', new: 'New baseline' };

function problemsList(problems = []) {
  if (!problems.length) return '';
  return `<ul class="problems">${problems.map((p) => `<li class="${p.level}">${esc(p.text)}</li>`).join('')}</ul>`;
}

function lintList(findings = []) {
  if (!findings.length) return '<p class="muted">No spec issues found.</p>';
  return `<ul class="problems">${findings.map((f) => `<li class="${f.level}"><b>${esc(f.rule)}</b> ${f.where ? esc(f.where) + ': ' : ''}${esc(f.message)}</li>`).join('')}</ul>`;
}

function checkBody(summary, outFile) {
  const dir = path.dirname(outFile);
  return summary.results.map((r) => {
    const fams = (r.families || []).map((f) => {
      const cases = f.cases.map((c) => {
        let img = '<div class="noimg">No drawing</div>';
        if (c.svg) {
          const svg = fs.readFileSync(path.join(dir, c.svg), 'utf8');
          img = `<div class="img">${svg}</div>`;
        }
        return `<div class="case ${c.status}"><div class="case-head"><span class="badge ${c.status}">${BADGE[c.status]}</span> <b>${esc(c.name)}</b> <span class="muted">${esc(c.help || '')}</span></div>${img}${problemsList(c.problems)}</div>`;
      }).join('');
      return `<h3>Vega-Lite ${esc(f.family)} <span class="muted">- OSD ${esc(f.versions.join(', '))}</span></h3>${lintList(f.lint)}<div class="cases">${cases}</div>`;
    }).join('');
    const parse = r.parseError ? `<ul class="problems"><li class="error">${esc(r.parseError)}</li></ul>` : '';
    return `<section id="${esc(r.spec)}"><h2><span class="badge ${r.status}">${BADGE[r.status]}</span> ${esc(r.spec)} <span class="muted">${esc(r.file)}</span></h2>${parse}${fams}</section>`;
  }).join('');
}

function liveBody(summary) {
  return summary.results.map((r) => {
    const imgs = ['actual', 'baseline', 'diff'].filter((k) => r[k]).map((k) =>
      `<figure><figcaption>${k === 'actual' ? 'This run' : k === 'baseline' ? 'Approved baseline' : 'Differences (red)'}</figcaption><img src="${esc(r[k])}" loading="lazy"></figure>`).join('');
    const diff = r.diffRatio != null ? `<p class="muted">${(r.diffRatio * 100).toFixed(2)}% of pixels differ.</p>` : '';
    return `<section id="${esc(r.spec)}"><h2><span class="badge ${r.status}">${BADGE[r.status] || r.status}</span> ${esc(r.spec)}</h2>${problemsList(r.problems)}${diff}<div class="figs">${imgs}</div></section>`;
  }).join('');
}

function writeReport(outFile, summary) {
  const t = summary.totals;
  const head = summary.kind === 'live'
    ? `Live test - OSD ${esc(summary.version)}`
    : `Spec check - OSD ${esc(summary.versions.join(', '))}`;
  const toc = summary.results.map((r) => `<a class="chip ${r.status}" href="#${esc(r.spec)}">${esc(r.spec)}</a>`).join(' ');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(summary.project)} - ${head}</title>
<style>
:root{--pass:#1a7f37;--warn:#9a6700;--fail:#cf222e;--muted:#59636e;--line:#d1d9e0;font-family:system-ui,-apple-system,Segoe UI,sans-serif}
body{margin:0 auto;max-width:1600px;padding:24px;color:#1f2328;line-height:1.45}
h1{margin:0 0 4px}h2{border-top:1px solid var(--line);padding-top:20px;margin-top:32px;font-size:1.25rem}h3{font-size:1rem;margin:18px 0 6px}
.muted{color:var(--muted);font-weight:normal;font-size:.9em}
.badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:.75rem;color:#fff;vertical-align:middle}
.badge.pass{background:var(--pass)}.badge.warn{background:var(--warn)}.badge.fail{background:var(--fail)}.badge.new{background:#0969da}
.totals span{margin-right:16px;font-weight:600}.chip{text-decoration:none;border:1px solid var(--line);border-radius:12px;padding:2px 10px;margin:2px;display:inline-block;color:inherit}
.chip.fail{border-color:var(--fail)}.chip.warn{border-color:var(--warn)}
.cases{display:grid;grid-template-columns:repeat(auto-fill,minmax(460px,1fr));gap:12px}
.case{border:1px solid var(--line);border-radius:8px;padding:10px;overflow:hidden}.case.fail{border-color:var(--fail)}.case.warn{border-color:var(--warn)}
.case-head{margin-bottom:6px}.img{overflow:auto;max-height:420px;background:#fff}.img svg{max-width:100%;height:auto}.noimg{padding:30px;text-align:center;color:var(--muted);background:#f6f8fa}
.problems{margin:6px 0;padding-left:18px;font-size:.9rem}.problems .error{color:var(--fail)}.problems .warn{color:var(--warn)}.problems .info{color:var(--muted)}
.figs{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;flex:1 1 480px}figure img{width:100%;border:1px solid var(--line)}figcaption{font-size:.85rem;color:var(--muted)}
</style></head><body>
<h1>${esc(summary.project)}</h1><p class="muted">${head} · ${esc(summary.generated)}</p>
<p class="totals"><span style="color:var(--pass)">${t.pass} passed</span><span style="color:var(--warn)">${t.warn} warnings</span><span style="color:var(--fail)">${t.fail} failed</span>${t.new ? `<span style="color:#0969da">${t.new} new</span>` : ''}</p>
<p>${toc}</p>
${summary.kind === 'live' ? liveBody(summary) : checkBody(summary, outFile)}
</body></html>`;
  fs.writeFileSync(outFile, html);
}

module.exports = { writeReport };
