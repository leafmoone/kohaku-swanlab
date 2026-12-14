# kohaku-swanlab

A read-only SwanLab Studio for KohakuTerrarium 2.2.x. View recent runs from the status bar, compare scalar curves and nested hyperparameters, browse samples by training step, and inspect training logs and diagnostic findings. The UI does not add anything to the agent prompt.

## Setup

Install this repository as a KohakuTerrarium package, then open **SwanLab** in settings. No SwanLab daemon or Python SDK is needed for local data. The extension never creates, deletes, or modifies projects, runs, sample files, or training processes.

- **Local:** The server's `./swanlog` is scanned by default. Add local roots for other log directories or standalone run directories. Supported layouts include SwanLab `:SWL` backup logs, classic dashboard `runs.swanlog` SQLite indexes with per-run metric logs, and generic training runs with `metrics.jsonl`, `config.yaml` or `config.json`, `train.log`, and `samples/step-*/`. JSONL examples: `{"step":1000,"train/loss":0.27}` or `{"step":1000,"metrics":{"train/loss":0.27}}`. Put sample files under `samples/step-001000/` to browse them at step 1000. Relative roots are resolved from the server's working directory in the UI and, in single-user mode, from the creature's working directory for agent tools.
- **Cloud:** Set a SwanLab API key and test the connection. The default API is `https://api.swanlab.cn`. For a self-hosted deployment, enter its API and web origins. Use HTTPS unless accessing a trusted development deployment. Single-user hosts can also use `SWANLAB_API_KEY` for the default cloud origin or a host-specific entry in `.netrc` (`_netrc` on Windows).
- **Multi-user:** Sign in with KT to use the extension. Preferences and saved credentials are per account; the server's environment and netrc credentials are not shared. The default `./swanlog` is server-shared. Only administrators may configure other origins or roots outside that tree. Settings are saved atomically with owner-only file permissions on POSIX; on Windows, protect the KT profile directory with its user ACL.

Loss spikes, plateaus, overfitting and nonfinite values are heuristic findings, not proof of model failure. Local overview cards hydrate the newest 12 runs while reporting full project running/crashed totals and detecting stale running runs via metric heartbeats; cloud overview reports the server-side `running_count` separately from recent-sample crash counts (`recent_crashed_count` / `recent_sample_size`, with `crashed_count: null`). Studio opens with zero runs selected (comparing up to 6 runs at a time) and supports exporting compared curves as UTF-8 CSV. Local comparison stats are calculated before downsampling; cloud stats and diagnostics reflect the upstream sample available to this extension. Cloud sample links are temporary.

## Optional agent plugin

Enable `swanlab` only for creatures that need experiment data. It contributes exactly two read-only tools:

| Tool | Actions |
| --- | --- |
| `swanlab_query` | `projects`, `runs`, `run_detail`, `compare_configs`, `tail_logs` |
| `swanlab_metrics` | `series_keys`, `curves`, `diagnose`, `samples` |

Load full usage on demand with `info("swanlab:query")` and `info("swanlab:metrics")`.

## REST API

KT mounts the read-only API under `/api/ext/kohaku-swanlab`: `GET /projects`, `GET /runs`, `GET /compare`, `POST /compare`, `POST /compare/export.csv`, `GET /samples`, `GET /local-media`, and `GET /logs`. The POST comparison and CSV export routes perform no writes. Local media is served only from an authorized run's sample or media directories and supports byte ranges. In the sample endpoint, omitting `step` selects the newest available step for that key.

MIT license.
