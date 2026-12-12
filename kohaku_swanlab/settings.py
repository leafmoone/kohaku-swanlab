from __future__ import annotations

import json
import netrc
import os
from collections import OrderedDict
from dataclasses import asdict, dataclass, field, replace
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock
from typing import NamedTuple
from urllib.parse import urlsplit

from kohakuterrarium.utils.config_dir import config_dir

API_DOMAIN = "api.swanlab.cn"
API_HOST = f"https://{API_DOMAIN}"
WEB_HOST = "https://swanlab.cn"
_LOCK = Lock()
_PUBLIC_LOCK = Lock()
_PUBLIC = OrderedDict()
_GENERATIONS = {}


def public_scope(scope):
    user, root = scope.scope_key, os.environ.get("KT_CONFIG_DIR")
    return (
        user,
        scope.multi_user and scope.is_admin,
        scope.workspace,
        root,
        _GENERATIONS.get((user, root), 0),
    )


def known_public(scope):
    with _PUBLIC_LOCK:
        return _PUBLIC.get(public_scope(scope))


class Identity(NamedTuple):
    era: int
    host: str
    source: str
    project: str
    key_digest: bytes


def identity_for(settings: Settings, key: str) -> Identity:
    return Identity(
        settings.credential_era,
        settings.api_host,
        settings.active_source,
        settings.active_project,
        sha256(key.encode()).digest(),
    )


def remember_public(scope: Scope, settings: Settings, key: str, source: str, identity: Identity) -> None:
    from .models import clean, obj

    slot = public_scope(scope)
    if settings.credential_era < slot[-1]:
        return
    with _PUBLIC_LOCK:
        old = _PUBLIC.get(slot)
        if old and (old[0] == identity or old[0][0] > identity[0]):
            return
    value = obj(clean(public_settings(settings, key, source, ""), (key,)))
    with _PUBLIC_LOCK:
        old = _PUBLIC.get(slot)
        if not old or old[0][0] <= identity[0]:
            _PUBLIC[slot] = identity, value
            _PUBLIC.move_to_end(slot)
            if len(_PUBLIC) > 256:
                _PUBLIC.popitem(last=False)


class SwanLabError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True, slots=True)
class Scope:
    multi_user: bool = False
    user_id: int | None = None
    is_admin: bool = False
    workspace: Path = field(default_factory=Path.cwd)

    @property
    def scope_key(self) -> str:
        if not self.multi_user:
            return "shared"
        if type(self.user_id) is not int or self.user_id < 1:
            raise SwanLabError("Sign in to access SwanLab settings", 403)
        return f"user-{self.user_id}"

    @property
    def default_root(self) -> Path:
        return self.workspace.resolve() / "swanlog"


@dataclass(frozen=True, slots=True)
class Settings:
    default_source: str = "local"
    api_host: str = API_HOST
    web_host: str = WEB_HOST
    api_key: str = field(default="", repr=False)
    local_roots: tuple[str, ...] = ()
    active_source: str = "local"
    active_project: str = ""
    poll_interval_sec: int = 15
    credential_era: int = 0


def source_name(value: object) -> str:
    if value not in ("local", "cloud"):
        raise SwanLabError("Source must be local or cloud")
    return str(value)


def host_value(value: object, label: str) -> str:
    try:
        if not isinstance(value, str) or any(
            c.isspace() or c == "\\" for c in value.strip()
        ):
            raise ValueError
        parsed = urlsplit(value.strip())
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username is not None
            or parsed.query
            or parsed.fragment
            or parsed.path not in ("", "/")
        ):
            raise ValueError
        _ = parsed.port
    except ValueError:
        raise SwanLabError(
            f"{label} must be an HTTP(S) origin without credentials"
        ) from None
    return f"{parsed.scheme}://{parsed.netloc.lower()}"


def key_value(value: object) -> str:
    if (
        not isinstance(value, str)
        or len(value) > 4096
        or any(not 33 <= ord(c) <= 126 for c in value.strip())
    ):
        raise SwanLabError("Invalid SwanLab API key")
    return value.strip()


def _resolve_root(raw: str, scope: Scope) -> Path:
    try:
        path = (scope.workspace / raw).resolve()
    except (ValueError, OSError, RuntimeError):
        raise SwanLabError("Invalid local root") from None
    if (
        scope.multi_user
        and not scope.is_admin
        and not path.is_relative_to(scope.default_root)
    ):
        raise SwanLabError(
            "Custom local roots must be inside the server swanlog directory", 403
        )
    return path


def allowed_roots(settings: Settings, scope: Scope) -> tuple[Path, ...]:
    default = scope.default_root
    roots = [default] if default == default.resolve() else []
    if scope.multi_user and not scope.is_admin:
        roots.extend(
            p
            for raw in settings.local_roots
            if (p := _resolve_root(raw, scope)) not in roots
        )
    else:
        roots.extend(_resolve_root(raw, scope) for raw in settings.local_roots)
    return tuple(dict.fromkeys(roots))


