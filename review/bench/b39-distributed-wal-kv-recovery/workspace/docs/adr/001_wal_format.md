# ADR-001: WAL Frame Format
Each WAL line is `<8-hex-crc32>|<canonical-json>` where `crc32 = zlib.crc32(payload.encode('utf-8')) & 0xFFFFFFFF` over the FULL JSON payload (including `lsn`, `term`, `tx_id`, `op`, `key`, `value`).
