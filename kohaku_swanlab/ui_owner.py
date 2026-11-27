from __future__ import annotations

from kohakuterrarium.api.ext import UICallContext
from kohakuterrarium.modules.ui_owner import (
    OwnerArgumentError,
    OwnerForbiddenError,
    UIOwnerMixin,
)

from .cloud_client import CloudClient
from .models import clean
from .service import Service, empty_overview
from .settings import (
    Scope,
    SwanLabError,
    host_value,
    key_value,
    load_settings,
    public_settings,
    save_settings,
)


def _scope(context: UICallContext | None) -> Scope:
    return (
        Scope(context.multi_user, context.user_id, context.is_admin)
        if context
        else Scope()
    )


def _test(service: Service, args: dict) -> dict:
    settings, scope = service.settings, service.scope
    host = host_value(args.get("api_host", settings.api_host), "api_host")
    if scope.multi_user and not scope.is_admin and host != settings.api_host:
        raise SwanLabError("Only administrators can change SwanLab service hosts", 403)
    override = key_value(args.get("api_key", ""))
    key = override or (service.key if host == settings.api_host else "")
    username, ok = "", False
    try:
        with CloudClient(host, key, scope.scope_key) as cloud:
            username = cloud.session(
                force=True, remember=(key == service.key and host == settings.api_host)
            ).username
        ok, message = True, "Connected to SwanLab."
    except SwanLabError as exc:
        message = str(exc)
    # Testing an unsaved credential must not imply it was persisted or selected.
    state = service.state(
        username if key == service.key and host == settings.api_host else ""
    )
    return clean(
        {
            "ok": ok,
            "username": username,
            "api_host": host,
            "message": message,
            "state": state,
        },
        (override, service.key),
    )


class PackageUI(UIOwnerMixin):
    def ui_state(self, context: UICallContext | None = None) -> dict:
        scope = _scope(context)
        try:
            return Service(scope, load_settings(scope)).state()
        except SwanLabError as exc:
            from .settings import Settings

            return {
                "settings": public_settings(Settings(), "", "none", ""),
                "overview": empty_overview(str(exc), "warn"),
            }

    def ui_call(
        self, action: str, args: dict[str, object], context: UICallContext | None = None
    ) -> dict:
        scope = _scope(context)
        try:
            if action == "save_settings":
                state = Service(scope, save_settings(scope, args)).state()
                self.ui_emit(
                    "state", state, user_id=scope.user_id if scope.multi_user else None
                )
                return state
            service = Service(scope, load_settings(scope))
            if action == "test_cloud_connection":
                return _test(service, args)
            if action == "refresh_overview":
                return service.state()
            raise SwanLabError("Unknown SwanLab action")
        except SwanLabError as exc:
            error = OwnerForbiddenError if exc.status == 403 else OwnerArgumentError
            raise error(str(exc)) from None
