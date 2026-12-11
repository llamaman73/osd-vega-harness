#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { loadProject, expandVersions, loadVersions, familyFor, HARNESS_ROOT } = require('./config');
const log = require('./log');

const HELP = `
OSD Vega test harness

Quick checks (no OpenSearch needed, takes seconds):
  harness check                     Check every spec and draw it with sample data + edge cases

Testing in a real OpenSearch Dashboards:
  harness up <version>              Start OpenSearch + OSD <version> (e.g. 3.6.0)
  harness live [version]            Put each spec on a dashboard, screenshot it, look for errors
  harness approve <version>         Accept the latest screenshots as the new "correct" pictures
  harness all                       check, then live on every version in harness.config.json
  harness down                      Stop OpenSearch + OSD
  harness logs                      Show OpenSearch / OSD logs (if it will not start)

Sample data:
  harness load                      Load data/<index>/ into the running OpenSearch
  harness capture                   Run each spec's query and save the answers as fixtures
  harness generate <index> [--count 200]   Make fake documents from data/<index>/mapping.json

Describing real indices (for OSD Dev Tools):
  harness devtools <index>          Print Dev Tools requests that profile an index (paste, run, copy result)
      [--values 25] [--samples 3] [--type-field objectType] [--keep-enums 12] [--real-values]
                                    common values per field / example objects per type / which field
                                    holds the type / keep fields with this few values / switch off
                                    anonymising (only where real values may be shared)
  harness devtools --spec <name>    Print Dev Tools requests that run a spec's own queries (for fixtures)
  harness import-profile <index> --file <pasted.txt>   Turn the pasted result into data/<index>/
  harness profile <index>           Profile an index in the local test OpenSearch
  harness powershell [--out f.ps1]  Write the PowerShell version (for when Dev Tools is not available)
                                    (devtools and profile take the same --values ... --real-values options)

Projects and versions:
  harness new <folder>              Start a new dashboard project from the template
  harness serve                     Show the reports in your browser (Codespaces: Ports tab, 8080)
  harness versions                  Show which OSD versions this project tests
  harness update-versions           Look on Docker Hub for new OSD releases

Options:
  --project <folder>                The project folder (default: current folder)
  --versions 1.3.15,3.6.0           Override the versions to use
  --only spec-a,spec-b              Only these specs
`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) args[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) args[k] = argv[++i];
      else args[k] = true;
    } else args._.push(a);
  }
  return args;
}

function profileOptions(args) {
  const o = {};
  if (args.values !== undefined) o.maxValues = Number(args.values);
  if (args.samples !== undefined) o.samplesPerType = Number(args.samples);
  if (typeof args['type-field'] === 'string') o.typeField = args['type-field'];
  if (args['keep-enums'] !== undefined) o.keepEnumsUpTo = Number(args['keep-enums']);
  if (args['real-values']) o.anonymise = false;
  return o;
}

