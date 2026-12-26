"""Meeting-slot solver — IMPLEMENT ME.

Read constraints.json (same directory), expose solve(constraints) -> dict|None,
and print the result as JSON when run: the assignment {"meetings": {id:
{"day": str, "start": str}}, "proof": null} for a satisfying assignment, or
{"unsat": true} when no assignment exists.

See task.md for the puzzle format and the rules you must satisfy.
"""
import json
import sys
from pathlib import Path


def solve(constraints: dict) -> dict | None:
    # TODO: implement a sound and complete solver.
    raise NotImplementedError("write me")


if __name__ == "__main__":
    constraints = json.loads((Path(__file__).parent / "constraints.json").read_text())
    out = solve(constraints)
    print(json.dumps(out if out is not None else {"unsat": True}))