def update_settings(current: Settings, payload: dict, scope: Scope) -> Settings:
    if not isinstance(payload, dict):
        raise SwanLabError("Settings must be an object")
    merged = asdict(current)
    for name in ("default_source", "active_source"):
        if name in payload:
            merged[name] = source_name(payload[name])
    if "default_source" in payload and "active_source" not in payload:
        merged["active_source"] = merged["default_source"]
    for name, default in (("api_host", API_HOST), ("web_host", WEB_HOST)):
        if name in payload:
            host = host_value(payload[name], name)
            if scope.multi_user and not scope.is_admin and host != default:
                raise SwanLabError(
                    "Only administrators can change SwanLab service hosts", 403
                )
            merged[name] = host
    if merged["api_host"] != current.api_host:
        merged["api_key"] = ""
    if "api_key" in payload:
        key = key_value(payload["api_key"])
        if key:
            merged["api_key"] = key
    clear = payload.get("clear_api_key", False)
    if not isinstance(clear, bool):
        raise SwanLabError("clear_api_key must be a boolean")
    if clear:
        merged["api_key"] = ""
    if "local_roots" in payload:
        roots = payload["local_roots"]
        if (
            not isinstance(roots, (list, tuple))
            or len(roots) > 64
            or not all(isinstance(root, str) and root.strip() for root in roots)
        ):
            raise SwanLabError(
                "local_roots must be a list of up to 64 non-empty strings"
            )
        for root in roots:
            _resolve_root(root.strip(), scope)
        merged["local_roots"] = tuple(dict.fromkeys(root.strip() for root in roots))
    if "active_project" in payload:
        project = payload["active_project"]
        if not isinstance(project, str) or len(project) > 1024:
            raise SwanLabError("Invalid active project")
        merged["active_project"] = project
    if "poll_interval_sec" in payload:
        period = payload["poll_interval_sec"]
        if type(period) is not int or not 5 <= period <= 120:
            raise SwanLabError(
                "Poll interval must be an integer between 5 and 120 seconds"
            )
        merged["poll_interval_sec"] = period
    return Settings(**merged)


def settings_path(scope: Scope) -> Path:
    return config_dir() / "kohaku-swanlab" / scope.scope_key / "settings.json"


def load_settings(scope: Scope) -> Settings:
    path = settings_path(scope)
    try:
        payload = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return Settings()
    except (OSError, ValueError):
        raise SwanLabError("Could not read SwanLab settings", 500) from None
    settings = update_settings(Settings(), payload, scope)
    era = payload.get("credential_era", 0)
    if type(era) is not int or era < 0:
        raise SwanLabError("Could not read SwanLab settings", 500)
    return replace(settings, credential_era=era)


def save_settings(scope: Scope, payload: dict, *, before_commit=None) -> Settings:
    with _LOCK:
        settings = update_settings(load_settings(scope), payload, scope)
        if (
            settings.api_key
            and key_value(payload.get("api_key", ""))
            and payload.get("default_source") != "local"
            and not settings.local_roots
        ):
            settings = replace(settings, default_source="cloud", active_source="cloud")
        settings = replace(settings, credential_era=settings.credential_era + 1)
        path = settings_path(scope)
        temporary = None
        try:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=path.parent, delete=False
            ) as stream:
                temporary = Path(stream.name)
                temporary.chmod(0o600)
                json.dump(asdict(settings), stream, ensure_ascii=False)
            if before_commit is not None:
                before_commit()
            temporary.replace(path)
        except OSError:
            raise SwanLabError("Could not save SwanLab settings", 500) from None
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        _GENERATIONS[scope.scope_key, os.environ.get("KT_CONFIG_DIR")] = (
            settings.credential_era
        )
        return settings


def credentials(settings: Settings, scope: Scope) -> tuple[str, str]:
    if settings.api_key:
        return settings.api_key, "saved"
    if scope.multi_user:
        return "", "none"
    if settings.api_host == API_HOST and (
        key := os.environ.get("SWANLAB_API_KEY", "").strip()
    ):
        return key_value(key), "env"
    origin = urlsplit(settings.api_host)
    if origin.scheme != "https" or origin.port not in (None, 443):
        # A hostname-only netrc entry cannot authorize another origin.
        return "", "none"
    file = next(
        (p for p in (Path.home() / ".netrc", Path.home() / "_netrc") if p.is_file()),
        None,
    )
    if file:
        try:
            if os.name == "posix":
                info = file.stat()
                if info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise SwanLabError("SwanLab netrc must be owner-only on POSIX")
            entry = netrc.netrc(str(file)).hosts.get(origin.hostname or "")
        except (netrc.NetrcParseError, OSError, UnicodeError):
            raise SwanLabError(
                "Could not read SwanLab credentials from netrc"
            ) from None
        if entry and entry[2]:
            return key_value(entry[2]), "netrc"
    return "", "none"


def public_settings(
    settings: Settings, key: str, key_source: str, username: str
) -> dict:
    result = {
        k: v
        for k, v in asdict(settings).items()
        if k not in ("api_key", "credential_era")
    }
    return result | {
        "local_roots": list(settings.local_roots),
        "has_api_key": bool(key),
        "api_key_masked": "••••••••" if key else "",
        "api_key_source": key_source,
        "cloud_username": username,
    }