const list = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'help';
  const project = () => loadProject(args.project);
  const only = list(args.only);

  switch (cmd) {
    case 'help': case '--help': case '-h':
      console.log(HELP); return 0;

    case 'check': {
      const { runCheck } = require('./check');
      const s = await runCheck(project(), { versions: list(args.versions), only });
      return s.totals.fail ? 1 : 0;
    }

    case 'up': {
      const v = args._[1];
      if (!v) throw new Error('Which version? e.g. harness up 3.6.0');
      await require('./stack').up(expandVersions([v])[0]);
      return 0;
    }
    case 'down': require('./stack').down(); return 0;
    case 'logs': require('./stack').logs(); return 0;
    case 'status': {
      const s = await require('./stack').osdStatus();
      console.log(s ? `OSD ${s.version} is ${s.ready ? 'ready' : 'starting'} at ${require('./stack').OSD_URL}` : 'OSD is not running.');
      return 0;
    }

    case 'load': await require('./opensearch').loadData(project()); return 0;
    case 'capture': await require('./opensearch').capture(project(), { only }); return 0;
    case 'generate': {
      if (!args._[1]) throw new Error('Which index? e.g. harness generate technology_index');
      require('./opensearch').generate(project(), args._[1], { count: Number(args.count || 200) });
      return 0;
    }

    case 'live': {
      const stack = require('./stack');
      let v = args._[1];
      if (v) { v = expandVersions([v])[0]; await stack.up(v); } else {
        const s = await stack.osdStatus();
        if (!s) throw new Error('OSD is not running. Use "harness live <version>" or "harness up <version>" first.');
        v = s.version;
      }
      const s = await require('./live').runLive(project(), v, { only, skipLoad: args['no-load'] === true });
      return s.totals.fail ? 1 : 0;
    }

    case 'approve': {
      if (!args._[1]) throw new Error('Which version? e.g. harness approve 3.6.0');
      require('./live').approve(project(), args._[1], { only });
      return 0;
    }

    case 'all': {
      const cfg = project();
      const versions = expandVersions(list(args.versions) || cfg.osdVersions);
      const { runCheck } = require('./check');
      const stack = require('./stack');
      let failed = (await runCheck(cfg, { versions, only })).totals.fail > 0;
      for (const v of versions) {
        await stack.up(v);
        const s = await require('./live').runLive(cfg, v, { only });
        if (s.totals.fail) failed = true;
      }
      stack.down();
      return failed ? 1 : 0;
    }

    case 'versions': {
      const all = loadVersions();
      let cfg = null; try { cfg = project(); } catch (e) { /* no project here */ }
      const vs = expandVersions(list(args.versions) || (cfg ? cfg.osdVersions : ['all']), all);
      log.title(cfg ? `Versions tested by "${cfg.name}"` : 'Versions known to the harness');
      for (const v of vs) log.ok(`${v}  (Vega-Lite ${familyFor(v, all).vegaLite}${all.pinned.includes(v) ? ', pinned' : ', tracked automatically'})`);
      log.info(`Automatic tracking: latest patch of each minor from ${all.trackFrom}, newest ${all.keepMinors}. Last checked: ${all.lastChecked || 'never'}.`);
      return 0;
    }

    case 'devtools': {
      const p = require('./profile');
      if (args.spec) { console.log(p.devtoolsSpecQueries(project(), args.spec)); return 0; }
      const index = args._[1];
      if (!index) throw new Error('Which index? e.g. harness devtools "technology_index*"');
      const text = p.devtoolsProfile(index, profileOptions(args));
      if (args.out) { fs.writeFileSync(args.out, text); log.ok(`Written to ${args.out}`); } else console.log(text);
      return 0;
    }
    case 'powershell': {
      const text = require('./powershell').buildPowerShell();
      if (args.out) { fs.writeFileSync(args.out, text); log.ok(`Written to ${args.out}`); } else process.stdout.write(text);
      return 0;
    }
    case 'profile': {
      if (!args._[1]) throw new Error('Which index? e.g. harness profile demo_software');
      let cfg = null; try { cfg = project(); } catch (e) { /* print only */ }
      const out = await require('./profile').runProfile(cfg, args._[1], { save: !!cfg, ...profileOptions(args) });
      if (!cfg || args.print) console.log(JSON.stringify(out, null, 2));
      return 0;
    }
    case 'import-profile': {
      if (!args._[1] || !args.file) throw new Error('Usage: harness import-profile <index> --file <pasted.txt>');
      require('./profile').importProfile(project(), args._[1], args.file);
      return 0;
    }

    case 'serve': {
      // Serves the reports folder so it can be opened from the Codespaces "Ports" tab.
      const http = require('http');
      const cfg = project();
      const root = cfg.abs('reportsDir');
      const port = Number(args.port || 8080);
      const types = { '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
      http.createServer((req, res) => {
        let p = decodeURIComponent(req.url.split('?')[0]);
        const file = path.join(root, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
        if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
        let target = file;
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
          if (fs.existsSync(path.join(target, 'index.html'))) target = path.join(target, 'index.html');
          else {
            const items = fs.readdirSync(target).map((f) => `<li><a href="${path.posix.join(p, f)}">${f}</a></li>`).join('');
            res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<h1>Reports</h1><ul>${items}</ul>`); return;
          }
        }
        if (!fs.existsSync(target)) { res.writeHead(404); res.end('Not found - run harness check or harness live first.'); return; }
        res.writeHead(200, { 'content-type': types[path.extname(target)] || 'application/octet-stream' });
        fs.createReadStream(target).pipe(res);
      }).listen(port, () => log.ok(`Reports at http://localhost:${port}/ (in Codespaces: Ports tab > ${port}). Ctrl+C to stop.`));
      return new Promise(() => {});
    }

    case 'matrix': {
      const cfg = project();
      console.log(JSON.stringify(expandVersions(list(args.versions) || cfg.osdVersions)));
      return 0;
    }

    case 'update-versions': {
      const r = await require('./versions-update').updateVersions();
      if (r.changed) log.ok(`Tracked versions now: ${r.tracked.join(', ')} (added ${r.added.join(', ') || 'none'}, removed ${r.removed.join(', ') || 'none'})`);
      else log.ok(`No new versions. Tracked: ${r.tracked.join(', ')}`);
      if (r.missingPinned.length) log.warn(`Pinned versions not found on Docker Hub: ${r.missingPinned.join(', ')}`);
      if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${r.changed}\nadded=${r.added.join(' ')}\ntracked=${r.tracked.join(' ')}\n`);
      }
      return 0;
    }

    case 'new': {
      const target = path.resolve(args._[1] || '.');
      const tpl = path.join(HARNESS_ROOT, 'templates', 'project');
      if (fs.existsSync(path.join(target, 'harness.config.json'))) throw new Error(`${target} already has a harness.config.json`);
      fs.cpSync(tpl, target, { recursive: true });
      const cfgFile = path.join(target, 'harness.config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      cfg.name = path.basename(target);
      fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n');
      log.ok(`New project created in ${target}. Put your specs in specs/ and run "harness check".`);
      return 0;
    }

    default:
      console.log(`Unknown command "${cmd}".`);
      console.log(HELP);
      return 2;
  }
}

main().then((code) => process.exit(code)).catch((e) => {
  log.fail(e.message);
  if (process.env.HARNESS_DEBUG) console.error(e);
  process.exit(1);
});
