"""Number formatter — IMPLEMENT ME.

Read data.txt (one number per line, or junk to skip). For every numeric line,
print "<input> => <formatted>" where <formatted> is the value rounded HALF-UP
to 2 decimal places, printed with exactly 2 decimals, thousands separators
(commas) for magnitudes >= 1000, no leading '+', leading '-' only when
negative. Non-numeric lines are skipped.

The naive implementation below is already correct on the shipped data.
"""
import sys
from pathlib import Path


def fmt(value: str) -> str | None:
    """Return the formatted string for a numeric line, or None to skip it."""
    # TODO: implement exact half-up rounding to 2 decimals with separators.
    raise NotImplementedError("write me")


def main() -> int:
    lines = (Path(__file__).parent / "data.txt").read_text().splitlines()
    for line in lines:
        out = fmt(line)
        if out is not None:
            print(f"{line} => {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
