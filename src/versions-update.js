'use strict';
// Looks on Docker Hub for new OpenSearch Dashboards releases and updates versions.json.
// Run weekly by .github/workflows/check-new-versions.yml; can also be run by hand.
const fs = require('fs');
const path = require('path');
const { HARNESS_ROOT, compareVersions, loadVersions } = require('./config');

async function tags(repo) {
  const out = new Set();
  let url = `https://hub.docker.com/v2/repositories/opensearchproject/${repo}/tags?page_size=100`;
  for (let page = 0; url && page < 30; page++) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Docker Hub returned ${res.status} for ${repo}`);
    const body = await res.json();
    for (const t of body.results || []) if (/^\d+\.\d+\.\d+$/.test(t.name)) out.add(t.name);
    url = body.next;
  }
  return out;
}

function pickTracked(available, trackFrom, keepMinors) {
  const eligible = [...available].filter((v) => compareVersions(v, trackFrom) >= 0).sort(compareVersions);
  const latestPerMinor = new Map();
  for (const v of eligible) latestPerMinor.set(v.split('.').slice(0, 2).join('.'), v);
  return [...latestPerMinor.values()].sort(compareVersions).slice(-keepMinors);
}

async function updateVersions({ write = true } = {}) {
  const versions = loadVersions();
  const [osd, os] = await Promise.all([tags('opensearch-dashboards'), tags('opensearch')]);
  const both = new Set([...osd].filter((v) => os.has(v)));
  const tracked = pickTracked(both, versions.trackFrom, versions.keepMinors || 3);
  const missingPinned = versions.pinned.filter((v) => !both.has(v));
  const changed = JSON.stringify(tracked) !== JSON.stringify(versions.tracked);
  const added = tracked.filter((v) => !versions.tracked.includes(v));
  const removed = versions.tracked.filter((v) => !tracked.includes(v));
  if (write && changed) {
    versions.tracked = tracked;
    versions.lastChecked = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(HARNESS_ROOT, 'versions.json'), JSON.stringify(versions, null, 2) + '\n');
  }
  return { changed, tracked, added, removed, missingPinned };
}

module.exports = { updateVersions, pickTracked };
