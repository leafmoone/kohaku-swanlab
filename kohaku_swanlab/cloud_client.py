from __future__ import annotations

import json
import logging
import re
import time
from collections.abc import Iterable, Iterator
from contextvars import ContextVar
from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import PurePosixPath
from threading import Lock
from typing import Self
from urllib.parse import quote, urlsplit

import httpx

from .analysis import Point
from .cache import Cache, parallel, remaining, trace
from .models import (
    STALE_RUNNING_SECONDS,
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
    run_state,
    timestamp,
)
from .settings import SwanLabError


@dataclass(frozen=True, slots=True)
class Session:
    username: str
    sid: str = field(repr=False)
    expires: float
    generation: object = field(default_factory=object, repr=False)


LOG = logging.getLogger(__name__)
_SESSIONS = Cache(128)
_DATA = Cache(512)
_REFS = Cache(512)
_SERIES = Cache(1024)
_POOL = None
_IN_REQUEST = ContextVar("swanlab_http_read", default=False)


def _outside_swanlab(_record):
    return not _IN_REQUEST.get()


def _transport():
    global _POOL
    with _LOCK:
        if _POOL is None:
            # httpcore partitions connections by origin; TLS policy is fixed. No shared cookie jar.
            # httpcore DEBUG dumps response headers (including Set-Cookie). Suppress only our reads.
            for name in (
                "httpcore.http11",
                "httpcore.http2",
                "httpcore.connection",
                "httpcore.connection_pool",
            ):
                logging.getLogger(name).addFilter(_outside_swanlab)
            _POOL = httpx.HTTPTransport(
                verify=True,
                trust_env=False,
                limits=httpx.Limits(max_connections=16, max_keepalive_connections=12),
            )
        return _POOL


def _family(path):
    if path == "/login/api_key":
        return "login_endpoint"
    if path == "/house/metrics/log":
        return "log"
    if path.startswith(
        ("/house/metrics/media", "/house/metrics/f_media", "/resources/")
    ):
        return "media"
    if path.startswith(("/house/", "/experiment/")):
        return "scalar"
    return (
        "run"
        if path.startswith("/project/") and len(path.split("/")) >= 5
        else "project"
    )


_LOCK = Lock()
_MAX_METRIC_KEY_BATCH_SIZE = 4


def scalar_metric_keys(keys: Iterable[str]) -> list[str]:
    names = sorted(set(keys))
    return [key for key in names if not key.startswith("__swanlab__")] or names


def _list(value, *fields: str) -> list:
    if isinstance(value, list):
        return value
    row = obj(value)
    for key in (*fields, "list", "items", "results"):
        if isinstance(row.get(key), list):
            return row[key]
    return []


def _segment(value: str) -> str:
    if (
        not value
        or value in (".", "..")
        or any(c in value for c in ("/", "\\", "\x00"))
    ):
        raise SwanLabError("Invalid SwanLab project or run identifier")
    return quote(value, safe="")


def _http_url(value) -> str:
    if isinstance(value, str):
        try:
            parts = urlsplit(value)
            if (
                parts.scheme in ("https", "http")
                and parts.hostname
                and parts.username is None
            ):
                return value
        except ValueError:
            return ""
    return ""


