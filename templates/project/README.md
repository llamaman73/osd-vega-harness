# Dashboard project

Vega / Vega-Lite specs for OpenSearch Dashboards, tested with the shared
[OSD Vega harness](https://github.com/llamaman73/osd-vega-harness).

| Folder | What goes in it |
|---|---|
| `specs/` | One file per visualisation: the Vega spec exactly as pasted into OSD (`.hjson` or `.json`) |
| `fixtures/<spec>/<data>.json` | Saved OpenSearch answers for each query, used for fast offline checks (`harness capture` makes these) |
| `data/<index>/` | Synthetic test data: `mapping.json`, optional `values.json`, and `docs.ndjson` (`harness generate` makes these) |
| `baselines/<version>/` | Approved screenshots (`harness approve` makes these) |
| `harness.config.json` | Which OSD versions to test, screen size, panel size, edge cases |

Everyday use (in a Codespace terminal):

```bash
harness check                 # seconds: checks every spec, draws it with normal and awkward data
harness live 3.6.0            # minutes: tests in a real OSD 3.6.0 and takes screenshots
harness approve 3.6.0         # accept the screenshots as correct
```

Never put real customer data in this repository - use synthetic data in `data/`.
