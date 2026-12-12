from __future__ import annotations

import logging
import time
from dataclasses import asdict
from functools import cached_property
from pathlib import Path

from .analysis import (
    Point,
    config_diff,
    diagnose_run,
    lttb,
    markdown_brief,
    primary_key,
    stats,
    worst,
)
from .cache import DEADLINE, Cache, parallel, trace
from .cloud_client import CloudClient, scalar_metric_keys
from .local_reader import detail, local_media, local_runs, sample_link
from .models import Run, Sample, clean, integer, obj, run_state
from .settings import (
    Scope,
    Settings,
    SwanLabError,
    allowed_roots,
    credentials,
    identity_for,
    load_settings,
    public_scope,
    public_settings,
    remember_public,
    source_name,
)

LOG = logging.getLogger(__name__)

COLORS = (
    "#7157ed",
    "#159c88",
    "#df6e39",
    "#d34283",
    "#2684e5",
    "#909b2c",
    "#9570ab",
    "#596d91",
)


class Service:
    def __init__(self, scope: Scope, settings: Settings):
        self.scope = scope
        self.settings = settings
        self.key, self.key_source = credentials(settings, scope)

        self._details = {}
        self.identity = identity_for(settings, self.key)
        self.namespace = (*public_scope(scope), *self.identity)

    @classmethod
    def open(cls, scope):
        return cls.from_settings(scope, load_settings(scope))

    @classmethod
    def from_settings(cls, scope: Scope, settings: Settings) -> Service:
        service = cls(scope, settings)
        remember_public(scope, settings, service.key, service.key_source, service.identity)
        return service

    @cached_property
    def local(self) -> tuple[Run, ...]:
        return local_runs(
            allowed_roots(self.settings, self.scope), self.namespace, light=True
        )

    def cloud(self) -> CloudClient:
        return CloudClient(self.identity, self.key, self.scope.scope_key, None)

    def json(self, value: dict) -> dict:
        return obj(clean(value, (self.key,)))

    def source(self, source: str) -> str:
        return self.settings.default_source if source == "auto" else source_name(source)

    def projects(self, source: str) -> list[dict]:
        if source == "cloud":
            with self.cloud() as cloud:
                return cloud.projects()
        if source != "auto":
            source_name(source)
        roots = allowed_roots(self.settings, self.scope)
        projects = list(
            _PROJECTS.get(
                (self.namespace, "local", roots),
                2.5,
                self._local_projects,
            )
        )
        if source == "auto" and self.key:
            try:
                with self.cloud() as cloud:
                    projects.extend(cloud.projects())
            except SwanLabError as exc:
                LOG.warning(
                    "Could not list SwanLab cloud projects (status %s)", exc.status
                )
        return projects

    def _hydrate(self, descriptor, roots):
        if descriptor.directory not in self._details:
            self._details[descriptor.directory] = detail(
                descriptor, roots, self.namespace
            )
        return self._details[descriptor.directory]

    def _local_projects(self):
        groups: dict[str, list[Run]] = {}
        for run in self.local:
            groups.setdefault(run.project, []).append(run)
        return [
            {
                "id": project,
                "name": project,
                "source": "local",
                "path": _project_dir(runs[0]),
                "run_count": len(runs),
                "running_count": sum(run.state == "running" for run in runs),
                "alert_count": sum(_diagnostic(run)["level"] != "ok" for run in runs),
                "updated_at": max(run.updated_at for run in runs),
            }
            for project, runs in groups.items()
        ]

    def local_run(self, project: str, run_id: str) -> Run:
        run = next(
            (
                run
                for run in self.local
                if run.project == project and run.run_id == run_id
            ),
            None,
        )
        if run is None:
            raise SwanLabError("Local SwanLab run not found", 404)
        return self._hydrate(run, allowed_roots(self.settings, self.scope))

    def runs(
        self, source: str, project: str, limit: int, overview: bool = False
    ) -> tuple[Run, ...]:
        if self.source(source) == "local":
            return tuple(run for run in self.local if run.project == project)[:limit]
        with self.cloud() as cloud:
            project_id, rows = cloud.run_refs(project, limit)
            chunks = (rows[i : i + 10] for i in range(0, len(rows), 10))
            summaries = {
                rid: summary
                for batch in parallel(lambda c: cloud.summaries(project_id, c), chunks)
                for rid, summary in batch.items()
            }
            described = [
                (row, obj(summaries.get(cloud.run_id(row))) or obj(row.get("summary")))
                for row in rows
                if cloud.run_id(row)
            ]
            pairs = []
            for row, summary in described:
                if overview:
                    key = primary_key(scalar_metric_keys(summary))
                elif (
                    summary
                    and run_state(row.get("state", row.get("status"))) == "running"
                    and not (row.get("finishedAt") or row.get("finished_at"))
                ):
                    # A slow-logging loss curve is not necessarily the latest heartbeat.
                    key = max(
                        summary,
                        key=lambda k: (
                            -1
                            if (step := integer(obj(summary[k]).get("step"))) is None
                            else step
                        ),
                    )
                else:
                    continue
                if key:
                    pairs.append((row, key))
            primary = cloud.batch_primary_series(
                project_id, pairs, num=120 if overview else 2
            )
            return tuple(
                cloud.to_run(
                    project,
                    row,
                    summary,
                    dict.fromkeys(scalar_metric_keys(summary), ())
                    | primary.get(cloud.run_id(row), {}),
                    {},
                )
                for row, summary in described
            )

    def full_runs(self, source: str, project: str, limit: int) -> tuple[Run, ...]:
        runs = self.runs(source, project, limit)
        if self.source(source) == "local":
            roots = allowed_roots(self.settings, self.scope)
            return tuple(self._hydrate(run, roots) for run in runs)
        return runs

    def selected_runs(
        self,
        source: str,
        project: str,
        run_ids: list[str],
        read_series: bool = True,
        read_keys: bool = True,
    ) -> list[Run]:
        if not project or not run_ids:
            raise SwanLabError("Project and at least one run are required")
        ids = list(dict.fromkeys(run_ids))
        if self.source(source) == "local":
            return [self.local_run(project, run_id) for run_id in ids]
        with self.cloud() as cloud:
            path, project_id = cloud.project(project)
            rows = [cloud.run_at(path, run_id) for run_id in ids]
            summaries = cloud.summaries(project_id, rows) if read_keys else {}
            return [
                _cloud_run(
                    cloud,
                    project,
                    project_id,
                    row,
                    obj(summaries.get(cloud.run_id(row))),
                    read_series,
                )
                if read_keys
                else cloud.to_run(project, row, {}, {}, {})
                for row in rows
            ]

    def compare(
        self,
        source: str,
        project: str,
        run_ids: list[str],
        keys: list[str] | None,
        max_points: int,
        x_axis: str,
    ) -> dict:
        if self.source(source) == "local":
            return comparison(
                self.selected_runs(source, project, run_ids), keys, max_points, x_axis
            )
        token = DEADLINE.set(DEADLINE.get() or time.monotonic() + 12)
        try:
            with self.cloud() as cloud:
                path, pid = parallel(cloud.project, [project])[0]
                rows = parallel(
                    lambda rid: cloud.run_at(path, rid), dict.fromkeys(run_ids)
                )
                scalar, media, summaries = parallel(
                    lambda kind: (
                        cloud.summaries(pid, rows)
                        if kind == "summaries"
                        else cloud.inventory(pid, rows, kind)
                    ),
                    ["scalar", "media", "summaries"],
                )
                summaries = {
                    cloud.run_id(r): obj(r.get("summary"))
                    | obj(summaries.get(cloud.run_id(r)))
                    for r in rows
                }
                scalar = scalar_metric_keys(set(scalar).union(*summaries.values()))
                wanted = (
                    [k for k in dict.fromkeys(keys) if k in scalar]
                    if keys is not None
                    else _default_keys(scalar)
                )
                series = cloud.batch_primary_series(
                    pid, [(r, k) for r in rows for k in wanted], num=1500
                )
                runs = [
                    cloud.to_run(
                        project,
                        r,
                        summaries[cloud.run_id(r)],
                        dict.fromkeys(scalar, ()) | series.get(cloud.run_id(r), {}),
                        {k: {} for k in media},
                    )
                    for r in rows
                ]
                return comparison(runs, wanted, max_points, x_axis)
        finally:
            DEADLINE.reset(token)

    def samples(
        self, source: str, project: str, run_id: str, key: str, step: int | None
    ) -> dict:
        if self.source(source) == "cloud":
            with self.cloud() as cloud:
                project_id, row = cloud.run_ref(project, run_id)
                available, selected, items = cloud.samples(project_id, row, key, step)
            return {
                "run_id": run_id,
                "key": key,
                "available_steps": available,
                "step": selected,
                "items": [asdict(item) for item in items],
            }
        run = self.local_run(project, run_id)
        by_step = run.media.get(key, {})
        available = sorted(by_step)
        selected = None
        if available:
            selected = (
                available[-1]
                if step is None
                else min(available, key=lambda s: abs(s - step))
            )
        items = (
            [_local_sample_json(run, item) for item in by_step[selected]]
            if selected is not None
            else []
        )
        return {
            "run_id": run_id,
            "key": key,
            "available_steps": available,
            "step": selected,
            "items": items,
        }

    def logs(
        self, source: str, project: str, run_id: str, level: str, tail: int
    ) -> dict:
        if self.source(source) == "cloud":
            with self.cloud() as cloud:
                project_id, row = cloud.run_ref(project, run_id)
                total, lines = cloud.logs(project_id, row, level, tail)
        else:
            run = self.local_run(project, run_id)
            errors = level == "ERROR"
            total = run.log_counts[int(errors)]
            lines = (run.log_errors if errors else run.logs)[-tail:]
        return {
            "logState": "empty" if not total else "ready",
            "run_id": run_id,
            "total_lines": total,
            "lines": [asdict(line) for line in lines],
        }

    def public(self):
        return self.json(
            public_settings(
                self.settings,
                self.key,
                self.key_source,
                self.cloud().cached_username() if self.key else "",
            )
        )

    def state(self, username: str = "") -> dict:
        if not username and self.key:
            with self.cloud() as cloud:
                username = cloud.cached_username()
        source = self.settings.active_source
        if (
            source == "local"
            and self.settings.default_source == "local"
            and self.key
            and not self.local
        ):
            source = "cloud"
        overview = self.overview(source)
        if not username and self.key and source == "cloud":
            with self.cloud() as cloud:
                username = cloud.cached_username()
        return self.json(
            {
                "settings": public_settings(
                    self.settings, self.key, self.key_source, username
                ),
                "overview": overview,
            }
        )

    def overview(self, source: str) -> dict:
        started = time.monotonic()
        if source == "cloud" and not self.key:
            return empty_overview(
                "Set a SwanLab API key to view cloud experiments.", "warn"
            )
        try:
            projects = self.projects(source)
            selected = next(
                (p for p in projects if p["id"] == self.settings.active_project), None
            )
            if source == "local":
                roots = allowed_roots(self.settings, self.scope)
                all_runs = tuple(
                    run for run in self.local if not selected or run.project == selected["id"]
                )
                latest = sorted(all_runs, key=lambda r: r.updated_at, reverse=True)[:12]
                sampled = [self._hydrate(run, roots) for run in latest]
            else:
                subset = [selected] if selected else projects[:3]
                all_runs = tuple(
                    run
                    for p in subset
                    for run in self.runs(source, p["id"], 5, overview=True)
                )
                sampled = sorted(all_runs, key=lambda r: r.updated_at, reverse=True)
                for p in subset:
                    relevant = [run for run in all_runs if run.project == p["id"]]
                    p["alert_count"] = max(
                        p["alert_count"],
                        sum(_diagnostic(run)["level"] != "ok" for run in relevant),
                    )
        except SwanLabError:
            trace("overview", "overview", started, outcome="degraded")
            raise
        recent = [_recent(run, source) for run in sampled[:12]]
        running = sum(p["running_count"] for p in ([selected] if selected else projects))
        crashed = sum(run.state == "crashed" for run in all_runs)
        level = worst(_diagnostic(run)["level"] for run in sampled)
        if not all_runs and not running:
            headline = "No SwanLab runs found."
        elif source == "cloud":
            headline = f"{running} running · {crashed} crashed in {len(sampled)} recent runs"
        else:
            headline = f"{running} running · {crashed} crashed"
        return {
            "projects": projects,
            "recent_runs": recent,
            "status_summary": {
                "running_count": running,
                "crashed_count": crashed if source == "local" else None,
                "recent_crashed_count": sum(r.state == "crashed" for r in sampled),
                "recent_sample_size": len(sampled),
                "alert_level": level,
                "headline": headline,
            },
        }


