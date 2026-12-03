"""Bounded, success-only caches and workers for read-only SwanLab requests."""

from __future__ import annotations

import asyncio
import logging
import time
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from contextvars import ContextVar, copy_context
from itertools import islice
from threading import Lock
from uuid import uuid4

from .settings import SwanLabError

REQUEST = ContextVar("swanlab_request", default="")
DEADLINE = ContextVar("swanlab_deadline", default=0.0)
WORK = ThreadPoolExecutor(8, "swanlab-read")
CONFIG = ThreadPoolExecutor(2, "swanlab-settings")
BATCH = ThreadPoolExecutor(4, "swanlab-columns")
LOG = logging.getLogger("kohaku_swanlab.read")


def remaining():
    if not (until := DEADLINE.get()):
        return 8.0
    left = until - time.monotonic()
    if left <= 0:
        raise SwanLabError("SwanLab read deadline exceeded", 504)
    return left


def trace(stage, family, start, status=None, cache="miss", outcome="ok"):
    LOG.log(
        logging.INFO if outcome == "ok" else logging.WARNING,
        "SwanLab read",
        extra={
            "stage": stage,
            "endpoint_family": family,
            "upstream_status": status,
            "elapsed_ms": round((time.monotonic() - start) * 1000, 2),
            "cache_state": cache,
            "outcome": outcome,
            "request_id": REQUEST.get() or uuid4().hex,
        },
    )


async def offload(fn, *args, config=False):
    ctx = copy_context()
    ctx.run(REQUEST.set, REQUEST.get() or uuid4().hex)
    return await asyncio.get_running_loop().run_in_executor(
        CONFIG if config else WORK, lambda: ctx.run(fn, *args)
    )


class Cache:
    def __init__(self, capacity):
        self.lock = Lock()
        self.values = OrderedDict()
        self.pending = {}
        self.capacity = capacity

    def peek(self, key):
        with self.lock:
            item = self.values.get(key)
            return item[1] if item and item[0] > time.monotonic() else None

    def seed(self, key, ttl, value):
        """An optional hint must never wait on or override a live read."""
        if not self.lock.acquire(blocking=False):
            return
        try:
            entry = self.values.get(key)
            if key not in self.pending and (
                entry is None or entry[0] <= time.monotonic()
            ):
                self._store(key, ttl, value)
        finally:
            self.lock.release()

    def _store(self, key, ttl, value):
        self.values[key] = (time.monotonic() + ttl, value)
        self.values.move_to_end(key)
        if len(self.values) > self.capacity:
            self.values.popitem(last=False)

    def get(
        self, key, ttl: float | Callable[..., float], load, family="", *, force=False
    ):
        start = time.monotonic()
        job = None
        leader = False
        with self.lock:
            entry = self.values.get(key)
            hit = not force and entry is not None and entry[0] > start
            if hit:
                self.values.move_to_end(key)
            else:
                leader = key not in self.pending
                job = self.pending.setdefault(key, Future())
        if job is None:
            assert entry is not None
            if family:
                trace("cache", family, start, cache="hit")
            return entry[1]
        if not leader:
            try:
                return job.result(timeout=remaining() if DEADLINE.get() else None)
            except TimeoutError:
                raise SwanLabError("SwanLab read deadline exceeded", 504) from None
        try:
            value = load()
            with self.lock:
                lifetime = ttl(value) if callable(ttl) else ttl
                if lifetime > 0:
                    self._store(key, lifetime, value)
                job.set_result(value)
            return value
        except BaseException as exc:
            job.set_exception(exc)
            raise
        finally:
            with self.lock:
                self.pending.pop(key, None)


def parallel(fn, items):
    source = iter(items)
    jobs = []
    result = []
    try:
        while batch := list(islice(source, 4)):
            remaining()
            jobs = [BATCH.submit(copy_context().run, fn, item) for item in batch]
            result.extend(job.result(timeout=remaining()) for job in jobs)
        return result
    except TimeoutError:
        raise SwanLabError("SwanLab compare deadline exceeded", 504) from None
    finally:
        for job in jobs:
            job.cancel()