class CloudClient:
    def __init__(
        self,
        host: str,
        key: str,
        scope_key: str,
        transport: httpx.BaseTransport | None = None,
        *,
        era: int = 0,
    ):
        self._key = key
        self._cache_key = (
            scope_key,
            host,
            era,
            sha256(key.encode()).digest(),
            "cloud",
            transport,
        )
        self._host = host
        self._transport = transport

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *args) -> None:
        pass  # The pool is process-owned, not request-owned.

    @property
    def username(self) -> str:
        return self.session().username

    def cached_username(self) -> str:
        cached = _SESSIONS.peek(self._cache_key)
        return cached.username if cached and cached.expires > time.time() else ""

    def _request(
        self,
        method: str,
        path: str,
        *,
        body=None,
        params=None,
        headers: dict | None = None,
        family=None,
    ):
        family, start = family or _family(path), time.monotonic()
        guard = _IN_REQUEST.set(True)
        try:
            timeout = httpx.Timeout(min(8.0, remaining())).as_dict()
            request = httpx.Request(
                method,
                self._host + "/api" + path,
                json=body,
                params=params,
                headers=headers,
                extensions={"timeout": timeout},
            )
            answer = (self._transport or _transport()).handle_request(request)
            try:
                content = bytearray()
                for chunk in answer.iter_bytes():
                    remaining()
                    content.extend(chunk)
            finally:
                answer.close()
        except (httpx.HTTPError, ValueError):
            trace("upstream", family, start, outcome="transport_error")
            raise SwanLabError("Could not reach the SwanLab API", 502) from None
        finally:
            _IN_REQUEST.reset(guard)
        code = answer.status_code
        outcome = (
            "unsupported_endpoint"
            if code == 405
            else "not_found"
            if code == 404
            else "upstream_error"
            if not answer.is_success
            else "ok"
        )
        trace("upstream", family, start, code, outcome=outcome)
        if code in (401, 403):
            raise SwanLabError("SwanLab authentication or authorization failed", code)
        if code == 404:
            raise SwanLabError(f"SwanLab {family} resource not found (404)", 404)
        if code == 405:
            raise SwanLabError(
                f"SwanLab API endpoint rejected method (405, {family})", 405
            )
        if answer.status_code in (400, 422):
            raise SwanLabError(
                "SwanLab rejected the request parameters", answer.status_code
            )
        if not answer.is_success:
            raise SwanLabError(f"SwanLab API returned HTTP {answer.status_code}", 502)
        if answer.status_code == 204 or not content:
            return None
        if family == "run" and code != 200:
            raise SwanLabError(
                f"SwanLab returned an incomplete run response ({code})", 502
            )
        try:
            result = json.loads(content)
        except ValueError:
            trace("decode", family, start, code, outcome="invalid_json")
            raise SwanLabError(
                "SwanLab returned an invalid JSON response", 502
            ) from None
        if isinstance(result, dict):
            if result.get("ok") is False or result.get("success") is False:
                raise SwanLabError("SwanLab rejected the request", 502)
            if "data" in result and (
                set(result)
                <= {"data", "code", "msg", "message", "ok", "success", "errors"}
                or isinstance(result.get("code"), (int, str))
            ):
                return result["data"]
        return result

    def session(self, force: bool = False, remember: bool = True) -> Session:
        if not self._key:
            raise SwanLabError("Set a SwanLab API key before connecting", 400)
        if force:
            with _SESSIONS.lock:
                _SESSIONS.values.pop(self._cache_key, None)
        return _SESSIONS.get(
            self._cache_key,
            lambda s: max(0, s.expires - time.time() - 15) if remember else 0,
            self._login,
            "login_endpoint",
            force=force,
        )

    def _login(self):
        now = time.time()
        data = obj(
            self._request(
                "POST", "/login/api_key", headers={"authorization": self._key}
            )
        )
        username = obj(data.get("userInfo")).get("username") or data.get("username")
        sid = data.get("sid")
        if (
            not isinstance(sid, str)
            or not re.fullmatch(r"[A-Za-z0-9._~+/%=:-]+", sid)
            or not isinstance(username, str)
            or not username
        ):
            raise SwanLabError("SwanLab did not return a valid session", 502)
        expires = timestamp(data.get("expiredAt")) or now + 300
        return Session(username, sid, expires)

    def request(
        self,
        method: str,
        path: str,
        *,
        body=None,
        params=None,
        family=None,
        validate=None,
    ):
        family = family or _family(path)
        session = self.session()
        ttl = (
            2
            if family == "log"
            else 5
            if method == "GET" or family == "scalar" or path.endswith("/keys")
            else 0
        )

        def load():
            data = self._authenticated(method, path, body, params, session, family)
            return validate(data) if validate else data

        if not ttl or path.startswith("/experiment/"):
            # Legacy column URLs carry no project scope; do not reuse them across projects.
            return load()
        key = (
            self._cache_key,
            session.generation,
            method,
            path,
            json.dumps([params, body], sort_keys=True),
        )
        return _DATA.get(
            key,
            ttl if family == "log" else (20 if method == "GET" and not params else ttl),
            load,
            family,
        )

    def _authenticated(self, method, path, body, params, session, family):
        for attempt in range(2):
            try:
                return self._request(
                    method,
                    path,
                    body=body,
                    params=params,
                    headers={"Cookie": f"sid={session.sid}"},
                    family=family,
                )
            except SwanLabError as exc:
                if exc.status not in (401, 403):
                    raise
                with _SESSIONS.lock:
                    cached = _SESSIONS.values.get(self._cache_key)
                    if cached and cached[1] is session:
                        del _SESSIONS.values[self._cache_key]
                if attempt:
                    raise
                session = self.session()

    def _paged(self, path: str, limit: int, *keys: str, family=None) -> Iterator[dict]:
        remaining, page = limit, 1
        size = 10 if limit <= 10 else (20 if limit <= 20 else 50)
        while remaining > 0:
            payload = self.request(
                "GET", path, params={"page": page, "size": size}, family=family
            )
            rows = _list(payload, *keys)
            for row in rows[:remaining]:
                if isinstance(row, dict):
                    yield row
            remaining -= len(rows)
            result = obj(payload)
            total = integer(result.get("total"))
            pages = integer(result.get("pages"))
            if (
                not rows
                or (pages is not None and page >= pages)
                or (pages is None and total is not None and limit - remaining >= total)
                or (len(rows) < size and total is None and pages is None)
            ):
                break
            page += 1

    def projects(self) -> list[dict]:
        username = self.username
        items = []
        for row in self._paged(f"/project/{_segment(username)}", 250, "projects"):
            name = row.get("name") or row.get("slug")
            if not name:
                continue
            raw_path = str(row.get("path") or name)
            path = raw_path.strip("/").split("/")[-1]
            items.append(
                {
                    "id": path,
                    "name": str(name),
                    "source": "cloud",
                    "path": f"{username}/{path}",
                    "run_count": integer(
                        row.get("runCount", obj(row.get("_count")).get("experiments")),
                        0,
                    ),
                    "running_count": integer(row.get("runningCount"), 0),
                    "alert_count": integer(row.get("alertCount"), 0),
                    "updated_at": iso(row.get("updatedAt", row.get("createdAt"))),
                }
            )
        return items

    def project_path(self, project: str) -> str:
        username = self.username
        if project.startswith(f"{username}/"):
            project = project[len(username) + 1 :]
        return f"/project/{_segment(username)}/{_segment(project)}"

    def project(self, project: str) -> tuple[str, str]:
        path = self.project_path(project)
        data = obj(self.request("GET", path))
        project_id = data.get("cuid", data.get("id", data.get("projectId")))
        if not project_id:
            raise SwanLabError("SwanLab returned a project without an identifier", 502)
        return path, str(project_id)

    def run_refs(self, project: str, limit: int) -> tuple[str, list[dict]]:
        path, project_id = self.project(project)
        # Listing rows must neither join an in-flight detail read nor certify its result.
        return project_id, list(
            self._paged(f"{path}/runs", limit, "runs", "experiments")
        )

    def run_ref(self, project: str, run_id: str) -> tuple[str, dict]:
        path, project_id = self.project(project)
        return project_id, _REFS.get(
            (self._cache_key, self.session().generation, path, run_id),
            10,
            lambda: self.run_at(path, run_id),
        )

    def run_at(self, project_path: str, run_id: str) -> dict:
        ref_key = (self._cache_key, self.session().generation, project_path, run_id)

        def validate(data):
            if not isinstance(data, dict) or not data:
                raise SwanLabError("SwanLab run resource not found (404)", 404)
            return data if self.run_id(data) else data | {"run_id": run_id}

        row = validate(
            self.request(
                "GET", f"{project_path}/runs/{_segment(run_id)}", validate=validate
            )
        )
        _REFS.seed(ref_key, 10, row)
        return row

    @staticmethod
    def run_id(raw: dict) -> str:
        return str(
            raw.get("cuid")
            or raw.get("run_id")
            or raw.get("runId")
            or raw.get("id")
            or raw.get("slug")
            or ""
        )

    def ref(self, project_id: str, raw: dict) -> dict:
        started = timestamp(raw.get("createdAt", raw.get("created_at")))
        result = {
            "projectId": project_id,
            "experimentId": self.run_id(raw),
            "createdAt": int(started) if started is not None else 0,
        }
        result.update(
            {key: raw[key] for key in ("rootProId", "rootExpId") if raw.get(key)}
        )
        return result

    def keys(self, project_id: str, raw: dict, kind: str) -> list[str]:
        return self.inventory(project_id, [raw], kind)

    def inventory(self, project_id: str, rows: list[dict], kind: str) -> list[str]:
        refs = [self.ref(project_id, row) for row in rows]
        try:
            payload = self.request(
                "POST",
                f"/house/metrics/{kind}/keys",
                body={"experiments": refs, "limit": 2000, "cursor": ""},
            )
        except SwanLabError as exc:
            if exc.status != 404:
                raise
            # Newer SwanLab releases expose the same key inventory through columns.
            columns = (
                col
                for ref in refs
                for col in self._paged(
                    f"/experiment/{_segment(ref['experimentId'])}/column",
                    1000,
                    "columns",
                    family=kind,
                )
            )
            column_types = (
                {"FLOAT", "SCALAR", "NUMBER", "INT"}
                if kind == "scalar"
                else {"IMAGE", "AUDIO", "STRING", "TEXT"}
            )
            payload = [
                entry
                for entry in columns
                if str(entry.get("type", "")).upper() in column_types
            ]
        if isinstance(payload, dict) and any(
            ref["experimentId"] in payload for ref in refs
        ):
            payload = [
                key
                for ref in refs
                for key in _list(payload.get(ref["experimentId"]), "keys", "columns")
            ]
        names = []
        for row in _list(payload, "keys", "columns"):
            key = (
                row
                if isinstance(row, str)
                else obj(row).get("key") or obj(row).get("name")
            )
            if isinstance(key, str) and key:
                names.append(key)
        return scalar_metric_keys(names) if kind == "scalar" else sorted(set(names))

    def summaries(self, project_id: str, rows: list[dict]) -> dict:
        if not rows:
            return {}
        return obj(
            self.request(
                "POST",
                "/house/metrics/summaries",
                body={"experiments": [self.ref(project_id, row) for row in rows]},
            )
        )

    def _columns(self, project_id: str, raw: dict, keys: list[str]) -> dict:
        ref = self.ref(project_id, raw)
        ref.pop("projectId")
        return {
            "projectId": project_id,
            "columns": [ref | {"key": key} for key in keys],
        }

    def series(
        self, project_id: str, raw: dict, keys: list[str]
    ) -> dict[str, tuple[Point, ...]]:
        series = {}
        for offset in range(0, len(keys), _MAX_METRIC_KEY_BATCH_SIZE):
            batch = keys[offset : offset + _MAX_METRIC_KEY_BATCH_SIZE]
            payload = self.request(
                "POST",
                "/house/metrics/scalar",
                body=self._columns(project_id, raw, batch)
                | {"xType": "step", "range": [0, 0], "num": 1500},
            )
            series.update(
                {
                    key: _points(rows)
                    for key, rows in _series_by_key(payload, batch).items()
                }
            )
        return series

    def batch_primary_series(
        self,
        project_id: str,
        rows_and_keys: list[tuple[dict, str]],
        num: int = 120,
    ) -> dict[str, dict[str, tuple[Point, ...]]]:
        if not rows_and_keys:
            return {}
        namespace = self._cache_key, self.session().generation, project_id
        columns = {}
        ttls = {}
        for raw, key in rows_and_keys:
            ref = self.ref(project_id, raw)
            if ref["experimentId"] and key:
                ref.pop("projectId")
                rid = ref["experimentId"]
                columns[rid, key] = ref | {"key": key}
                terminal = run_state(raw.get("state", raw.get("status"))) in (
                    "finished",
                    "aborted",
                    "crashed",
                )
                ttls[rid] = (
                    30
                    if terminal and (raw.get("finishedAt") or raw.get("finished_at"))
                    else 5
                )
        cached = {pair: _SERIES.peek((*namespace, *pair, num)) for pair in columns}
        pairs = [pair for pair in columns if cached[pair] is None]
        result: dict[str, dict[str, tuple[Point, ...]]] = {}

        def fetch(offset):
            batch = pairs[offset : offset + _MAX_METRIC_KEY_BATCH_SIZE]
            payload = self.request(
                "POST",
                "/house/metrics/scalar",
                body={
                    "projectId": project_id,
                    "columns": [columns[pair] for pair in batch],
                    "xType": "step",
                    "range": [0, 0],
                    "num": num,
                },
            )
            return _series_by_experiment(payload, batch)

        for values in parallel(fetch, range(0, len(pairs), _MAX_METRIC_KEY_BATCH_SIZE)):
            for pair, rows in values.items():
                cached[pair] = points = _points(rows)
                if points:
                    _SERIES.seed((*namespace, *pair, num), ttls[pair[0]], points)
        for (run_id, key), points in cached.items():
            if points is not None:
                result.setdefault(run_id, {})[key] = points
        return result

    def samples(
        self, project_id: str, raw: dict, key: str, step: int | None
    ) -> tuple[list[int], int | None, list[Sample]]:
        body = self._columns(project_id, raw, [key])
        unavailable = False
        try:
            available = self.request("POST", "/house/metrics/media", body=body)
        except SwanLabError as exc:
            if exc.status not in (400, 404, 422):
                raise
            unavailable = True
            available = None
        buckets = _media_buckets(available, key)
        if not buckets or len(buckets) == 1:
            # Newer House versions split all-step and one-step queries.
            try:
                available = self.request("POST", "/house/metrics/f_media", body=body)
                for available_step, entries in _media_buckets(available, key).items():
                    if entries or available_step not in buckets:
                        buckets[available_step] = entries
            except SwanLabError as exc:
                if unavailable and exc.status == 404:
                    raise
                if exc.status != 404:
                    if not buckets or exc.status not in (400, 422):
                        raise
                    LOG.debug(
                        "SwanLab media inventory fallback rejected (status %s)",
                        exc.status,
                    )
        steps = sorted(buckets)
        if step is None:
            current = steps[-1] if steps else None
        else:
            current = min(steps, key=lambda s: abs(s - step), default=step)
        if current is None:
            return steps, None, []
        items = buckets.get(current, [])
        if not items:
            try:
                single = self.request(
                    "POST", "/house/metrics/media", body=body | {"step": current}
                )
                items = _media_buckets(single, key, current).get(current, [])
            except SwanLabError as exc:
                if exc.status != 404:
                    raise
            if items and current not in steps:
                steps = sorted(set(steps) | {current})
        if current not in steps:
            return steps, None, []
        paths = list(
            dict.fromkeys(
                path
                for item in items
                if (path := _media_path(item)) and not _http_url(path)
            )
        )
        urls = {}
        if paths:
            reply = self.request(
                "POST",
                "/resources/presigned/get",
                body={"prefix": f"{project_id}/{self.run_id(raw)}", "paths": paths},
            )
            values = obj(reply).get("urls", reply)
            urls = (
                obj(values)
                if isinstance(values, dict)
                else dict(zip(paths, _list(values)))
            )
        result = []
        for item in items:
            path = _media_path(item)
            filename = str(
                item.get("filename")
                or PurePosixPath(urlsplit(path).path).name
                or "sample"
            )
            kind = str(item.get("kind", item.get("type", ""))).lower()
            kind = kind if kind in ("image", "audio", "text") else media_kind(filename)
            url = _http_url(urls.get(path) or item.get("url") or path)
            text = str(item.get("text") or "")
            if kind and (url or text):
                result.append(
                    Sample(
                        kind, filename, str(item.get("caption") or ""), text, "", url
                    )
                )
        return steps, current, result

    def logs(
        self, project_id: str, raw: dict, level: str, tail: int
    ) -> tuple[int, tuple[Log, ...]]:
        ref = self.ref(project_id, raw)
        params = {
            key: ref[key] for key in ("projectId", "experimentId", "createdAt")
        } | {
            "level": "ERROR" if level == "ERROR" else "INFO",
            "size": 1000,
            "epoch": 0,
        }
        response = self.request("GET", "/house/metrics/log", params=params)
        rows = _list(response, "logs", "lines")
        total = integer(obj(response).get("count", obj(response).get("total_lines")))
        if total is None:
            total = len(rows)
        lines = []
        for raw_line in rows:
            row = obj(raw_line)
            severity = str(row.get("level") or "INFO").upper()
            severity = (
                "ERROR" if severity in ("ERROR", "FATAL", "CRITICAL", "1") else severity
            )
            if level == "ALL" or severity == level:
                lines.append(
                    Log(
                        str(
                            row.get("message", row.get("line", "")) if row else raw_line
                        ),
                        severity,
                        timestamp(row.get("timestamp")),
                    )
                )
        return total, tuple(lines[-tail:])

    def to_run(
        self, project: str, raw: dict, summary: dict, series: dict, media: dict
    ) -> Run:
        run_id = self.run_id(raw)
        profile = obj(raw.get("profile"))
        created = timestamp(raw.get("createdAt") or raw.get("created_at"))
        finished = timestamp(raw.get("finishedAt") or raw.get("finished_at"))
        updated = timestamp(raw.get("updatedAt") or raw.get("updated_at"))
        last_point = latest_point_timestamp(series)
        last_active = next(
            (
                value
                for value in (
                    last_point,
                    updated,
                    finished,
                    created,
                )
                if value is not None
            ),
            None,
        )
        # A resumed run may keep the previous attempt's finish time.
        end_of_activity = (
            None
            if last_point is not None and finished is not None and last_point > finished
            else finished
        )
        now = time.time()
        state = active_run_state(
            raw.get("state", raw.get("status")),
            end_of_activity,
            last_active,
            now,
        )
        if (
            run_state(raw.get("state", raw.get("status"))) == "running"
            and finished is None
            and last_point is None
            and (created is None or now - created > STALE_RUNNING_SECONDS)
        ):
            state = "unknown"
        summary = {key: _summary_entry(entry) for key, entry in summary.items()}
        steps = [
            step
            for entry in summary.values()
            if isinstance(step := entry["step"], int) and step >= 0
        ]
        steps.extend(pts[-1].step for pts in series.values() if pts)
        latest = max(steps, default=None)
        if latest is None:
            latest = next(
                (
                    v
                    for k in ("latestStep", "latest_step")
                    if type(v := raw.get(k)) is int and v >= 0
                ),
                None,
            )
        return Run(
            run_id,
            str(raw.get("name") or run_id),
            project,
            state,
            iso(created),
            iso(finished),
            iso(last_active),
            config=obj(profile.get("config", raw.get("config"))),
            metadata=obj(profile.get("metadata", raw.get("metadata"))),
            summary=summary,
            series=series,
            media=media,
            step=latest,
            signature=(
                self._cache_key,
                project,
                run_id,
                state,
                latest,
                tuple(
                    (k, len(p), p[-1].step, p[-1].value) for k, p in series.items() if p
                ),
            ),
        )


