'use strict';
// Starts and stops the local OpenSearch + OSD pair in Docker, one version at a time.
const { execFileSync } = require('child_process');
const path = require('path');
const { HARNESS_ROOT } = require('./config');
const log = require('./log');

const OS_URL = process.env.OS_URL || `http://localhost:${process.env.OS_PORT || 9200}`;
const OSD_URL = process.env.OSD_URL || `http://localhost:${process.env.OSD_PORT || 5601}`;
const COMPOSE = path.join(HARNESS_ROOT, 'docker', 'compose.yml');

function compose(args, version) {
  execFileSync('docker', ['compose', '-f', COMPOSE, ...args], {
    stdio: 'inherit',
    env: { ...process.env, OSD_VERSION: version || process.env.OSD_VERSION || '0.0.0' }
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function osdStatus() {
  try {
    const res = await fetch(`${OSD_URL}/api/status`, { headers: { 'osd-xsrf': 'true' } });
    if (!res.ok) return null;
    const body = await res.json();
    const overall = (body.status && body.status.overall) || {};
    const ready = overall.state === 'green' || overall.level === 'available';
    return { version: body.version && body.version.number, ready };
  } catch (e) {
    return null;
  }
}

async function waitReady(version, timeoutMs = 6 * 60 * 1000) {
  const start = Date.now();
  let dots = 0;
  process.stdout.write('  Waiting for OpenSearch Dashboards to be ready');
  while (Date.now() - start < timeoutMs) {
    const s = await osdStatus();
    if (s && s.ready && (!version || s.version === version)) {
      process.stdout.write(' ready.\n');
      return s;
    }
    if (++dots % 6 === 0) process.stdout.write('.');
    await sleep(2500);
  }
  process.stdout.write('\n');
  throw new Error(`OSD ${version || ''} did not become ready within ${Math.round(timeoutMs / 60000)} minutes. Try "harness logs".`);
}

async function up(version) {
  const current = await osdStatus();
  if (current && current.version === version && current.ready) {
    log.ok(`OSD ${version} is already running at ${OSD_URL}`);
    return;
  }
  if (current) {
    log.info(`Stopping OSD ${current.version} first (only one version runs at a time).`);
    compose(['down', '--volumes', '--remove-orphans']);
  }
  log.title(`Starting OpenSearch + OSD ${version}`);
  compose(['pull', '--quiet'], version);
  compose(['up', '-d', '--wait'], version);
  await waitReady(version);
  log.ok(`OSD ${version} is running at ${OSD_URL} (OpenSearch at ${OS_URL})`);
}

function down() {
  compose(['down', '--volumes', '--remove-orphans']);
  log.ok('Stopped.');
}

function logs() {
  compose(['logs', '--tail', '200']);
}

module.exports = { up, down, logs, osdStatus, waitReady, OS_URL, OSD_URL };
