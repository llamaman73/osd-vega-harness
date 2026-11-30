# OSD Vega test harness

A reusable way to test **Vega and Vega-Lite visualisations for OpenSearch Dashboards (OSD)**
before they go anywhere near a real dashboard, across several OSD versions at once
(1.3.15, 3.6.0, and 3.8.0 onwards, picked up automatically as new versions come out).

It uses only free tools: GitHub, GitHub Codespaces (a computer in your browser),
GitHub Actions (automatic test runs) and Docker (throwaway copies of OpenSearch).
Nothing needs installing on your own laptop.

---

## What it checks

The harness tests a spec in three steps, fastest first.

| Step | Command | Time | What it catches |
|---|---|---|---|
| **1. Read the spec** | `harness check` | seconds | Broken HJSON/JSON; Vega-Lite v5 features used on OSD 1.x (which only has v4); OSD query mistakes - `%context%` combined with `query`, `%timefield%` without `%context%`, a `format.property` pointing at an aggregation that does not exist, aggregations without `size: 0`, missing `index`, `size` over 10,000; Vega-Lite syntax in a Vega spec and vice versa |
| **2. Draw it offline** | `harness check` | seconds | The spec is drawn with your saved sample data **and four kinds of awkward data**, using the exact Vega library versions each OSD release ships. Catches `Infinite extent`, unknown signals/scales/functions, `NaN` positions, charts that draw nothing |
| **3. Run it in real OSD** | `harness live <version>` | minutes | Starts that OSD version, loads synthetic data, puts the spec in a dashboard panel, opens it in an invisible browser at **1920x1200 at 125%**, captures any OSD/Vega error banners, takes a screenshot and compares it with the last approved one |

The awkward data (the "edge cases") is generated automatically from your sample data:

| Edge case | What it simulates |
|---|---|
| `sample` | Your sample data exactly as saved |
| `empty` | The query returns nothing (filters exclude everything) |
| `single` | Only one result |
| `sparse` | Every other row has missing fields or `null` values |
| `many` | Three times as many results and categories (label overlap, legend overflow) |

You can add your own cases too: put extra responses in `fixtures/<spec>/<case-name>/`.

Each run produces an **HTML report** with a picture of every spec in every edge case and on every
version family, plus the reasons for any failures.

---

## Getting started (about 15 minutes, once)

### 1. Put the harness on GitHub

The harness should be a **public** repository called `osd-vega-harness` on the `llamaman73`
account. Public means other projects (and Codespaces) can fetch it without extra passwords,
and GitHub Actions runs are free. It contains no customer data.

- Either connect GitHub to Claude (claude.ai > Settings > Connectors > GitHub) and ask Claude to push it,
- or on github.com: **New repository** > name `osd-vega-harness` > Public > Create, then
  **Add file > Upload files** and drag in the contents of the zip.

Then, once, on the repo page: **Settings > Actions > General > Workflow permissions** >
tick **Allow GitHub Actions to create and approve pull requests** > Save.
(This lets the weekly version check propose new OSD versions to you.)

### 2. Open it in Codespaces

On the repo page: **Code > Codespaces > Create codespace on main**. The first start takes a few
minutes while it installs everything. You get VS Code in the browser with a terminal at the bottom.

### 3. Try the demo

```bash
harness check --project examples/demo
```

To see the report, run `harness serve --project examples/demo` and open port **8080** from the **Ports** tab
(Ctrl+C stops it). The report shows every spec drawn in every edge case.

Then try it in a real OSD:

```bash
harness live 3.6.0 --project examples/demo
```

The first time takes a few minutes (it downloads OpenSearch). While it is running, the **Ports** tab
offers a link to port **5601**: that is a full OSD 3.6.0, with Dev Tools, where you can look at the
`[harness]` dashboards yourself. Then:

```bash
harness approve 3.6.0 --project examples/demo   # accept the screenshots taken in this Codespace
harness down                                    # stop OpenSearch
```

Screenshots taken in a Codespace and in GitHub Actions differ slightly (different fonts), so each keeps
its own approved set: `baselines/local/<version>` and `baselines/ci/<version>`. To approve the
GitHub Actions set, go to **Actions > Harness self-test** (or **Test dashboards** in a project) >
**Run workflow**, tick **approve**, and run. It tests every version and saves the screenshots for you.

---

## Using it for a dashboard project