def _summary_value(value) -> float | None:
    if isinstance(value, dict):
        value = value.get("data", value.get("value"))
    return number(value)


def _summary_entry(entry) -> dict[str, float | int | None]:
    fields = obj(entry)
    return {
        "latest": _summary_value(fields.get("latest", fields.get("value", entry))),
        "min": _summary_value(fields.get("min")),
        "max": _summary_value(fields.get("max")),
        "step": integer(fields.get("step")),
    }


def _series_by_key(payload, keys: list[str]) -> dict:
    data = obj(payload)
    if any(key in data for key in keys):
        return {key: _list(data.get(key), "metrics", "points", "data") for key in keys}
    rows = _list(payload, "metrics", "curves", "series", "columns", "points")
    result = {}
    for row in rows:
        entry = obj(row)
        key = entry.get("key") or entry.get("name")
        if key in keys:
            result[key] = _list(entry, "metrics", "points", "data")
    if not result and len(keys) == 1:
        if not rows and isinstance(data.get("data"), list):
            rows = data["data"]
        result[keys[0]] = rows
    return result


def _series_by_experiment(
    payload, pairs: list[tuple[str, str]]
) -> dict[tuple[str, str], list]:
    data = obj(payload)
    rows = _list(payload, "metrics", "curves", "series", "columns", "data")
    if "experimentId" in data:
        rows = [data]
    indexed = {}
    has_ids = False
    for entry in rows:
        row = obj(entry)
        run_id, key = row.get("experimentId"), row.get("key")
        if isinstance(run_id, str):
            has_ids = True
            if isinstance(key, str) and (run_id, key) in pairs:
                indexed[run_id, key] = _list(row, "metrics", "points", "data")
    for run_id, key in pairs:
        if (run_id, key) not in indexed and run_id in data:
            keyed = _series_by_key(data[run_id], [key])
            if key in keyed:
                indexed[run_id, key] = keyed[key]
    if not indexed and not has_ids and pairs and len({rid for rid, _ in pairs}) == 1:
        # Without experiment IDs attribution is safe only when all columns belong to one run.
        run_id = pairs[0][0]
        for name, points in _series_by_key(payload, [k for _, k in pairs]).items():
            indexed[run_id, name] = points
    return indexed


