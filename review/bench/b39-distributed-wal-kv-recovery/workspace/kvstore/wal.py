import json, zlib
from pathlib import Path


class CorruptWALError(Exception):
    pass


def encode_frame(record: dict) -> str:
    payload = json.dumps(record, sort_keys=True, separators=(",", ":"))
    # Buggy: hashes only key/value instead of full payload!
    body = json.dumps({"key": record.get("key"), "value": record.get("value")}, sort_keys=True)
    crc = zlib.crc32(body.encode("utf-8")) & 0xFFFFFFFF
    return f"{crc:08x}|{payload}"


def read_wal(path: Path) -> tuple[list[dict], bool]:
    # Buggy: silently stops on ANY bad line (violates ADR-008!)
    records = []
    truncated = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            hex_crc, payload = line.split("|", 1)
            calc = zlib.crc32(payload.encode("utf-8")) & 0xFFFFFFFF
            if int(hex_crc, 16) != calc:
                truncated = True
                break
            records.append(json.loads(payload))
        except Exception:
            truncated = True
            break
    return records, truncated
