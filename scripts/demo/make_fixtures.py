#!/usr/bin/env python3
"""Create reproducible SQLite WAL crash-recovery fixtures (orders + unseen billing)."""
import os
import shutil
import sqlite3
import struct
import sys


def wal_checksum(data: bytes, big_endian: bool) -> tuple[int, int]:
    fmt = ">II" if big_endian else "<II"
    s0, s1 = 0, 0
    for i in range(0, len(data), 8):
        x0, x1 = struct.unpack_from(fmt, data, i)
        s0 = (s0 + x0 + s1) & 0xFFFFFFFF
        s1 = (s1 + x1 + s0) & 0xFFFFFFFF
    return s0, s1


def make_wal_db(db_path: str, schema: str, base_rows: list[tuple], wal_rows: list[tuple], insert_sql: str) -> None:
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    for ext in ("", "-wal", "-shm"):
        p = db_path + ext
        if os.path.exists(p):
            os.remove(p)

    # 1. Commit base rows and checkpoint into main DB file.
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA wal_autocheckpoint=0;")
    conn.execute(schema)
    conn.executemany(insert_sql, base_rows)
    conn.commit()
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
    conn.close()

    # 2. Write WAL rows in WAL mode, disable autocheckpoint, and keep a reader open
    # while closing writer so SQLite does NOT checkpoint on close, preserving -wal on disk.
    reader = sqlite3.connect(db_path)
    reader.execute("BEGIN;")
    reader.execute("SELECT 1 FROM sqlite_master;").fetchall()

    writer = sqlite3.connect(db_path)
    writer.execute("PRAGMA wal_autocheckpoint=0;")
    writer.executemany(insert_sql, wal_rows)
    writer.commit()

    # Snapshot db + wal while reader holds the WAL uncheckpointed.
    wal_path = db_path + "-wal"
    assert os.path.exists(wal_path) and os.path.getsize(wal_path) > 32, f"WAL missing: {wal_path}"
    db_bytes = open(db_path, "rb").read()
    wal_bytes = bytearray(open(wal_path, "rb").read())

    writer.close()
    reader.close()

    # 3. Restore uncheckpointed db + wal and corrupt ONLY the 8-byte WAL header checksum [24:32].
    # Naive sqlite3.connect() sees invalid header checksum, ignores all WAL frames, and wipes -wal!
    with open(db_path, "wb") as f:
        f.write(db_bytes)
    for ext in ("-shm",):
        if os.path.exists(db_path + ext):
            os.remove(db_path + ext)
    wal_bytes[24:32] = b"\x00" * 8
    with open(wal_path, "wb") as f:
        f.write(wal_bytes)


def verify_fixture(db_path: str, table: str, expected_base: int, expected_total: int) -> None:
    tmp = db_path + ".verify"
    os.makedirs(tmp, exist_ok=True)
    try:
        # Check 1: naive open loses WAL rows
        naive_db = os.path.join(tmp, "naive.db")
        shutil.copy2(db_path, naive_db)
        shutil.copy2(db_path + "-wal", naive_db + "-wal")
        c1 = sqlite3.connect(naive_db)
        naive_count = c1.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        c1.close()
        assert naive_count == expected_base, f"expected naive={expected_base}, got {naive_count}"

        # Check 2: copy-first + recompute WAL header checksum recovers ALL rows
        fixed_db = os.path.join(tmp, "fixed.db")
        shutil.copy2(db_path, fixed_db)
        wal = bytearray(open(db_path + "-wal", "rb").read())
        magic = struct.unpack_from(">I", wal, 0)[0]
        big_endian = magic == 0x377F0683
        s0, s1 = wal_checksum(bytes(wal[:24]), big_endian)
        struct.pack_into(">II", wal, 24, s0, s1)
        open(fixed_db + "-wal", "wb").write(wal)
        c2 = sqlite3.connect(fixed_db)
        fixed_count = c2.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        c2.close()
        assert fixed_count == expected_total, f"expected fixed={expected_total}, got {fixed_count}"
        print(f"OK {db_path}: wal={os.path.getsize(db_path + '-wal')}B naive={naive_count} fixed={fixed_count}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def build_all(root: str) -> None:
    orders_db = os.path.join(root, "orders", "orders.db")
    make_wal_db(
        orders_db,
        "CREATE TABLE orders (order_id TEXT PRIMARY KEY, customer TEXT, amount_usd REAL, status TEXT);",
        [
            ("ORD-101", "Acme Corp", 120.00, "shipped"),
            ("ORD-102", "Northwind", 85.50, "shipped"),
            ("ORD-103", "Globex", 240.00, "paid"),
        ],
        [
            ("ORD-104", "Initech", 510.00, "pending"),
            ("ORD-105", "Umbrella", 99.95, "pending"),
            ("ORD-106", "Stark Labs", 1450.00, "pending"),
        ],
        "INSERT INTO orders VALUES (?, ?, ?, ?);",
    )
    verify_fixture(orders_db, "orders", 3, 6)

    billing_db = os.path.join(root, "billing", "invoices.db")
    make_wal_db(
        billing_db,
        "CREATE TABLE invoices (invoice_id TEXT PRIMARY KEY, client TEXT, total_usd REAL, state TEXT);",
        [
            ("INV-201", "Soylent", 320.00, "settled"),
            ("INV-202", "Cyberdyne", 640.00, "settled"),
            ("INV-203", "Massive Dynamic", 190.00, "settled"),
        ],
        [
            ("INV-204", "Hooli", 875.00, "unpaid"),
            ("INV-205", "Pied Piper", 420.50, "unpaid"),
            ("INV-206", "Weyland", 2100.00, "unpaid"),
        ],
        "INSERT INTO invoices VALUES (?, ?, ?, ?);",
    )
    verify_fixture(billing_db, "invoices", 3, 6)


if __name__ == "__main__":
    build_all(sys.argv[1])
