'use strict';
// Plain, readable console output with symbols, so results make sense at a glance.
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = c(31); const green = c(32); const yellow = c(33); const bold = c(1); const dim = c(2);

const ICON = { pass: green('✔'), warn: yellow('▲'), fail: red('✖'), info: dim('i'), error: red('✖') };

module.exports = {
  title: (s) => console.log(`\n${bold(s)}`),
  section: (s) => console.log(`\n${bold('■ ' + s)}`),
  info: (s) => console.log(`  ${dim(s)}`),
  ok: (s) => console.log(`  ${ICON.pass} ${s}`),
  warn: (s) => console.log(`  ${ICON.warn} ${s}`),
  fail: (s) => console.log(`  ${ICON.fail} ${s}`),
  finding: (f) => console.log(`    ${ICON[f.level === 'error' ? 'fail' : f.level] || ICON.info} [${f.rule}] ${f.where ? f.where + ': ' : ''}${f.message}`),
  result: (name, status, problems = []) => {
    console.log(`    ${ICON[status]} ${name}`);
    for (const p of problems) if (p.level !== 'info') console.log(`        ${dim('-')} ${p.text}`);
  },
  summary: (t, report) => {
    console.log(`\n${bold('Result:')} ${green(t.pass + ' passed')}, ${yellow(t.warn + ' with warnings')}, ${red(t.fail + ' failed')}`);
    if (report) console.log(`Report: ${report}\n`);
  }
};
