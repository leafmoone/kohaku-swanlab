from __future__ import annotations

import json
import logging
import re
import sqlite3
import time
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path, PureWindowsPath
from urllib.parse import urlencode

import yaml

from . import swanlog
from .analysis import Point
from .models import (
    Log,
    Run,
    Sample,
    active_run_state,
    integer,
    iso,
    latest_point_timestamp,
    media_kind,
    number,
    obj,
    timestamp,
)
from .settings import SwanLabError

LOG = logging.getLogger(__name__)
_STEPS = re.compile(r"(?:^|[/_.-])(?:step|epoch)[-_]?(\d+)(?=$|[/_.-])", re.IGNORECASE)
_BAD_LOG = re.compile(r"\b(?:ERROR|FATAL|CRITICAL|Traceback)\b", re.IGNORECASE)
_LOG_TIME = re.compile(
    r"^\[?(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?)"
)
_CONFIG_NAMES = (
    "files/config.yaml",
    "files/config.json",
    "config.yaml",
    "config.yml",
    "config.json",
)
_META_NAMES = (
    "files/swanlab-metadata.json",
    "swanlab-metadata.json",
    "metadata.json",
    "run.json",
)
_MEDIA_DIRS = ("media", "samples", "files/media")


def confined(directory: Path, rel: str) -> Path | None:
    if (
        not rel
        or "\x00" in rel
        or "\\" in rel
        or ":" in rel
        or PureWindowsPath(rel).drive
    ):
        return None
    parts = rel.split("/")
    if any(p in ("", ".", "..") or p.endswith((".", " ")) for p in parts):
        return None
    try:
        result = directory.joinpath(*parts).resolve()
        return result if result.is_relative_to(directory) else None
    except (OSError, RuntimeError, ValueError):
        return None


def _nested(directory: Path, rel: str):
    base = confined(directory, rel)
    if base is None or not base.is_dir():
        return
    for path in base.rglob("*"):
        raw = path.relative_to(directory).as_posix()
        if path.is_file() and confined(directory, raw) is not None:
            yield raw


def _signature(directory: Path, paths) -> tuple[tuple[str, int, int], ...]:
    results = []
    for rel in sorted(set(paths)):
        p = confined(directory, rel)
        if p is None:
            continue
        try:
            st = p.stat()
        except FileNotFoundError:
            continue
        if p.is_file():
            results.append((rel, st.st_mtime_ns, st.st_size))
    return tuple(results)


