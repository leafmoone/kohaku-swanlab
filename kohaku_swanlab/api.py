from __future__ import annotations

import asyncio
import csv
import io
import time
from contextlib import asynccontextmanager
from functools import wraps
from typing import Annotated, Literal, TypeAlias
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from kohakuterrarium.api.auth.models import User
from kohakuterrarium.api.ext import get_auth_config, require_user
from pydantic import BaseModel, ConfigDict, Field

from .cache import DEADLINE, REQUEST, offload, remaining, trace
from .local_reader import local_media
from .media_response import SampleFileResponse
from .models import MEDIA_TYPES, media_kind
from .service import Service, run_json, run_list_json
from .settings import Scope, SwanLabError


def _prime_public(multi_user):
    # Prime only public preferences before ASGI starts serving. Never scan runs or log in here.
    from .settings import settings_path

    scopes = [Scope()]
    if multi_user:
        base = settings_path(Scope()).parent.parent
        scopes = [
            Scope(True, int(p.name[5:]), False)
            for p in base.glob("user-*")
            if p.name[5:].isascii()
            and p.name[5:].isdigit()
            and len(p.name) < 24
            and p.is_dir()
            and p.resolve() == p
            and not (p / "settings.json").is_symlink()
        ]
    for scope in scopes:
        try:
            Service.open(scope)
        except SwanLabError:
            # Invalid/inaccessible preferences are reported to their owner, not to other users.
            continue


@asynccontextmanager
async def _lifespan(app):
    auth = getattr(app.state, "auth_config", None)
    if auth is not None:
        await offload(_prime_public, auth.multi_user_enabled, config=True)
    yield


router = APIRouter(lifespan=_lifespan)
Source: TypeAlias = Literal["local", "cloud"]
Axis: TypeAlias = Literal["step", "timestamp", "time", "relative_time", "wall_time"]
Identifier: TypeAlias = Annotated[str, Field(min_length=1, max_length=1024)]


class CompareRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Source
    project: Identifier
    run_ids: Annotated[list[Identifier], Field(min_length=1, max_length=16)]
    keys: Annotated[list[Identifier], Field(max_length=128)] | None = None
    max_points: Annotated[int, Field(ge=2, le=5000)] = 600
    x_axis: Axis = "step"


def _error(exc: SwanLabError) -> HTTPException:
    return HTTPException(exc.status, str(exc), headers={"X-Request-ID": REQUEST.get()})


async def _service(
    request: Request, user: Annotated[User | None, Depends(require_user)]
) -> Service:
    def open_service():
        cfg = get_auth_config(request)
        return Service.open(
            Scope(
                cfg.multi_user_enabled,
                user.id if user else None,
                bool(user and user.role == "admin"),
            )
        )

    try:
        REQUEST.set(uuid4().hex)
        DEADLINE.set(0.0)
        if request.url.path.endswith(("/compare", "/compare/export.csv")):
            DEADLINE.set(time.monotonic() + 12)
            return await asyncio.wait_for(
                offload(open_service, config=True), remaining()
            )
        return await offload(open_service, config=True)
    except TimeoutError:
        raise HTTPException(504, "SwanLab compare deadline exceeded") from None
    except SwanLabError as exc:
        raise _error(exc) from None


Reader: TypeAlias = Annotated[Service, Depends(_service)]


def _route(fn):
    @wraps(fn)
    async def wrapped(*args, **kwargs):
        start = time.monotonic()

        def respond():
            try:
                result = fn(*args, **kwargs)
            except HTTPException:
                trace("api", fn.__name__, start, outcome="error")
                raise
            response = JSONResponse(result) if isinstance(result, dict) else result
            response.headers["X-Request-ID"] = REQUEST.get()
            return response

        try:
            if DEADLINE.get():
                return await asyncio.wait_for(offload(respond), remaining())
            return await offload(respond)
        except TimeoutError:
            raise _error(
                SwanLabError("SwanLab compare deadline exceeded", 504)
            ) from None
        except SwanLabError as exc:
            raise _error(exc) from None

    return wrapped


@router.get("/projects")
@_route
def projects(
    service: Reader, source: Literal["auto", "local", "cloud"] = "auto"
) -> dict:
    try:
        return service.json({"projects": service.projects(source)})
    except SwanLabError as exc:
        raise _error(exc) from None


@router.get("/runs")
@_route
def runs(
    service: Reader,
    source: Source,
    project: Identifier,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    view: Literal["full", "list"] = "full",
) -> dict:
    try:
        project_run, read_runs = (
            (run_list_json, service.runs)
            if view == "list"
            else (run_json, service.full_runs)
        )
        return service.json(
            {
                "project": project,
                "runs": [project_run(run) for run in read_runs(source, project, limit)],
            }
        )
    except SwanLabError as exc:
        raise _error(exc) from None


@router.get("/compare")
@_route
def compare_query(
    service: Reader,
    source: Source,
    project: Identifier,
    run_ids: Annotated[list[Identifier], Query(min_length=1, max_length=16)],
    keys: Annotated[list[Identifier] | None, Query(max_length=128)] = None,
    max_points: Annotated[int, Query(ge=2, le=5000)] = 600,
    x_axis: Axis = "step",
) -> dict:
    try:
        return service.json(
            service.compare(source, project, run_ids, keys, max_points, x_axis)
        )
    except SwanLabError as exc:
        raise _error(exc) from None


def _comparison(body: CompareRequest, service: Service) -> dict:
    return service.json(service.compare(**body.model_dump()))


@router.post("/compare")
@_route
def compare(body: CompareRequest, service: Reader) -> dict:
    return _comparison(body, service)


@router.post("/compare/export.csv")
@_route
def export_csv(body: CompareRequest, service: Reader) -> Response:
    result = _comparison(body, service)
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(("run_id", "metric", "step", "time", "value"))
    for metric, curves in result["curves"].items():
        for run_id, curve in curves.items():
            writer.writerows(
                (run_id, metric, p["step"], p["timestamp"], p["value"])
                for p in curve["points"]
            )
    return Response(
        output.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": 'attachment; filename="swanlab-compare.csv"',
            "Cache-Control": "private, no-store",
        },
    )


@router.get("/samples")
@_route
def samples(
    service: Reader,
    source: Source,
    project: Identifier,
    run_id: Identifier,
    key: Identifier,
    step: int | None = None,
) -> dict:
    try:
        return service.json(service.samples(source, project, run_id, key, step))
    except SwanLabError as exc:
        raise _error(exc) from None


@router.get("/local-media")
@_route
def media(
    service: Reader, project: Identifier, run_id: Identifier, rel: Identifier
) -> FileResponse:
    try:
        path = local_media(service.local_run(project, run_id), rel)
    except SwanLabError as exc:
        raise _error(exc) from None
    return SampleFileResponse(
        path,
        secret=service.key if media_kind(path.name) == "text" else "",
        media_type=MEDIA_TYPES[path.suffix.lower()],
        headers={
            "Cache-Control": "private, no-cache",
            "Vary": "Cookie, Authorization",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
        },
    )


@router.get("/logs")
@_route
def logs(
    service: Reader,
    source: Source,
    project: Identifier,
    run_id: Identifier,
    level: Literal["ALL", "ERROR"] = "ALL",
    tail: Annotated[int, Query(ge=1, le=1000)] = 120,
) -> dict:
    try:
        return service.json(service.logs(source, project, run_id, level, tail))
    except SwanLabError as exc:
        raise _error(exc) from None
