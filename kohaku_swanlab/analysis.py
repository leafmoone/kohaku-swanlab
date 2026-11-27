from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class Point:
    step: int
    value: float
    timestamp: float | None = None

    def json(self) -> dict:
        return {
            "step": self.step,
            "value": self.value if math.isfinite(self.value) else None,
            "timestamp": self.timestamp,
        }


@dataclass(frozen=True, slots=True)
class Finding:
    kind: str
    severity: str
    metric: str
    step: int | None
    detail: str


LEVEL = {"ok": 0, "warn": 1, "danger": 2}


def worst(levels) -> str:
    return max(levels, key=LEVEL.__getitem__, default="ok")


def stats(points: tuple[Point, ...]) -> dict:
    finite = [p for p in points if math.isfinite(p.value)]
    low = min(finite, key=lambda p: p.value, default=None)
    latest = points[-1] if points else None
    return {
        "min": low.value if low else None,
        "max": max((p.value for p in finite), default=None),
        "latest": latest.json()["value"] if latest else None,
        "min_step": low.step if low else None,
        "latest_step": latest.step if latest else None,
    }


def lttb(
    points: tuple[Point, ...], limit: int, x_axis: str = "step"
) -> tuple[Point, ...]:
    n = len(points)
    if n <= limit:
        return points
    if limit < 2:
        return points[:limit]
    # Endpoints, global finite extrema and nonfinite gap markers take precedence over triangle candidates.
    must = dict.fromkeys((0, n - 1))
    finite = [i for i, p in enumerate(points) if math.isfinite(p.value)]
    if finite:
        for fn in (min, max):
            must[fn(finite, key=lambda i: points[i].value)] = None
    for i, point in enumerate(points):
        if not math.isfinite(point.value) and (
            i == 0 or math.isfinite(points[i - 1].value)
        ):
            must[i] = None
    chosen = set(list(must)[:limit])
    remaining = limit - len(chosen)
    if not remaining:
        return tuple(points[i] for i in sorted(chosen))

    def x(i: int) -> float:
        t = points[i].timestamp
        return (
            t
            if x_axis in ("time", "timestamp", "relative_time", "wall_time")
            and t is not None
            else points[i].step
        )

    def y(i: int) -> float:
        return points[i].value / scale if math.isfinite(points[i].value) else 0.0

    scale = max((abs(points[i].value) for i in finite), default=1.0) or 1.0
    candidates = [i for i in range(1, n - 1) if i not in chosen]
    previous = 0
    width = len(candidates) / remaining
    for bucket in range(remaining):
        start, stop, end = (
            min(len(candidates), int(k * width)) for k in range(bucket, bucket + 3)
        )
        upcoming = candidates[stop:end] or [n - 1]
        avg_x = sum(x(i) / len(upcoming) for i in upcoming)
        avg_y = sum(y(i) / len(upcoming) for i in upcoming)
        px, py = x(previous), y(previous)
        previous = max(
            candidates[start:stop],
            key=lambda i: abs((px - avg_x) * (y(i) - py) - (px - x(i)) * (avg_y - py)),
        )
        chosen.add(previous)
    return tuple(points[i] for i in sorted(chosen))