def _document(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        content = path.read_text(encoding="utf-8-sig")
        return obj(
            json.loads(content) if path.suffix == ".json" else yaml.safe_load(content)
        )
    except (ValueError, OSError, yaml.YAMLError):
        LOG.warning("Could not parse local SwanLab document %s", path.name)
        return {}


def _file_document(directory: Path, paths: tuple[str, ...]) -> dict:
    return next(
        (
            result
            for rel in paths
            if (p := confined(directory, rel)) and (result := _document(p))
        ),
        {},
    )


@lru_cache(maxsize=64)
def _sqlite(root: Path, signature: tuple) -> tuple[dict, dict]:
    if not any(name == "runs.swanlog" for name, _, _ in signature):
        return {}, {}
    if any(
        p.is_symlink() or p.resolve() != p
        for p in (
            root / "runs.swanlog",
            root / "runs.swanlog-wal",
            root / "runs.swanlog-shm",
        )
    ):
        LOG.warning("Ignoring symbolic links for a local SwanLab SQLite index")
        return {}, {}
    try:
        with closing(
            sqlite3.connect(
                (root / "runs.swanlog").as_uri() + "?mode=ro", uri=True, timeout=1
            )
        ) as con:
            con.row_factory = sqlite3.Row
            names = {
                r[0]
                for r in con.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            queries = (
                ("experiment", "SELECT * FROM experiment"),
                ("experiments", "SELECT * FROM experiments"),
                ("runs", "SELECT * FROM runs"),
                ("run", "SELECT * FROM run"),
            )
            rows = next(
                (list(con.execute(sql)) for table, sql in queries if table in names), []
            )
            projects = next(
                (
                    list(con.execute(sql))
                    for table, sql in (
                        ("project", "SELECT * FROM project"),
                        ("projects", "SELECT * FROM projects"),
                    )
                    if table in names
                ),
                [],
            )
            return (
                {
                    str(dict(row).get("run_id") or dict(row).get("id")): dict(row)
                    for row in rows
                },
                {str(dict(row).get("id")): dict(row).get("name") for row in projects},
            )
    except (OSError, sqlite3.Error):
        LOG.warning("Could not read local SwanLab SQLite index")
        return {}, {}


@dataclass(frozen=True, slots=True)
class Candidate:
    directory: Path
    root: Path
    row: dict
    project: str


def _looks_like_run(directory: Path, root: Path) -> bool:
    return (
        directory.name.startswith("run-")
        or any(
            (p := confined(directory, rel)) is not None and p.is_file()
            for rel in ("metrics.jsonl", "backup.swanlog", "backup.swanlab")
        )
        or any(
            p.is_file() and confined(directory, p.name)
            for pattern in ("*.swanlog", "*.swanlab")
            for p in directory.glob(pattern)
            if p.name != "runs.swanlog"
        )
    ) and directory.is_relative_to(root)


def _discover(root: Path):
    def visit(directory: Path, depth: int):
        if _looks_like_run(directory, root):
            yield directory
        elif depth:
            for child in sorted(directory.iterdir()):
                if (
                    child.name.startswith(".")
                    or child.name
                    in (
                        "media",
                        "samples",
                        "files",
                        "console",
                        "checkpoints",
                        "__pycache__",
                        "node_modules",
                        "debug",
                    )
                    or not child.is_dir()
                    or child.is_symlink()
                    or child.resolve() != child
                ):
                    continue
                yield from visit(child, depth - 1)

    if root.is_dir() and root.resolve() == root:
        yield from visit(root, 4)


def _candidate(directory: Path, root: Path) -> Candidate:
    index_root = directory.parent if directory != root else root
    rows, projects = _sqlite(
        index_root, _signature(index_root, ("runs.swanlog", "runs.swanlog-wal"))
    )
    base_id = directory.name.removeprefix("run-")
    row = next(
        (
            rows[k]
            for k in (directory.name, base_id, base_id.rsplit("-", 1)[-1])
            if k in rows
        ),
        {},
    )
    project = (
        row.get("project")
        or row.get("project_name")
        or projects.get(str(row.get("project_id")))
    )
    return Candidate(directory, root, row, str(project or ""))


def _json_lines(path: Path):
    with path.open(encoding="utf-8-sig", errors="replace") as stream:
        for line in stream:
            if not line.strip():
                continue
            try:
                yield json.loads(line)
            except ValueError:
                LOG.warning("Ignoring malformed JSON line in %s", path.name)


def _line_entry(entry, default_key: str, out: dict) -> None:
    entry = obj(entry)
    step = integer(
        entry.get("step", entry.get("_step", entry.get("index", entry.get("epoch"))))
    )
    if step is None:
        return
    t = timestamp(entry.get("timestamp", entry.get("_timestamp", entry.get("time"))))
    if "value" in entry or "data" in entry and not isinstance(entry["data"], dict):
        key = entry.get("key", entry.get("tag", entry.get("metric", default_key)))
        if not isinstance(key, str):
            LOG.warning("Ignoring local SwanLab metric with a non-string key")
            return
        values = {key: entry.get("value", entry.get("data"))}
    else:
        inner = obj(entry.get("metrics")) or obj(entry.get("data"))
        values = inner or {
            k: v
            for k, v in entry.items()
            if k
            not in {
                "step",
                "_step",
                "index",
                "epoch",
                "timestamp",
                "_timestamp",
                "time",
                "state",
                "status",
                "project",
            }
        }
    for key, item in values.items():
        value = number(item)
        if item is None and ("value" in entry or "data" in entry or "metrics" in entry):
            value = float("nan")
        if isinstance(key, str) and key and value is not None:
            out[key][step] = Point(step, value, t)


def _log_entry(entry) -> Log:
    if isinstance(entry, dict):
        line = str(entry.get("line", entry.get("message", entry.get("text", ""))))
        level = str(
            entry.get("level") or ("ERROR" if _BAD_LOG.search(line) else "INFO")
        ).upper()
        return Log(
            line,
            "ERROR" if level in ("ERROR", "FATAL", "CRITICAL", "1") else level,
            timestamp(entry.get("timestamp", entry.get("time"))),
        )
    line = str(entry)
    match = _LOG_TIME.search(line)
    return Log(
        line,
        "ERROR" if _BAD_LOG.search(line) else "INFO",
        timestamp(match[1]) if match else None,
    )


def _console(directory: Path, paths: set[str]) -> tuple[Log, ...]:
    result = []
    for rel in sorted(paths):
        if not (
            rel.startswith("console/")
            or rel in ("train.log", "files/output.log", "output.log")
        ):
            continue
        path = confined(directory, rel)
        if not path:
            continue
        if path.suffix in (".jsonl", ".ndjson"):
            result.extend(_log_entry(entry) for entry in _json_lines(path))
        else:
            with path.open(encoding="utf-8", errors="replace") as stream:
                result.extend(_log_entry(line.rstrip("\r\n")) for line in stream)
    return tuple(result)


def _sample(
    directory: Path,
    rel: str,
    filename: str,
    caption: str = "",
    payload: bytes | None = None,
    kind: str = "",
) -> Sample | None:
    kind = kind or media_kind(filename)
    if not kind:
        return None
    p = _media_path(directory, rel)
    rel = rel if p is not None else ""
    text = ""
    if kind == "text":
        if payload is not None:
            text = payload[:65536].decode("utf-8", errors="replace")
        elif rel and p is not None:
            with p.open("rb") as stream:
                text = stream.read(65536).decode("utf-8", errors="replace")
    return (
        Sample(kind, filename, caption, text, rel)
        if rel or (kind == "text" and payload is not None)
        else None
    )


def _media_file(
    paths: set[str], filename: str, key: str, step: int, medium: str
) -> str:
    kind = medium or media_kind(filename)
    candidates = (
        filename,
        f"media/{filename}",
        f"media/{kind}/{filename}",
        f"media/{kind}s/{filename}",
        f"files/media/{kind}/{filename}",
        f"media/{key}/{filename}",
        f"media/{key}/{step}/{filename}",
        f"media/{key}/{step}-{filename}",
        f"files/media/{filename}",
    )
    return next((rel for rel in candidates if rel in paths), "")


def _protobuf(
    data: bytes,
    directory: Path,
    paths: set[str],
    info: dict,
    series: dict,
    media: dict,
    logs: list,
):
    for kind, wire in swanlog.fields(data):
        if kind not in (10, 11, 12, 13, 14, 16, 20):
            continue
        row = swanlog.message(wire)
        if kind == 10:
            info.update(
                project=swanlog.text(row.get(1)),
                name=swanlog.text(row.get(4)),
                run_id=swanlog.text(row.get(10)),
                state="running",
                created=iso(swanlog.proto_time(row.get(12))),
                finished="",
            )
        elif kind == 11:
            info.update(
                state={0: "running", 1: "finished", 2: "crashed", 3: "aborted"}.get(
                    row.get(1, 0), "unknown"
                ),
                finished=iso(swanlog.proto_time(row.get(3))),
            )
        elif kind == 12 and (key := swanlog.text(row.get(3))):
            if row.get(2) == 1:
                series[key]
            elif row.get(2) in (2, 3, 4):
                media[key]
        elif kind in (13, 14) and (key := swanlog.text(row.get(1))):
            step = swanlog.signed(row.get(2, 0))
            if kind == 13:
                series[key][step] = Point(
                    step, swanlog.scalar(row.get(5)), swanlog.proto_time(row.get(4))
                )
            elif isinstance(row.get(5), bytes):
                media_kind_name = {2: "image", 3: "audio", 4: "text"}.get(
                    row.get(3), ""
                )
                for field, value in swanlog.fields(row[5]):
                    if field != 1:
                        continue
                    item = swanlog.message(value)
                    filename = swanlog.text(item.get(1))
                    payload = item.get(5)
                    rel = _media_file(paths, filename, key, step, media_kind_name)
                    if not rel and (digest := swanlog.text(item.get(2))):
                        rel = _media_file(
                            paths,
                            digest + Path(filename).suffix,
                            key,
                            step,
                            media_kind_name,
                        )
                    sample = _sample(
                        directory,
                        rel,
                        Path(filename).name,
                        swanlog.text(item.get(4)),
                        payload if isinstance(payload, bytes) else None,
                        media_kind_name,
                    )
                    if sample is not None:
                        media[key][step].append(sample)
        elif kind == 16:
            logs.append(
                Log(
                    swanlog.text(row.get(1)),
                    "ERROR" if row.get(2) == 1 else "INFO",
                    swanlog.proto_time(row.get(3)),
                )
            )
        elif kind == 20 and row.get(5) in (1, 2) and isinstance(row.get(6), bytes):
            name = "config" if row[5] == 1 else "metadata"
            info[name] = obj(yaml.safe_load(row[6]))


def _legacy(data: bytes, info: dict, series: dict, logs: list) -> None:
    row = obj(json.loads(data))
    payload = obj(row.get("data")) or obj(row.get("payload")) or row
    typ = str(row.get("type", row.get("kind", ""))).lower()
    if "run" in typ or "start" in typ:
        for key in ("project", "name", "run_id", "state"):
            if key in payload:
                info[key] = payload[key]
    if "log" in typ:
        logs.append(_log_entry(payload))
    if "finish" in typ or "stop" in typ:
        info["state"] = (
            "crashed"
            if payload.get("error") or payload.get("success") is False
            else "finished"
        )
    _line_entry(payload, "", series)


def _filesystem_media(directory: Path, paths: set[str], media: dict) -> None:
    seen = {
        item.local_path
        for bucket in media.values()
        for items in bucket.values()
        for item in items
    }
    for rel in sorted(paths - seen):
        base = next((base for base in _MEDIA_DIRS if rel.startswith(f"{base}/")), "")
        if not base:
            continue
        relative = rel[len(base) + 1 :]
        parts = relative.split("/")
        match = next((m for part in parts if (m := _STEPS.search(part))), None)
        numeric_index = next(
            (i for i, part in enumerate(parts[:-1]) if part.isdecimal()), None
        )
        step = (
            int(match[1])
            if match
            else int(parts[numeric_index])
            if numeric_index is not None
            else None
        )
        if step is None:
            name_match = re.match(r"(\d+)[_.-]", parts[-1])
            step = int(name_match[1]) if name_match else None
        if step is None:
            continue
        key = "/".join(
            part
            for part in parts[:-1]
            if not _STEPS.search(part) and not part.isdecimal()
        )
        sample = _sample(directory, rel, parts[-1])
        if sample is not None:
            media[key or (base if base == "samples" else sample.kind)][step].append(
                sample
            )


@lru_cache(maxsize=128)
def _read(directory: Path, signature: tuple) -> tuple[dict, dict, dict, tuple]:
    paths = {row[0] for row in signature}
    series = defaultdict(dict)
    media = defaultdict(lambda: defaultdict(list))
    info, logs = {}, []
    for rel in sorted(paths):
        if (
            Path(rel).parent != Path(".")
            or not rel.endswith((".swanlog", ".swanlab"))
            or rel == "runs.swanlog"
        ):
            continue
        path = confined(directory, rel)
        if path is None:
            continue
        try:
            for version, data in swanlog.records(path):
                try:
                    if version == 2:
                        _protobuf(data, directory, paths, info, series, media, logs)
                    else:
                        _legacy(data, info, series, logs)
                except (ValueError, TypeError, OverflowError, yaml.YAMLError):
                    LOG.warning(
                        "Ignoring invalid SwanLab logical record in %s", path.name
                    )
        except (ValueError, OSError):
            LOG.warning("Could not scan SwanLab data file %s", path.name)
    for rel in sorted(paths):
        if rel.endswith((".jsonl", ".ndjson")) and not rel.startswith(
            ("console/", "samples/", "media/", "files/media/")
        ):
            path = confined(directory, rel)
            if path is not None:
                name = Path(rel).with_suffix("").as_posix()
                for prefix in (
                    "files/metrics/",
                    "metrics/",
                    "files/",
                    "logs/",
                    "scalar/",
                ):
                    name = name.removeprefix(prefix)
                for entry in _json_lines(path):
                    _line_entry(entry, name, series)
    _filesystem_media(directory, paths, media)
    info["config"] = obj(info.get("config")) | _file_document(directory, _CONFIG_NAMES)
    info["metadata"] = obj(info.get("metadata")) | _file_document(
        directory, _META_NAMES
    )
    return (
        info,
        {
            key: tuple(v for _, v in sorted(points.items()))
            for key, points in series.items()
        },
        {
            key: {step: tuple(items) for step, items in steps.items()}
            for key, steps in media.items()
        },
        tuple(logs) if logs else _console(directory, paths),
    )


def _load(candidate: Candidate) -> Run:
    directory, row = candidate.directory, candidate.row
    paths: set[str] = set(
        _CONFIG_NAMES + _META_NAMES + ("train.log", "output.log", "files/output.log")
    )
    paths.update(
        p.name
        for p in directory.iterdir()
        if p.suffix in (".swanlog", ".swanlab", ".jsonl", ".ndjson")
    )
    for sub in ("media", "files", "samples", "console", "logs", "metrics", "scalar"):
        paths.update(_nested(directory, sub))
    signature = _signature(directory, paths)
    info, series, media, logs = _read(directory, signature)
    config, metadata = info["config"], info["metadata"]
    modified = max(
        (entry[1] for entry in signature), default=directory.stat().st_mtime_ns
    )
    generic_parent = directory.parent if directory != candidate.root else candidate.root
    project = (
        candidate.project
        or info.get("project")
        or metadata.get("project")
        or config.get("project")
    )
    if isinstance(project, dict):
        project = project.get("value") or project.get("name")
    fallback = (
        generic_parent.parent.name
        if generic_parent.name in ("swanlog", "swanlab")
        else generic_parent.name
    )
    state = row.get(
        "status",
        row.get(
            "state", info.get("state", metadata.get("state", metadata.get("status")))
        ),
    )
    finished = timestamp(
        row.get("finish_time")
        or row.get("finished_at")
        or info.get("finished")
        or metadata.get("finished_at")
    )
    last_point = latest_point_timestamp(series)
    last_active = (
        max(modified / 1e9, last_point) if last_point is not None else modified / 1e9
    )
    return Run(
        str(info.get("run_id") or row.get("run_id") or directory.name),
        str(
            row.get("name")
            or info.get("name")
            or metadata.get("name")
            or directory.name
        ),
        str(project or fallback or "swanlog"),
        active_run_state(state, finished, last_active, time.time()),
        iso(
            row.get("create_time")
            or row.get("created_at")
            or info.get("created")
            or metadata.get("created_at")
        ),
        iso(finished),
        iso(last_active),
        directory,
        config,
        metadata,
        {key: points[-1].json()["value"] for key, points in series.items() if points},
        series,
        media,
        logs,
    )


def local_runs(roots: tuple[Path, ...]) -> tuple[Run, ...]:
    found = {}
    for root in roots:
        try:
            for directory in _discover(root):
                if directory not in found:
                    try:
                        found[directory] = _load(_candidate(directory, root))
                    except OSError:
                        LOG.warning(
                            "Could not read local SwanLab run %s", directory.name
                        )
        except OSError:
            LOG.warning("Could not enumerate a local SwanLab root")
    ordered = sorted(found.values(), key=lambda run: run.updated_at, reverse=True)
    # Keep ambiguous project/run pairs from resolving to more than one directory.
    unique = {}
    for run in ordered:
        unique.setdefault((run.project, run.run_id), run)
    return tuple(unique.values())


def _media_path(directory: Path, rel: str) -> Path | None:
    p = confined(directory, rel)
    if (
        p is None
        or directory.resolve() != directory
        or not media_kind(rel)
        or not media_kind(p.name)
        or not any(rel.startswith(f"{base}/") for base in _MEDIA_DIRS)
        or not p.is_file()
    ):
        return None
    # A sample tree symlink may not point at config or logs elsewhere in the same run.
    canonical_rel = p.relative_to(directory).as_posix()
    return (
        p if any(canonical_rel.startswith(f"{base}/") for base in _MEDIA_DIRS) else None
    )


def local_media(run: Run, rel: str) -> Path:
    if run.directory is None or (path := _media_path(run.directory, rel)) is None:
        raise SwanLabError("Local sample not found", 404)
    return path


def sample_link(run: Run, rel: str) -> str:
    return "/api/ext/kohaku-swanlab/local-media?" + urlencode(
        {"project": run.project, "run_id": run.run_id, "rel": rel}
    )
