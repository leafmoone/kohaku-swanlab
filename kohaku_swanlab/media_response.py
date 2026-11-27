from __future__ import annotations

import os
import stat
from contextlib import asynccontextmanager
from pathlib import Path
from typing import BinaryIO

import anyio
from starlette.responses import FileResponse, PlainTextResponse
from starlette.types import Receive, Scope, Send


def _windows_path(stream: BinaryIO) -> Path:
    import ctypes
    import msvcrt
    from ctypes import wintypes

    final_path = ctypes.WinDLL(
        "kernel32", use_last_error=True
    ).GetFinalPathNameByHandleW
    final_path.argtypes = [
        wintypes.HANDLE,
        wintypes.LPWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
    ]
    final_path.restype = wintypes.DWORD
    handle = msvcrt.get_osfhandle(stream.fileno())
    size = final_path(handle, None, 0, 0)
    if not size:
        raise OSError(ctypes.get_last_error(), "Cannot resolve the opened sample")
    buffer = ctypes.create_unicode_buffer(size)
    length = final_path(handle, buffer, size, 0)
    if not 0 < length < size:
        raise OSError(ctypes.get_last_error(), "Cannot resolve the opened sample")
    path = buffer.value
    if path.startswith("\\\\?\\UNC\\"):
        path = "\\\\" + path[8:]
    elif path.startswith("\\\\?\\"):
        path = path[4:]
    return Path(path)


def open_canonical_sample(path: Path) -> BinaryIO:
    if os.name == "nt":
        stream = path.open("rb")
    else:
        # Refuse link replacements at each component, not just on the final file.
        dirs = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        directory = os.open(path.anchor, dirs)
        try:
            for part in path.parts[1:-1]:
                child = os.open(part, dirs, dir_fd=directory)
                os.close(directory)
                directory = child
            fd = os.open(
                path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
            )
        finally:
            os.close(directory)
        stream = os.fdopen(fd, "rb")
    try:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode) or (
            os.name == "nt" and _windows_path(stream) != path
        ):
            raise OSError("Opened sample no longer matches the authorized path")
    except OSError:
        stream.close()
        raise
    return stream


def _verified(path: Path, secret: str) -> tuple[BinaryIO, os.stat_result]:
    stream = open_canonical_sample(path)
    try:
        if secret:
            token = secret.encode()
            overlap = b""
            while chunk := stream.read(65536):
                joined = overlap + chunk
                if token in joined:
                    raise PermissionError("Sample contains the current API credential")
                overlap = joined[1 - len(token) :] if len(token) > 1 else b""
            stream.seek(0)
        return stream, os.fstat(stream.fileno())
    except OSError:
        stream.close()
        raise


class SampleFileResponse(FileResponse):
    """Use native FileResponse ranges with the handle validated before response start."""

    def __init__(self, path: Path, *, secret: str = "", **kwargs):
        super().__init__(path, **kwargs)
        self._sample_path = path
        self._secret = secret
        self._sample_handle: BinaryIO | None = None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            stream, stat_result = await anyio.to_thread.run_sync(
                _verified, self._sample_path, self._secret
            )
        except OSError:
            await PlainTextResponse("Local sample not found", status_code=404)(
                scope, receive, send
            )
            return
        self._sample_handle = stream
        self.stat_result = stat_result
        self.set_stat_headers(stat_result)
        if scope["type"] == "http" and "http.response.pathsend" in scope.get(
            "extensions", {}
        ):
            scope = dict(scope)
            scope["extensions"] = {
                k: v
                for k, v in scope.get("extensions", {}).items()
                if k != "http.response.pathsend"
            }
        try:
            await super().__call__(scope, receive, send)
        finally:
            stream.close()

    @asynccontextmanager
    async def _open_file(self):
        if self._sample_handle is None:
            raise RuntimeError("Local sample handle was not verified")
        yield anyio.wrap_file(self._sample_handle)
