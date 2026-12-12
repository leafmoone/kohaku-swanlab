from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from itertools import count
from uuid import uuid4

from kohakuterrarium.api.ext import UICallContext
from kohakuterrarium.modules.ui_owner import (
    OwnerArgumentError,
    OwnerForbiddenError,
    UIOwnerMixin,
)

from .cache import REQUEST, offload, trace
from .cloud_client import CloudClient
from .models import clean, obj
from .service import Service, empty_overview
from .settings import (
    Scope,
    Settings,
    SwanLabError,
    host_value,
    identity_for,
    key_value,
    known_public,
    public_scope,
    public_settings,
    save_settings,
)

_WORKSPACE = Scope().workspace
_SCOPE_EPOCHS = count(time.time_ns() // 1000)


def _scope(context: UICallContext | None) -> Scope:
    return (
        Scope(
            context.multi_user,
            context.user_id,
            context.multi_user and context.is_admin,
            _WORKSPACE,
        )
        if context
        else Scope(workspace=_WORKSPACE)
    )


def _initial(epoch: int = 0):
    return {
        "scopeEpoch": epoch,
        "settings": public_settings(Settings(), "", "none", ""),
        "overview": empty_overview(),
        "overviewState": "loading",
        "overviewUpdatedAt": None,
        "settingsPending": True,
    }


@dataclass
class Slot:
    snapshot: dict = field(default_factory=_initial)
    namespace: tuple = ()
    until: float = 0
    task: asyncio.Task | None = None


def _test(service: Service, args: dict, state: dict) -> dict:
    settings, scope = service.settings, service.scope
    host = host_value(args.get("api_host", settings.api_host), "api_host")
    if scope.multi_user and not scope.is_admin and host != settings.api_host:
        raise SwanLabError("Only administrators can change SwanLab service hosts", 403)
    override = key_value(args.get("api_key", ""))
    key = override or (service.key if host == settings.api_host else "")
    username, ok = "", False
    try:
        saved = key == service.key and host == settings.api_host
        identity = service.identity if saved else identity_for(replace(settings, api_host=host), key)
        with CloudClient(identity, key, scope.scope_key, None) as cloud:
            username = cloud.session(force=True, remember=saved).username
        ok, message = True, "Connected to SwanLab."
    except SwanLabError as exc:
        message = str(exc)
    return obj(
        clean(
            {
                "ok": ok,
                "username": username,
                "api_host": host,
                "message": message,
                "state": state | {"settings": service.public()},
            },
            (override, service.key),
        )
    )


class PackageUI(UIOwnerMixin):
    def __init__(self):
        super().__init__()
        self._slots = OrderedDict()
        self._roles: dict[int, tuple[int, bool, str]] = {}
        self._tasks: set[asyncio.Task] = set()
        self._closed = False

    async def aclose(self):
        self._closed = True
        tasks = tuple(self._tasks)
        self._slots.clear()
        self._roles.clear()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _observe(self, scope, context):
        """Only a new KT entry may advance authority, never an async continuation."""
        if self._closed:
            raise OwnerForbiddenError("SwanLab owner is no longer active")
        if not scope.multi_user:
            return None
        principal = scope.scope_key
        role = (scope.is_admin, context.role)
        previous = self._roles.get(scope.user_id)
        if previous is None or previous[1:] != role:
            self._roles[scope.user_id] = (previous[0] + 1 if previous else 1, *role)
            if previous is not None:
                for key in tuple(self._slots):
                    if key[0] == principal:
                        del self._slots[key]
        return self._roles[scope.user_id]

    def _role_current(self, scope, role):
        return not self._closed and (
            not scope.multi_user or self._roles.get(scope.user_id) == role
        )

    def _current(self, scope, role, key, slot, namespace=None):
        if (
            not self._role_current(scope, role)
            or self._slots.get(key) is not slot
            or public_scope(scope) != key
        ):
            return False
        known = known_public(scope)
        if namespace and slot.namespace and namespace != slot.namespace:
            return False
        identity = namespace or slot.namespace
        return not known or not identity or known[0] == identity

    def _require(self, scope, role, key, slot, namespace=None):
        if not self._current(scope, role, key, slot, namespace):
            raise OwnerForbiddenError(
                "SwanLab settings or access changed; refresh the view"
            )

    def _put_slot(self, key, slot):
        # Expose an opaque generation, never the internal scope key or credential fingerprint.
        previous = self._slots.get(key)
        slot.snapshot["scopeEpoch"] = (
            previous.snapshot["scopeEpoch"]
            if previous and previous.namespace == slot.namespace
            else next(_SCOPE_EPOCHS)
        )
        if key not in self._slots and len(self._slots) >= 128:
            self._slots.popitem(last=False)
        self._slots[key] = slot
        self._slots.move_to_end(key)
        return slot

    def _slot(self, scope):
        key = public_scope(scope)
        known = known_public(scope)
        if (
            key in self._slots
            and known
            and self._slots[key].namespace
            and self._slots[key].namespace != known[0]
        ):
            del self._slots[key]
        if key not in self._slots:
            self._put_slot(
                key,
                Slot(
                    snapshot=_initial()
                    | {"settings": known[1], "settingsPending": False},
                    namespace=known[0],
                )
                if known
                else Slot(),
            )
        self._slots.move_to_end(key)
        return key, self._slots[key]

    def _emit(self, scope, state):
        self.ui_emit(
            "state", state, user_id=scope.user_id if scope.multi_user else None
        )

    def _start(self, scope, role, key, slot, service=None):
        if slot.task is None or slot.task.done():
            if slot.snapshot["overviewUpdatedAt"] is None:
                slot.snapshot = slot.snapshot | {"overviewState": "loading"}
            slot.task = asyncio.create_task(
                self._refresh(scope, role, key, slot, service)
            )
            self._tasks.add(slot.task)
            slot.task.add_done_callback(self._tasks.discard)
        return slot.task

    async def _refresh(self, scope, role, key, slot, service):
        start = time.monotonic()
        REQUEST.set(uuid4().hex)
        try:
            service = service or await offload(Service.open, scope, config=True)
            namespace = service.identity
            if not self._current(scope, role, key, slot, namespace):
                return
            if slot.namespace != namespace:
                slot.namespace = namespace
                slot.snapshot = _initial(slot.snapshot["scopeEpoch"]) | {
                    "settings": service.public(),
                    "settingsPending": False,
                }
                self._emit(scope, slot.snapshot)
            state = await offload(service.state)
            if not self._current(scope, role, key, slot):
                return
            slot.snapshot = state | {
                "scopeEpoch": slot.snapshot["scopeEpoch"],
                "settingsPending": False,
                "overviewState": "ready",
                "overviewUpdatedAt": time.time(),
            }
            slot.until = time.monotonic() + service.settings.poll_interval_sec
        except Exception as exc:  # noqa: BLE001 - Background failures must not leak upstream or filesystem details.
            if not self._current(scope, role, key, slot):
                return
            status = exc.status if isinstance(exc, SwanLabError) else 500
            msg = (
                str(exc)
                if isinstance(exc, SwanLabError)
                else "Could not read SwanLab overview"
            )
            overview = (
                slot.snapshot["overview"]
                if slot.snapshot["overviewUpdatedAt"] and status not in (401, 403)
                else empty_overview(msg, "warn")
            )
            slot.snapshot = slot.snapshot | {
                "overviewState": "degraded",
                "overview": overview,
                "overviewUpdatedAt": slot.snapshot["overviewUpdatedAt"]
                if status not in (401, 403)
                else None,
            }
            if status == 401:
                slot.snapshot["settings"] = slot.snapshot["settings"] | {
                    "cloud_username": ""
                }
            if status == 403 and service is not None:
                slot.until = time.monotonic() + service.settings.poll_interval_sec
            else:
                slot.until = 0 if status == 401 else time.monotonic() + 2
            await offload(lambda: trace("owner", "overview", start, outcome="degraded"))
        if self._current(scope, role, key, slot):
            self._emit(scope, slot.snapshot)
            return True
        return False

    async def ui_state(self, context: UICallContext | None = None) -> dict:
        scope = _scope(context)
        try:
            role = self._observe(scope, context)
            key, slot = self._slot(scope)
        except SwanLabError as exc:
            return _initial() | {
                "overviewState": "degraded",
                "overview": empty_overview(str(exc), "warn"),
            }
        if time.monotonic() >= slot.until:
            self._start(scope, role, key, slot)
        return slot.snapshot

    async def ui_call(
        self, action: str, args: dict[str, object], context: UICallContext | None = None
    ) -> dict:
        scope = _scope(context)
        try:
            role = self._observe(scope, context)
            key, slot = self._slot(scope)
            if action == "save_settings":

                def check_save():
                    if not self._role_current(scope, role):
                        raise OwnerForbiddenError(
                            "SwanLab access changed while saving settings"
                        )

                def persist():
                    check_save()
                    return Service.from_settings(
                        scope, save_settings(scope, args, before_commit=check_save)
                    )

                service = await offload(persist, config=True)
                # The durable save may already have committed. It cannot renew a revoked UI grant.
                check_save()
                key = public_scope(scope)
                if key[-1] != service.settings.credential_era or (
                    (known := known_public(scope)) and known[0] != service.identity
                ):
                    raise OwnerForbiddenError(
                        "SwanLab settings changed while saving; refresh the view"
                    )
                # Install only under the generation we validated, even if a worker commits another save.
                slot = self._put_slot(
                    key,
                    Slot(
                        snapshot=_initial()
                        | {"settings": service.public(), "settingsPending": False},
                        namespace=service.identity,
                    ),
                )
                self._require(scope, role, key, slot, service.identity)
                self._emit(scope, slot.snapshot)
                self._start(scope, role, key, slot, service)
                return slot.snapshot
            if action == "refresh_overview":
                if (
                    not args.get("force", True)
                    and time.monotonic() < slot.until
                    and slot.snapshot["overviewState"] in ("ready", "degraded")
                ):
                    return slot.snapshot
                namespace = slot.namespace
                task = self._start(scope, role, key, slot)
                published = await asyncio.shield(task)
                self._require(scope, role, key, slot, namespace)
                if not published or slot.task is not task:
                    raise OwnerForbiddenError("SwanLab refresh was superseded")
                return slot.snapshot
            if action == "test_cloud_connection":
                service = await offload(Service.open, scope, config=True)
                self._require(scope, role, key, slot, service.identity)
                snapshot = slot.snapshot
                result = await offload(_test, service, args, snapshot)
                self._require(scope, role, key, slot, service.identity)
                if snapshot is not slot.snapshot:
                    snapshot = slot.snapshot
                    result["state"] = await offload(
                        clean,
                        snapshot,
                        (service.key, key_value(args.get("api_key", ""))),
                    )
                    self._require(scope, role, key, slot, service.identity)
                    if snapshot is not slot.snapshot:
                        raise OwnerForbiddenError(
                            "SwanLab state changed during the connection test; retry"
                        )
                return result
            raise SwanLabError("Unknown SwanLab action")
        except SwanLabError as exc:
            error = (
                OwnerForbiddenError if exc.status in (401, 403) else OwnerArgumentError
            )
            raise error(str(exc)) from None