def _local_sample_json(run: Run, item: Sample) -> dict:
    data = asdict(item)
    if not item.local_path or run.directory is None:
        return data | {"local_path": "", "url": ""}

    directory = run.directory
    path = Path(item.local_path)
    try:
        rel = path.resolve().relative_to(directory) if path.is_absolute() else path
        path = local_media(run, rel.as_posix())
    except (OSError, RuntimeError, ValueError, SwanLabError):
        LOG.warning(
            "Local SwanLab sample moved or is outside the allowed media directory"
        )
        return data | {"local_path": "", "url": ""}
    return data | {
        "local_path": str(path),
        "url": sample_link(run, path.relative_to(directory).as_posix()),
    }


def _project_dir(run: Run) -> str:
    return str(run.directory.parent) if run.directory is not None else ""


def _cloud_run(
    cloud: CloudClient,
    project: str,
    project_id: str,
    row: dict,
    summary: dict,
    read_series: bool,
) -> Run:
    scalar = scalar_metric_keys(
        set(cloud.keys(project_id, row, "scalar")) | set(summary)
    )
    media = cloud.keys(project_id, row, "media")
    series: dict[str, tuple[Point, ...]] = {key: () for key in scalar}
    if read_series:
        series.update(cloud.series(project_id, row, scalar))
    elif key := primary_key(scalar):
        series.update(
            cloud.batch_primary_series(project_id, [(row, key)]).get(
                cloud.run_id(row), {}
            )
        )
    return cloud.to_run(project, row, summary, series, {key: {} for key in media})