Each dashboard project (EoL, Service Portfolio, Business Owner, ...) gets **its own repository**,
which only holds that project's specs and test data. The harness itself stays in one place, so
improvements reach every project automatically.

**Create the project:** on GitHub make a new empty repository (private is fine), open it in
Codespaces, and run:

```bash
git clone --depth 1 https://github.com/llamaman73/osd-vega-harness ~/.osd-vega-harness
~/.osd-vega-harness/bin/harness new .
git add . && git commit -m "Start from the OSD Vega harness template" && git push
```

Then rebuild the Codespace once (F1 > **Codespaces: Rebuild Container**). From then on, every time the
Codespace starts it fetches the latest harness and `harness` just works.

**Add a visualisation:**

1. Paste the spec into `specs/<name>.hjson`, exactly as it is in OSD.
2. Describe each index it queries, in `data/<index-name>/`:
   - `mapping.json`: in OSD Dev Tools run `GET <index>/_mapping` and paste the answer;
   - `values.json` (optional): realistic values for text fields, e.g. `{"criticality": ["High","Medium","Low"]}`;
   - then `harness generate <index-name> --count 300` writes fake but realistic `docs.ndjson`.
   Use a real index name (e.g. `technology_index_v1`) that matches the pattern in your spec (`technology_index*`).
3. `harness up 3.6.0`, then `harness capture`: this runs each spec's query and saves the answers as
   offline sample data in `fixtures/`.
4. `harness check`: fix anything red, then look at the report (`harness serve`).
5. `harness live 3.6.0`, then `harness approve 3.6.0` once the screenshots look right.
   For the automatic GitHub runs, approve once from **Actions > Test dashboards > Run workflow > approve**.
6. Commit and push. GitHub Actions then reruns everything, on every version, on every change,
   and every week, and the results appear under the repo's **Actions** tab (reports and screenshots
   are attached to each run as downloadable "artifacts").

**Describing a real index** (so the synthetic data matches it):

- *With Dev Tools:* `harness devtools "<index>"` prints requests to paste into Dev Tools
  (a ready-made copy is in `tools/devtools-profile.txt`).
- *Without Dev Tools:* run `tools/Get-OsdIndexProfile.ps1` in PowerShell on a machine that can reach
  OSD or OpenSearch. It sends the same request, and saves the answer to a text file:

  ```powershell
  .\Get-OsdIndexProfile.ps1 -Index 'dashboard-24-24' -DashboardsUrl 'https://<your OSD address>' -Cookie '<copied from your browser>'
  ```

  Run `Get-Help .\Get-OsdIndexProfile.ps1 -Full` for every option (password sign-in, straight to
  OpenSearch, structure only with `-MaxValues 0 -Samples 0`).
- Either way, `harness import-profile <index> --file <saved answer>` then `harness generate <index>`.

**Per-spec settings** go in `harness.config.json` under `overrides`, for example:

```json
"overrides": {
  "capability-heatmap": { "panel": { "w": 24, "h": 20 }, "skipVersions": ["1.3.15"] },
  "cost-projection":    { "edgeCases": ["sample", "empty"], "allowWarnings": ["Dropping"] }
}
```

`panel` is the dashboard panel size in OSD grid units (48 units = full width, 1 unit high is about 20 px).

---

## OSD versions

`versions.json` lists the versions the harness knows about:

- **pinned**: always tested: `1.3.15`, `3.6.0`;
- **tracked**: maintained automatically: the latest patch of each release from `3.8.0` upwards,
  keeping the newest three. Every Monday a GitHub job checks Docker Hub; if a new OSD version is out,
  it opens a pull request adding it and runs the demo against it. Merge the pull request and every
  project picks the new version up on its next run (dashboard projects also rerun weekly by themselves).

A project chooses its versions in `harness.config.json`, e.g. `"osdVersions": ["pinned", "tracked"]`,
`["3.6.0", "latest"]`, or explicit numbers. `harness versions` shows what a project will test.

