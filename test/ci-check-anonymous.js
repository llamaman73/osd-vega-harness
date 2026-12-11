'use strict';
// Used by the self-test. Checks a profile of the fake-secret test index (test/profile-project):
// structure is complete, example objects are grouped by type, and no real value got out.
// Usage: node test/ci-check-anonymous.js <profile file> <label> [--expect-real] [--no-mapping]
const fs = require('fs');
const path = require('path');
const { extractProfile } = require('../src/profile');

const [file, label, ...flags] = process.argv.slice(2);
const expectReal = flags.includes('--expect-real');
const noMapping = flags.includes('--no-mapping');   // the bare profile request has no mapping step
const problems = [];
const check = (ok, msg) => { if (!ok) problems.push(msg); };

const text = fs.readFileSync(file, 'utf8');
const docs = fs.readFileSync(path.join(__dirname, 'profile-project', 'data', 'profile_objects', 'docs.ndjson'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l));
const { profile, mapping } = extractProfile(text);
if (!profile) { console.error(`(${label}) no profile found in ${file}`); console.error(text.slice(0, 2000)); process.exit(1); }

// Structure
check(profile.docsProfiled === 45, `expected 45 documents, got ${profile.docsProfiled}`);
for (const f of ['id', 'objectType', 'name', 'lifecycle', 'level', 'users', 'cost', 'owner.team', 'owner.email', 'endOfSupport', 'description', 'tags[]', 'relatedTo[]']) {
  check(profile.fields[f], `missing field ${f}`);
}
if (!noMapping) check(!!mapping, 'no field definitions');

// Example objects per type
check(profile.typeField === 'objectType', `type field detected as "${profile.typeField}"`);
const types = Object.keys(profile.samples || {}).sort();
check(JSON.stringify(types) === JSON.stringify(['ApplicationComponent', 'Node', 'SystemSoftware']), `sample groups: ${types.join(', ')}`);
for (const t of types) check(profile.samples[t].length >= 1 && profile.samples[t].length <= 3, `${t}: ${profile.samples[t].length} samples`);
const counted = Object.values(profile.typeCounts || {}).reduce((a, b) => a + b, 0);
check(counted === 45, `type counts add up to ${counted}`);
const samples = types.flatMap((t) => profile.samples[t]);

// The profile answer itself (not the request, not the file header)
const answer = JSON.stringify(profile);
const realIds = new Set(docs.map((d) => d.id));
const realCosts = new Set(docs.filter((d) => d.cost != null).map((d) => d.cost));
const realUsers = new Set(docs.map((d) => d.users));

if (expectReal) {
  check(profile.anonymised === false, 'anonymised flag should be false');
  check(answer.includes('SECRET-'), 'real names expected with --KeepRealValues');
  check(samples.some((s) => realIds.has(s.id)), 'real ids expected with --KeepRealValues');
} else {
  check(profile.anonymised === true, 'anonymised flag should be true');
  for (const secret of ['SECRET', 'Falcon', 'Kestrel', 'Merlin', 'Osprey', 'secret.example', 'CLASSIFIED', 'obj-']) {
    check(!answer.includes(secret), `real text "${secret}" appears in the output`);
  }
  for (const s of samples) {
    check(!realIds.has(s.id), `real id ${s.id} in a sample`);
    // An id gets the label of the field it was first seen in: "relatedTo 2" means another
    // object's relatedTo list pointed at this object first - i.e. the link was preserved.
    check(/^(id|relatedTo) \d+$/.test(s.id), `id stand-in looks wrong: ${s.id}`);
    check(['Plan', 'Active', 'Retiring', 'Retired'].includes(s.lifecycle), `lifecycle (few values) should be kept: ${s.lifecycle}`);
    check(s.level >= 1 && s.level <= 5 && Number.isInteger(s.level), `small whole number should be kept: ${s.level}`);
    check(!realUsers.has(s.users) || s.users <= 10, `real user count ${s.users} in a sample`);
    if (s.cost != null) check(!realCosts.has(s.cost), `real cost ${s.cost} in a sample`);
    check(/^\d{4}-\d\d-\d\dT/.test(s.endOfSupport), `date should be kept: ${s.endOfSupport}`);
    check(/^description \d+ \(\d+ chars\)$/.test(s.description), `long text stand-in looks wrong: ${s.description}`);
    check(Array.isArray(s.relatedTo) && s.relatedTo.length === 2, 'relatedTo list shape kept');
    check(s.owner && /^team \d+$/.test(s.owner.team) && /^email \d+$/.test(s.owner.email), `nested owner looks wrong: ${JSON.stringify(s.owner)}`);
  }
  const ids = samples.map((s) => s.id);
  check(new Set(ids).size === ids.length, 'different objects must get different stand-ins');
  check(profile.fields.name.anonymised === true && profile.fields.lifecycle.anonymised === false, 'anonymised flags per field');
  const realMax = Math.max(...realCosts);
  check(profile.fields.cost.max !== realMax, 'cost range should be scaled');
  check(Object.keys(profile.fields['owner.team'].values).every((v) => /^team \d+$/.test(v)), 'team values replaced');
}

if (problems.length) {
  console.error(`ANONYMISING CHECK FAILED (${label}):\n - ${problems.join('\n - ')}`);
  console.error('Sample output:', JSON.stringify(profile.samples, null, 1).slice(0, 1500));
  process.exit(1);
}
console.log(`Anonymising OK via ${label}: ${Object.keys(profile.fields).length} fields, ${samples.length} example objects across ${types.length} types${expectReal ? ' (real values, as requested)' : ', no real values found'}.`);
console.log(JSON.stringify(profile.samples[types[0]][0], null, 1));
