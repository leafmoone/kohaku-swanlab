from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path

from .analysis import Point

STALE_RUNNING_SECONDS = 1800


@dataclass(frozen=True, slots=True)
class Sample:
    kind: str
    filename: str
    caption: str = ""
    text: str = ""
    local_path: str = ""
    url: str = ""


@dataclass(frozen=True, slots=True)
class Log:
    line: str
    level: str
    timestamp: float | None = None


@dataclass(frozen=True, slots=True)
class Run:
    run_id: str
    name: str
    project: str
    state: str = "unknown"
    created_at: str = ""
    finished_at: str = ""
    updated_at: str = ""
    directory: Path | None = None
    config: dict = field(default_factory=dict)
    metadata: dict = field(default_factory=dict)
    summary: dict = field(default_factory=dict)
    series: dict[str, tuple[Point, ...]] = field(default_factory=dict)
    media: dict[str, dict[int, tuple[Sample, ...]]] = field(default_factory=dict)
    logs: tuple[Log, ...] = ()
    step: int | None = None
    signature: tuple = ()
    log_errors: tuple[Log, ...] = ()
    log_counts: tuple[int, int] = (0, 0)

    @property
    def latest_step(self) -> int | None:
        return max(
            (
                s
                for s in (
                    self.step,
                    *(points[-1].step for points in self.series.values() if points),
                    *(max(steps) for steps in self.media.values() if steps),
                )
                if s is not None
            ),
            default=None,
        )


MEDIA_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".txt": "text/plain",
    ".json": "application/json",
    ".md": "text/plain",
}


def media_kind(name: str) -> str:
    mime = MEDIA_TYPES.get(Path(name).suffix.lower(), "")
    return (
        mime.split("/", 1)[0]
        if mime.startswith(("image/", "audio/"))
        else "text"
        if mime
        else ""
    )


def obj(value) -> dict:
    return value if isinstance(value, dict) else {}


def integer(value, fallback=None):
    try:
        if type(value) is bool or (isinstance(value, float) and not value.is_integer()):
            return fallback
        return int(value)
    except (ValueError, OverflowError, TypeError):
        return fallback


def number(value) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        return float(value)
    except (ValueError, OverflowError):
        return None


def timestamp(value) -> float | None:
    n = number(value)
    if n is None and isinstance(value, str):
        try:
            date_time = datetime.fromisoformat(value)
            n = (
                date_time if date_time.tzinfo else date_time.replace(tzinfo=UTC)
            ).timestamp()
        except (ValueError, OSError, OverflowError):
            return None
    if n is None or not math.isfinite(n):
        return None
    while abs(n) >= 1e11:
        n /= 1000
    return n


def iso(value) -> str:
    t = timestamp(value)
    if t is None:
        return ""
    try:
        return datetime.fromtimestamp(t, UTC).isoformat()
    except (ValueError, OverflowError, OSError):
        return ""


def run_state(value) -> str:
    raw = str(value).lower().removeprefix("run_state_")
    if raw in ("error", "failed", "crash", "crashed", "-1"):
        return "crashed"
    if raw in ("completed", "success", "finished", "1"):
        return "finished"
    if raw in ("running", "0"):
        return "running"
    if raw in ("aborted", "stopped", "killed", "canceled", "cancelled"):
        return "aborted"
    return "unknown"


def latest_point_timestamp(series: Mapping[str, tuple[Point, ...]]) -> float | None:
    return max(
        (
            point.timestamp
            for points in series.values()
            for point in points
            if point.timestamp is not None
        ),
        default=None,
    )


def active_run_state(
    value: object, finished_at: float | None, last_active: float | None, now: float
) -> str:
    state = run_state(value)
    if (
        state == "running"
        and finished_at is None
        and last_active is not None
        and now - last_active > STALE_RUNNING_SECONDS
    ):
        return run_state("stopped")
    return state


def _redact(value: str, secrets: tuple[str, ...], mapping_key: bool = False) -> str:
    for secret in filter(None, secrets):
        if not mapping_key or len(secret) >= 8:
            value = value.replace(secret, "••••••••")
        elif secret == value:
            value = "••••••••"
    return value


def clean(value, secrets: tuple[str, ...] = (), depth: int = 0):
    if depth > 32:
        return None
    if isinstance(value, dict):
        return {
            _redact(str(k), secrets, mapping_key=True): clean(v, secrets, depth + 1)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [clean(v, secrets, depth + 1) for v in value]
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    if isinstance(value, str):
        return _redact(value, secrets)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    return value if isinstance(value, (int, bool)) else None