Which charting library each OSD line uses is also in `versions.json` (`families`):
OSD 1.x ships Vega 5 with **Vega-Lite 4.17**; OSD 2.5+ and 3.x ship Vega 5 with **Vega-Lite 5**.
So a spec that declares `vega-lite/v5.json` is flagged on 1.3.15. To work everywhere, declare
`vega-lite/v4.json` and avoid v5-only features (the demo's `software-at-risk` spec does this).

---

## Where it runs and what it costs

| Place | Good for | Cost |
|---|---|---|
| GitHub Codespaces | Day-to-day building and debugging | Free personal allowance: 120 core-hours a month, i.e. about 60 hours on the standard 2-core machine. A Codespace stops itself after 30 idle minutes; stop it yourself when done (github.com/codespaces). The allowance is for personal accounts, not organisation accounts. |
| GitHub Actions | Automatic runs of every version on every change | Free for public repositories; private ones have a monthly allowance. |
| Any computer with Docker | If Codespaces is not an option | Free (Docker Desktop has licence conditions for larger companies; Podman or Rancher Desktop are free alternatives). Needs Node.js 20+. |

One OSD version runs at a time in a Codespace (each needs about 2-3 GB of memory). In GitHub Actions
all versions run side by side.

---

## Keep real data out

Never commit real customer data (audit logs, contracts, people's names) to a public repository.
Use `harness generate` for synthetic data. If a project must hold anything sensitive, make
**that project's** repository private; the harness repository can stay public.

---

## Honest limits

- **Your hosted platform is not identical.** Horizzon (or any hosted OSD) may add plugins, security,
  Workspaces or custom settings that a plain OSD does not have. The harness should catch the large
  majority of problems before you upload, but a final look on the real platform is still wise.
- **Screenshots compare like with like.** Codespaces and GitHub Actions render fonts slightly
  differently, so each keeps its own approved screenshots (`baselines/local` and `baselines/ci`).
- **Offline drawing uses current Vega 5.** Older OSD lines bundle older Vega, which lacks some
  functions (OSD 1.x has no `pluck()`, for example). Known gaps are listed in `versions.json`
  (`missingFunctions`) and flagged by `harness check`; anything new is caught by the live test, and
  can then be added to that list so the fast check catches it next time.
- **Offline drawing is an approximation of OSD.** OSD-only functions (`kibanaAddFilter`,
  `opensearchDashboardsSetTimeFilter`, ...) are stubbed out offline, and map layers are skipped.
  Step 3 uses the real thing.

---

## Glossary

| Word | Meaning here |
|---|---|
| **Repository (repo)** | A project folder on GitHub, with full history of every change |
| **Codespace** | A Linux computer in the cloud that you use through your browser |
| **Container / Docker** | A sealed, throwaway copy of a program (here: OpenSearch and OSD) that starts the same way every time |
| **CI (GitHub Actions)** | GitHub running the tests automatically whenever something changes |
| **Fixture** | Saved sample data used for tests, here a saved OpenSearch query answer |
| **Edge case** | Unusual data that often breaks charts: empty, single, missing values, too many |
| **Baseline** | A screenshot you have approved as correct; later runs are compared against it |
| **Visual regression** | A chart that has started to look different from its baseline |
| **Headless browser** | A real web browser (Chromium) running without a window, driven by the harness |
| **Reusable workflow** | One GitHub Actions recipe, kept in this repo, that every project calls |
| **Pull request (PR)** | A proposed change waiting for you to review and merge |
| **Template** | The starting set of files for a new project (`templates/project`) |

---

## Command reference

```text
harness check                     Check every spec and draw it with sample data + edge cases
harness up <version>              Start OpenSearch + OSD <version>
harness live [version]            Test every spec in a real dashboard panel, with screenshots
harness approve <version>         Accept the latest screenshots as correct
harness all                       check, then live on every configured version
harness serve                     Show the reports in a browser (port 8080)
harness down | logs | status      Stop / show logs / show what is running
harness load                      Load data/<index>/ into the running OpenSearch
harness capture                   Save each spec's query answers as fixtures
harness generate <index>          Make synthetic documents from data/<index>/mapping.json
harness new <folder>              Start a new project from the template
harness versions                  Show the OSD versions a project tests
harness update-versions           Look for new OSD versions now

Options: --project <folder>   --versions 1.3.15,3.6.0   --only spec-a,spec-b   --count 300
```

## Layout of this repository

```text
bin/harness                  the command
src/                         the harness itself (spec.js: reading and lint checks; offline.js: drawing
                             and edge cases; live.js: real OSD + screenshots; opensearch.js: data)
docker/compose.yml           OpenSearch + OSD, version chosen at start-up
versions.json                known OSD versions (updated weekly by a GitHub job)
templates/project/           starting files for a new dashboard project
examples/demo/               a worked example with synthetic "software end of support" data
.github/workflows/           vega-tests.yml (used by every project), self-test, weekly version check
test/                        tests of the harness itself (npm test)
```
