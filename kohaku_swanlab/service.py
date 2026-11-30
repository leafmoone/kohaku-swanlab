from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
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
from .cloud_client import CloudClient, scalar_metric_keys
from .local_reader import local_media, local_runs, sample_link
from .models import Run, Sample, clean, obj
from .settings import (
    Scope,
    Settings,
    SwanLabError,
    allowed_roots,
    credentials,
    public_settings,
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

    @cached_property
    def local(self) -> tuple[Run, ...]:
        return local_runs(allowed_roots(self.settings, self.scope))

    def cloud(self) -> CloudClient:
        return CloudClient(self.settings.api_host, self.key, self.scope.scope_key)

    def json(self, value):
        return clean(value, (self.key,))

    def source(self, source: str) -> str:
        return self.settings.default_source if source == "auto" else source_name(source)

    def projects(self, source: str) -> list[dict]:
        if source == "cloud":
            with self.cloud() as cloud:
                return cloud.projects()
        if source != "auto":
            source_name(source)
        groups: dict[str, list[Run]] = {}
        for run in self.local:
            groups.setdefault(run.project, []).append(run)
        projects = [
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
        if source == "auto" and self.key:
            try:
                with self.cloud() as cloud:
                    projects.extend(cloud.projects())
            except SwanLabError as exc:
                LOG.warning(
                    "Could not list SwanLab cloud projects (status %s)", exc.status
                )
        return projects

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
        return run

    def runs(
        self, source: str, project: str, limit: int, overview: bool = False
    ) -> tuple[Run, ...]:
        if self.source(source) == "local":
            return tuple(run for run in self.local if run.project == project)[:limit]
        with self.cloud() as cloud:
            project_id, rows = cloud.run_refs(project, limit)
            summaries = cloud.summaries(project_id, rows)
            keyed_rows = [(rid, row) for row in rows if (rid := cloud.run_id(row))]

            def describe(
                item: tuple[str, dict],
            ) -> tuple[str, dict, dict, list[str], list[str]]:
                rid, row = item
                if not overview and "profile" not in row:
                    row = row | cloud.run_at(cloud.project_path(project), rid)
                summary = obj(summaries.get(rid)) or obj(row.get("summary"))
                scalar = scalar_metric_keys(summary)
                media = []
                if not overview:
                    scalar = scalar_metric_keys(
                        set(scalar) | set(cloud.keys(project_id, row, "scalar"))
                    )
                    media = cloud.keys(project_id, row, "media")
                return rid, row, summary, scalar, media

            if overview or len(keyed_rows) <= 1:
                described = list(map(describe, keyed_rows))
            else:
                # The keys API merges multiple experiments into one inventory.
                # Keep per-run inventories without serializing their lookups.
                with ThreadPoolExecutor(max_workers=4) as workers:
                    described = list(workers.map(describe, keyed_rows))
            primary = cloud.batch_primary_series(
                project_id,
                [
                    (row, key)
                    for _, row, summary, scalar, _ in described
                    if (key := primary_key(scalar_metric_keys(summary) or scalar))
                ],
            )
            return tuple(
                cloud.to_run(
                    project,
                    row,
                    summary,
                    (dict.fromkeys(scalar, ()) if not overview else {})
                    | primary.get(rid, {}),
                    {key: {} for key in media},
                )
                for rid, row, summary, scalar, media in described
            )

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
        return comparison(
            self.selected_runs(source, project, run_ids), keys, max_points, x_axis
        )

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
            filtered = tuple(
                line for line in run.logs if level == "ALL" or line.level == level
            )
            total, lines = len(filtered), filtered[-tail:]
        return {
            "run_id": run_id,
            "total_lines": total,
            "lines": [asdict(line) for line in lines],
        }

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
                all_runs = tuple(
                    run
                    for run in self.local
                    if not selected or run.project == selected["id"]
                )
            else:
                subset = [selected] if selected else projects[:3]
                all_runs = tuple(
                    run
                    for p in subset
                    for run in self.runs(source, p["id"], 5, overview=True)
                )
                for p in subset:
                    relevant = [run for run in all_runs if run.project == p["id"]]
                    p["running_count"] = sum(run.state == "running" for run in relevant)
                    p["alert_count"] = max(
                        p["alert_count"],
                        sum(_diagnostic(run)["level"] != "ok" for run in relevant),
                    )
        except SwanLabError as exc:
            return empty_overview(str(exc), "warn")
        runs = sorted(all_runs, key=lambda run: run.updated_at, reverse=True)
        recent = [_recent(run, source) for run in runs[:12]]
        running = sum(run.state == "running" for run in runs)
        crashed = sum(run.state == "crashed" for run in runs)
        level = worst(_diagnostic(run)["level"] for run in runs)
        headline = (
            f"{running} running · {crashed} crashed"
            if runs
            else "No SwanLab runs found."
        )
        return {
            "projects": projects,
            "recent_runs": recent,
            "status_summary": {
                "running_count": running,
                "crashed_count": crashed,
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


def _diagnostic(run: Run) -> dict:
    return diagnose_run(run.state, run.series)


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
        "sparkline": [
            p.value
            for p in lttb(tuple(p for p in points if p.json()["value"] is not None), 36)
        ],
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
            "alert_level": level,
            "headline": headline,
        },
    }


def run_json(run: Run) -> dict:
    diag = _diagnostic(run)
    return {
        "run_id": run.run_id,
        "name": run.name,
        "state": run.state,
        "created_at": run.created_at,
        "finished_at": run.finished_at,
        "updated_at": run.updated_at,
        "latest_step": run.latest_step,
        "config": run.config,
        "metadata": run.metadata,
        "summary": run.summary,
        "media_keys": sorted(run.media),
        "scalar_keys": sorted(run.series),
        "alert_level": diag["level"],
        "alert_reasons": [finding["detail"] for finding in diag["findings"]],
    }


def comparison(
    runs: list[Run], keys: list[str] | None, max_points: int, x_axis: str
) -> dict:
    available_scalar = sorted({key for run in runs for key in run.series})
    available_media = sorted({key for run in runs for key in run.media})
    selected = (
        list(dict.fromkeys(key for key in keys if key in available_scalar))
        if keys is not None
        else sorted(
            available_scalar,
            key=lambda key: (key != primary_key(available_scalar), key),
        )[:6]
    )
    diagnostics = {run.run_id: _diagnostic(run) for run in runs}
    config = config_diff({run.run_id: run.config for run in runs})
    curves = {
        key: {
            run.run_id: {
                "points": [p.json() for p in lttb(run.series[key], max_points, x_axis)],
                "stats": stats(run.series[key]),
            }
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