def _points(rows: list) -> tuple[Point, ...]:
    result = {}
    for row in rows:
        if isinstance(row, (list, tuple)) and len(row) >= 2:
            row = {
                "step": row[0],
                "value": row[1],
                "timestamp": row[2] if len(row) > 2 else None,
            }
        entry = obj(row)
        step = integer(entry.get("step", entry.get("index")))
        value_field = "value" if "value" in entry else "data"
        value = number(entry.get(value_field))
        if step is not None and value_field in entry:
            if value is None and entry[value_field] is None:
                value = float("nan")
            if value is not None:
                result[step] = Point(
                    step, value, timestamp(entry.get("timestamp", entry.get("time")))
                )
    return tuple(result[k] for k in sorted(result))


def _media_buckets(
    payload, key: str, fallback_step: int | None = None
) -> dict[int, list[dict]]:
    data = obj(payload)
    steps = _list(data.get("available_steps", data.get("steps")))
    result = {step: [] for value in steps if (step := integer(value)) is not None}
    parent_step = integer(data.get("step"), fallback_step)
    if isinstance(data.get(key), (dict, list)):
        return result | _media_buckets(data[key], key, parent_step)
    rows = _list(payload, "metrics", "items")
    if not rows and isinstance(data.get("data"), list):
        rows = [data]
    for row in rows:
        entry = obj(row)
        if entry.get("key") not in (None, key):
            continue
        if isinstance(entry.get("metrics"), list):
            result.update(_media_buckets(entry, key, parent_step))
            continue
        step = integer(entry.get("step", entry.get("index")), parent_step)
        if step is None:
            continue
        paths = _list(entry, "data", "items")
        extras = _list(entry.get("more"))
        if paths:
            result[step] = [
                ({"path": item} if isinstance(item, str) else obj(item))
                | (obj(extras[i]) if i < len(extras) else {})
                for i, item in enumerate(paths)
            ]
        elif _media_path(entry) or entry.get("text"):
            result.setdefault(step, []).append(entry)
        else:
            result.setdefault(step, [])
    return result


def _media_path(item: dict) -> str:
    return str(item.get("path") or item.get("url") or item.get("filename") or "")