_DERIVED = Cache(512)
_PROJECTS = Cache(128)


def _derived(run, suffix, compute):
    return (
        _DERIVED.get((run.signature, *suffix), 30, compute)
        if run.signature
        else compute()
    )


def _diagnostic(run: Run) -> dict:
    return _derived(
        run, ("diagnostic", run.state), lambda: diagnose_run(run.state, run.series)
    )


def _recent(run: Run, source: str) -> dict:
    diag = _diagnostic(run)
    key = primary_key(run.series)
    points = run.series.get(key, ())
    return {
        "run_id": run.run_id,
        "name": run.name,
        "project": run.project,
        "source": source,
        "state": run.state,
        "latest_step": run.latest_step,
        "primary_metric_key": key,
        "primary_metric_latest": points[-1].json()["value"] if points else None,
        "sparkline": _derived(
            run,
            ("sparkline", key, 36),
            lambda: [
                p.value
                for p in lttb(
                    tuple(p for p in points if p.json()["value"] is not None), 36
                )
            ],
        ),
        "alert_level": diag["level"],
        "alert_summary": diag["findings"][0]["detail"] if diag["findings"] else "",
    }


def empty_overview(headline: str = "No SwanLab runs found.", level: str = "ok") -> dict:
    return {
        "projects": [],
        "recent_runs": [],
        "status_summary": {
            "running_count": 0,
            "crashed_count": 0,
            "recent_crashed_count": 0,
            "recent_sample_size": 0,
            "alert_level": level,
            "headline": headline,
        },
    }