def unwrap(value: Any, depth: int = 0) -> Any:
    if depth > 32:
        return None
    if isinstance(value, dict):
        if "value" in value and set(value) <= {"value", "desc", "description"}:
            return unwrap(value["value"], depth + 1)
        return {str(k): unwrap(v, depth + 1) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [unwrap(v, depth + 1) for v in value]
    return value


def flatten(value: dict, prefix: str = "") -> dict:
    out = {}
    for key, item in ((str(k), unwrap(v)) for k, v in value.items()):
        path = f"{prefix}.{key}" if prefix else key
        if isinstance(item, dict) and item:
            out.update(flatten(item, path))
        else:
            out[path] = item
    return out


def config_diff(configs: dict[str, dict]) -> dict:
    flat = {run: flatten(config) for run, config in configs.items()}
    rows = []
    for key in sorted({k for config in flat.values() for k in config}):
        values = {run: config.get(key) for run, config in flat.items()}
        first = next(iter(values.values()))
        changed = (
            any(type(v) is not type(first) or v != first for v in values.values())
            or len({key in config for config in flat.values()}) > 1
        )
        rows.append({"key": key, "changed": changed, "values": values})
    return {
        "all_keys": rows,
        "changed_keys": [
            {"key": row["key"], "values": row["values"]}
            for row in rows
            if row["changed"]
        ],
    }


def _validation(key: str) -> bool:
    return any(
        part in ("val", "valid", "validation", "eval", "test")
        for part in key.lower().replace("_", "/").replace("-", "/").split("/")
    )


def primary_key(keys) -> str:
    return min(
        keys, key=lambda k: ("loss" not in k.lower(), _validation(k), k), default=""
    )


def diagnose_run(state: str, series: dict[str, tuple[Point, ...]]) -> dict:
    from statistics import median

    findings = []
    latest = max(
        (points[-1].step for points in series.values() if points), default=None
    )
    if state == "crashed":
        findings.append(
            Finding("crashed", "danger", "", latest, "SwanLab recorded a crashed run.")
        )
    for key, points in sorted(series.items()):
        bad = [p for p in points if not math.isfinite(p.value)]
        if bad:
            findings.append(
                Finding(
                    "nan_inf",
                    "danger",
                    key,
                    bad[0].step,
                    f"{len(bad)} nonfinite sample(s).",
                )
            )
        if "loss" not in key.lower():
            continue
        finite = [p for p in points if math.isfinite(p.value)]
        for i in range(5, len(finite)):
            window = [p.value for p in finite[max(0, i - 12) : i]]
            center = median(window)
            mad = median(abs(v - center) for v in window)
            if finite[i].value - center > max(0.5 * abs(center), 8 * mad, 1e-8):
                findings.append(
                    Finding(
                        "loss_spike",
                        "warn",
                        key,
                        finite[i].step,
                        "Loss jumped above its recent median and variability.",
                    )
                )
                break
        if len(finite) >= 12:
            window = [p.value for p in finite[-12:]]
            if max(window) - min(window) <= max(abs(median(window)) * 0.002, 1e-8):
                findings.append(
                    Finding(
                        "plateau",
                        "warn",
                        key,
                        finite[-1].step,
                        "Loss stayed nearly flat across the last 12 samples.",
                    )
                )
    validation = [k for k in series if "loss" in k.lower() and _validation(k)]
    train = primary_key(k for k in series if "loss" in k.lower() and not _validation(k))
    for key in sorted(validation):
        train_steps = {
            p.step: p.value for p in series.get(train, ()) if math.isfinite(p.value)
        }
        pairs = [
            (train_steps[p.step], p.value, p.step)
            for p in series[key]
            if p.step in train_steps and math.isfinite(p.value)
        ][-12:]
        if len(pairs) >= 6:
            old, new = pairs[:3], pairs[-3:]
            a, b = median(p[0] for p in old), median(p[1] for p in old)
            if a - median(p[0] for p in new) > max(0.03 * abs(a), 1e-8) and (
                median(p[1] for p in new) - b > max(0.05 * abs(b), 1e-8)
            ):
                findings.append(
                    Finding(
                        "overfit",
                        "warn",
                        key,
                        new[-1][2],
                        "Validation loss rose while aligned training loss fell.",
                    )
                )
    findings.sort(key=lambda finding: -LEVEL[finding.severity])
    return {
        "level": worst(f.severity for f in findings),
        "findings": [asdict(f) for f in findings],
    }


def markdown_brief(runs: list[dict], diagnostics: dict, changes: int) -> str:
    lines = [f"### SwanLab — {len(runs)} run(s), {changes} changed config key(s)"]
    for run in runs:
        diag = diagnostics[run["run_id"]]
        name = " ".join(run["name"].split()).replace("`", "'")
        issues = (
            ", ".join(dict.fromkeys(f["kind"] for f in diag["findings"]))
            or "no detected anomalies"
        )
        lines.append(f"- `{name}`: **{diag['level']}** — {issues}.")
    return "\n".join(lines)
