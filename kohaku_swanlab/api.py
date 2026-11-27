from __future__ import annotations

from typing import Annotated, Literal, TypeAlias

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from kohakuterrarium.api.auth.models import User
from kohakuterrarium.api.ext import get_auth_config, require_user
from pydantic import BaseModel, ConfigDict, Field

from .local_reader import local_media
from .media_response import SampleFileResponse
from .models import MEDIA_TYPES, media_kind
from .service import Service, run_json
from .settings import Scope, SwanLabError, load_settings

router = APIRouter()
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
    return HTTPException(exc.status, str(exc))


def _service(
    request: Request, user: Annotated[User | None, Depends(require_user)]
) -> Service:
    cfg = get_auth_config(request)
    scope = Scope(
        cfg.multi_user_enabled,
        user.id if user else None,
        bool(user and user.role == "admin"),
    )
    try:
        return Service(scope, load_settings(scope))
    except SwanLabError as exc:
        raise _error(exc) from None


Reader: TypeAlias = Annotated[Service, Depends(_service)]


@router.get("/projects")
def projects(
    service: Reader, source: Literal["auto", "local", "cloud"] = "auto"
) -> dict:
    try:
        return service.json({"projects": service.projects(source)})
    except SwanLabError as exc:
        raise _error(exc) from None


@router.get("/runs")
def runs(
    service: Reader,
    source: Source,
    project: Identifier,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict:
    try:
        return service.json(
            {
                "project": project,
                "runs": [run_json(run) for run in service.runs(source, project, limit)],
            }
        )
    except SwanLabError as exc:
        raise _error(exc) from None


@router.post("/compare")
def compare(body: CompareRequest, service: Reader) -> dict:
    try:
        return service.json(
            service.compare(
                body.source,
                body.project,
                body.run_ids,
                body.keys,
                body.max_points,
                body.x_axis,
            )
        )
    except SwanLabError as exc:
        raise _error(exc) from None


@router.get("/samples")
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