def _duration(run):
    from .models import timestamp

    start, end = timestamp(run.created_at), timestamp(run.finished_at or run.updated_at)
    return max(0, end - start) if start is not None and end is not None else None


def run_list_json(run: Run) -> dict:
    diag = _diagnostic(run)
    return {
        "id": run.run_id,
        "source": "local" if run.directory else "cloud",
        "project": run.project,
        "duration": _duration(run),
        "run_id": run.run_id,
        "name": run.name,
        "state": run.state,
        "created_at": run.created_at,
        "finished_at": run.finished_at,
        "updated_at": run.updated_at,
        "latest_step": run.latest_step,
        "alert_level": diag["level"],
        "alert_reasons": [finding["detail"] for finding in diag["findings"]],
    }


def run_json(run: Run) -> dict:
    return run_list_json(run) | {
        "createdAt": run.created_at,
        "finishedAt": run.finished_at,
        "config": run.config,
        "metadata": run.metadata,
        "summary": run.summary,
        "media_keys": sorted(run.media),
        "scalar_keys": sorted(run.series),
    }


def _default_keys(keys: list[str]) -> list[str]:
    lead = primary_key(keys)
    return sorted(keys, key=lambda k: (k != lead, k))[:4]


def comparison(
    runs: list[Run], keys: list[str] | None, max_points: int, x_axis: str
) -> dict:
    available_scalar = sorted({key for run in runs for key in run.series})
    available_media = sorted({key for run in runs for key in run.media})
    selected = (
        list(dict.fromkeys(key for key in keys if key in available_scalar))
        if keys is not None
        else _default_keys(available_scalar)
    )
    diagnostics = {run.run_id: _diagnostic(run) for run in runs}
    config = config_diff({run.run_id: run.config for run in runs})
    curves = {
        key: {
            run.run_id: _derived(
                run,
                ("curve", key, max_points, x_axis),
                lambda run=run, key=key: {
                    "points": [
                        p.json() for p in lttb(run.series[key], max_points, x_axis)
                    ],
                    "stats": stats(run.series[key]),
                },
            )
            for run in runs
            if run.series.get(key)
        }
        for key in selected
    }
    colors = [
        {
            "run_id": run.run_id,
            "name": run.name,
            "state": run.state,
            "summary": run.summary,
            "color": COLORS[i % len(COLORS)],
        }
        for i, run in enumerate(runs)
    ]
    return {
        "runs": colors,
        "available_scalar_keys": available_scalar,
        "available_media_keys": available_media,
        "selected_keys": selected,
        "curves": curves,
        "config_diff": config,
        "diagnostics": diagnostics,
        "markdown_brief": markdown_brief(
            colors, diagnostics, len(config["changed_keys"])
        ),
    }
