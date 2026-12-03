from __future__ import annotations

import logging
import struct
import zlib
from collections.abc import Iterator
from pathlib import Path

LOG = logging.getLogger(__name__)
BLOCK = 32768
HEADER = struct.Struct("<4sHB")
CHUNK = struct.Struct("<IHB")


def records(path: Path) -> Iterator[tuple[int, bytes]]:
    with path.open("rb") as stream:
        for version, data, _ in scan(stream, 0):
            yield version, data


def scan(stream, start, limit=None):
    """Yield complete logical records with absolute, resumable end offsets."""
    stream.seek(0)
    header = stream.read(HEADER.size)
    if len(header) != HEADER.size:
        raise ValueError("Incomplete SwanLab header")
    ident, magic, version = HEADER.unpack(header)
    if ident != b":SWL" or magic != 0xE1D6 or version not in (1, 2):
        raise ValueError("Unsupported SwanLab header")
    stream.seek(start or HEADER.size)
    pending = None
    while True:
        base = stream.tell()
        size = BLOCK - base % BLOCK
        block = stream.read(size if limit is None else min(size, max(0, limit - base)))
        if not block:
            break
        offset = 0
        while offset + CHUNK.size <= len(block):
            checksum, length, kind = CHUNK.unpack_from(block, offset)
            if not (checksum or length or kind):
                break
            offset += CHUNK.size
            if offset + length > len(block):
                if len(block) < size:
                    # A live writer may not have flushed the final physical record yet.
                    return
                LOG.warning("Ignoring malformed SwanLab block")
                pending = None
                break
            data = block[offset : offset + length]
            offset += length
            if (
                kind not in (1, 2, 3, 4)
                or zlib.crc32(data, zlib.crc32(bytes((kind,)))) != checksum
            ):
                LOG.warning("Ignoring corrupted SwanLab record")
                pending = None
                continue
            if kind == 1:
                pending = None
                yield version, data, base + offset
            elif kind == 2:
                pending = bytearray(data)
            elif pending is not None:
                pending.extend(data)
                if kind == 4:
                    yield version, bytes(pending), base + offset
                    pending = None
            else:
                LOG.warning("Ignoring orphan SwanLab fragment")


def _varint(data: bytes, offset: int) -> tuple[int, int]:
    result = 0
    for shift in range(0, 70, 7):
        if offset >= len(data):
            break
        byte = data[offset]
        offset += 1
        result |= (byte & 127) << shift
        if byte < 128:
            return result, offset
    raise ValueError("Invalid protobuf varint")


def fields(data: bytes) -> Iterator[tuple[int, int | bytes]]:
    offset = 0
    while offset < len(data):
        tag, offset = _varint(data, offset)
        key, kind = tag >> 3, tag & 7
        if key == 0:
            raise ValueError("Invalid protobuf field")
        if kind == 0:
            value, offset = _varint(data, offset)
            yield key, value
            continue
        if kind == 2:
            length, offset = _varint(data, offset)
        elif kind in (1, 5):
            length = 8 if kind == 1 else 4
        else:
            raise ValueError("Unsupported protobuf wire type")
        end = offset + length
        if end > len(data):
            raise ValueError("Truncated protobuf field")
        yield key, data[offset:end]
        offset = end


def message(data) -> dict:
    return dict(fields(data)) if isinstance(data, bytes) else {}


def text(data) -> str:
    return data.decode("utf-8", errors="replace") if isinstance(data, bytes) else ""


def signed(value: int) -> int:
    return value - (1 << 64) if value >= 1 << 63 else value


def proto_time(data) -> float | None:
    if not isinstance(data, bytes):
        return None
    doc = message(data)
    return signed(doc.get(1, 0)) + doc.get(2, 0) / 1e9


def scalar(data) -> float:
    value = message(data).get(1)
    return (
        struct.unpack("<d", value)[0]
        if isinstance(value, bytes) and len(value) == 8
        else 0.0
    )
