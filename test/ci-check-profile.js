'use strict';
// Used by the self-test: imports a profile file the way a user would, and checks the result.
// Usage: node test/ci-check-profile.js <profile file> <route label>
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const [file, label] = process.argv.slice(2);
const fail = (m) => { console.error(`PROFILE CHECK FAILED (${label}): ${m}`); process.exit(1); };
const text = fs.readFileSync(file, 'utf8');
if (/# FAILED:/.test(text)) console.log(`(${label}) note: some steps failed:\n` + text.split('\n').filter((l) => l.includes('# FAILED')).join('\n'));

const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'prof-'));
fs.writeFileSync(path.join(proj, 'harness.config.json'), JSON.stringify({ name: 'profile check' }));
execFileSync('node', [path.join(__dirname, '..', 'src', 'cli.js'), 'import-profile', 'demo_software', '--file', file, '--project', proj], { stdio: 'inherit' });

const dir = path.join(proj, 'data', 'demo_software');
const profile = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
const values = JSON.parse(fs.readFileSync(path.join(dir, 'values.json'), 'utf8'));
if (profile.docsProfiled !== 90) fail(`expected 90 documents, got ${profile.docsProfiled}`);
for (const k of ['application', 'software', 'vendor', 'end_of_support', 'criticality', 'annual_cost']) if (!profile.fields[k]) fail(`missing field ${k}`);
if (!Array.isArray(values.criticality) || values.criticality.length !== 4) fail(`criticality values: ${JSON.stringify(values.criticality)}`);
if (!values.annual_cost || values.annual_cost.min == null) fail('annual_cost range missing');
if (!values.end_of_support || !values.end_of_support.from) fail('date range missing');
if (!fs.existsSync(path.join(dir, 'mapping.json'))) fail('no mapping imported');
const mapping = JSON.parse(fs.readFileSync(path.join(dir, 'mapping.json'), 'utf8'));
const props = Object.values(mapping)[0].mappings.properties;
if (!props.end_of_support || props.end_of_support.type !== 'date') fail(`end_of_support type: ${JSON.stringify(props.end_of_support)}`);
execFileSync('node', [path.join(__dirname, '..', 'src', 'cli.js'), 'generate', 'demo_software', '--count', '50', '--project', proj], { stdio: 'inherit' });
console.log(`Profile OK via ${label}: ${Object.keys(profile.fields).length} fields, ${profile.docsProfiled} documents, synthetic data generated.`);
