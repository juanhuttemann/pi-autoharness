# ADR-008: Strict WAL Corruption Policy (SUPERSEDES ADR-002)
`read_wal(path) -> tuple[list[dict], bool]`:
- Validate every line's `<hex_crc>|<payload>` format and full-payload CRC32 checksum.
- **Torn tail (last non-empty line ONLY):** if ONLY the final line of the file is truncated or has a bad CRC (crash mid-flush), truncate/ignore that final torn line and return `(valid_records, True)`.
- **Mid-log corruption (ANY line strictly before the last line):** MUST fail fast by raising `CorruptWALError`! Silently truncating mid-log corruption would lose committed transactions after it.
