"""Read input rows."""
import csv


def read_rows(path):
    rows = []
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            # BUG 1: rows with an empty region are silently dropped
            if not r["region"].strip():
                continue
            rows.append(r)
    return rows
