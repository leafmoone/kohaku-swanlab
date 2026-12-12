from __future__ import annotations

import json
import logging
import weakref
from typing import Any

from kohakuterrarium.api.auth.engine_pool import user_id_for_session_dir
from kohakuterrarium.modules.tool.base import (
    BaseTool,
    ExecutionMode,
    ToolContext,
    ToolResult,
)
from kohakuterrarium.terrarium.channels.channels import TERRARIUM_ENGINE_KEY

from .analysis import config_diff
from .cache import offload
from .service import Service, run_json
from .settings import API_DOMAIN, Scope, SwanLabError, allowed_roots, load_settings

LOG = logging.getLogger(__name__)
QUERY = ("projects", "runs", "run_detail", "compare_configs", "tail_logs")
METRICS = ("series_keys", "curves", "diagnose", "samples")


def _scope(context: ToolContext) -> Scope:
    engine = (
        context.environment.get(TERRARIUM_ENGINE_KEY)
        if context.environment is not None
        else None
    )
    if isinstance(engine, weakref.ReferenceType):
        engine = engine()
        if engine is None:
            raise SwanLabError("SwanLab cannot resolve this creature's user scope", 403)
    if engine is not None:
        session_dir = getattr(engine, "_session_dir", None)
        if session_dir:
            isolated, uid = user_id_for_session_dir(session_dir)
            if uid is not None:
                return Scope(True, uid, bool(engine.host_resources))
            if isolated and not engine.host_resources:
                raise SwanLabError("Sign in to use SwanLab from this creature", 403)
        if not engine.host_resources:
            raise SwanLabError("SwanLab cannot resolve this creature's user scope", 403)
    return Scope(workspace=context.working_dir)


class _Reader(BaseTool):
    needs_context = True
    _name = ""
    _description = ""
    actions: tuple[str, ...] = ()
    fields: tuple[str, ...] = ()

    @property
    def execution_mode(self) -> ExecutionMode:
        return ExecutionMode.DIRECT

    @property
    def tool_name(self) -> str:
        return self._name

    @property
    def description(self) -> str:
        return self._description

    def get_parameters_schema(self) -> dict:
        types: dict[str, Any] = {
            "action": {"type": "string", "enum": list(self.actions)},
            "run_ids": {"type": "array", "items": {"type": "string"}},
            "keys": {"type": "array", "items": {"type": "string"}},
        }
        types.update(
            {key: {"type": "integer"} for key in ("limit", "step", "max_points")}
        )
        return {
            "type": "object",
            "properties": {
                key: types.get(key, {"type": "string"})
                for key in ("action", "source", "project", "run_ids", *self.fields)
            },
            "required": ["action"],
            "additionalProperties": False,
        }

    async def _execute(self, args: dict[str, Any], **kwargs: Any) -> ToolResult:
        context = kwargs.get("context")
        if context is None:
            return ToolResult(error="SwanLab requires a creature context")
        try:
            return await offload(self._read, args, context)
        except SwanLabError as exc:
            return ToolResult(error=str(exc))
        except Exception as exc:  # noqa: BLE001 - Never let the framework echo upstream error text.
            LOG.error(
                "SwanLab tool %s failed with %s", self.tool_name, type(exc).__name__
            )
            return ToolResult(error="Could not complete the SwanLab query")

    def _read(self, args: dict, context: ToolContext) -> ToolResult:
        action = args.get("action")
        if action not in self.actions or set(args) - set(
            self.get_parameters_schema()["properties"]
        ):
            raise SwanLabError("Invalid SwanLab action or arguments")
        scope = _scope(context)
        service = Service(scope, load_settings(scope))
        source = service.source(args.get("source", "auto"))
        if source == "local" and context.path_guard:
            for root in allowed_roots(service.settings, scope):
                if root.exists() and context.path_guard.check(str(root)):
                    raise SwanLabError(
                        "SwanLab local roots are outside the creature's allowed workspace",
                        403,
                    )
        project = args.get("project", "")
        ids = _names(args, "run_ids", 16) or []
        if action != "projects" and (
            not isinstance(project, str) or not project or len(project) > 1024
        ):
            raise SwanLabError("A project is required")
        if (
            action not in ("projects", "runs", "compare_configs", "curves", "diagnose")
            and len(ids) != 1
        ):
            raise SwanLabError("This action requires exactly one run ID in run_ids")
        if action == "projects":
            data = {"projects": service.projects(source)}
        elif action == "runs":
            limit = _bound(args, "limit", 15, 1, 50)
            data = {
                "project": project,
                "runs": [run_json(run) for run in service.full_runs(source, project, limit)],
            }
        elif action == "run_detail":
            data = run_json(
                service.selected_runs(source, project, ids, read_series=False)[0]
            )
        elif action == "compare_configs":
            runs = service.selected_runs(
                source, project, ids, read_series=False, read_keys=False
            )
            data = config_diff({run.run_id: run.config for run in runs})
        elif action == "tail_logs":
            level = args.get("level", "ALL")
            if level not in ("ALL", "ERROR"):
                raise SwanLabError("Log level must be ALL or ERROR")
            data = service.logs(
                source, project, ids[0], level, _bound(args, "limit", 40, 1, 250)
            )
        elif action == "series_keys":
            run = service.selected_runs(source, project, ids, read_series=False)[0]
            data = {
                "run_id": run.run_id,
                "scalar_keys": sorted(run.series),
                "media_keys": sorted(run.media),
            }
        elif action == "samples":
            keys = _names(args, "keys", 1)
            step = args.get("step")
            if not keys or (step is not None and type(step) is not int):
                raise SwanLabError(
                    "Provide one media key in keys and an optional integer step"
                )
            data = service.samples(source, project, ids[0], keys[0], step)
        else:
            cap = _bound(args, "max_points", 120, 2, 1000)
            comparison = service.compare(
                source, project, ids, _names(args, "keys", 64), cap, "step"
            )
            fields = (
                ("diagnostics", "markdown_brief")
                if action == "diagnose"
                else ("curves", "selected_keys", "runs")
            )
            data = {key: comparison[key] for key in fields}
        return ToolResult(
            output=json.dumps(
                service.json(data),
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            ),
            exit_code=0,
        )


def _names(args: dict, field: str, limit: int) -> list[str] | None:
    if field not in args:
        return None
    value = args[field]
    if (
        not isinstance(value, list)
        or len(value) > limit
        or not all(isinstance(name, str) and 0 < len(name) <= 1024 for name in value)
    ):
        raise SwanLabError(f"{field} must be a list of up to {limit} non-empty strings")
    return value


def _bound(args: dict, field: str, default: int, low: int, high: int) -> int:
    value = args.get(field, default)
    if type(value) is not int or not low <= value <= high:
        raise SwanLabError(f"{field} must be an integer between {low} and {high}")
    return value


class SwanLabQuery(_Reader):
    network_hosts: tuple[str, ...] = (API_DOMAIN,)
    _name = "swanlab_query"
    _description = "Read SwanLab runs, configs and logs."
    actions = QUERY
    fields = ("limit", "level")


class SwanLabMetrics(_Reader):
    network_hosts: tuple[str, ...] = (API_DOMAIN,)
    _name = "swanlab_metrics"
    _description = "Read SwanLab curves, diagnostics and samples."
    actions = METRICS
    fields = ("keys", "step", "max_points")
