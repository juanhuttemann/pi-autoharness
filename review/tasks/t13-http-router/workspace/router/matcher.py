from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable


def normalize_path(path: str) -> str:
    if not path:
        return "/"
    if not path.startswith("/"):
        path = "/" + path
    return path


def split_segments(path: str) -> list[str]:
    norm = normalize_path(path)
    if norm == "/":
        return []
    return norm.strip("/").split("/")


@dataclass
class Route:
    method: str
    pattern: str
    handler: Callable
    middlewares: list[Callable] = field(default_factory=list)


def match_pattern(pattern: str, path: str) -> dict[str, str] | None:
    p_segs = split_segments(pattern)
    t_segs = split_segments(path)
    params: dict[str, str] = {}

    for i, seg in enumerate(p_segs):
        if seg.startswith("*"):
            name = seg[1:]
            if i >= len(t_segs):
                params[name] = ""
            else:
                params[name] = "/".join(t_segs[i:])
            return params
        if i >= len(t_segs):
            return None
        if seg.startswith(":"):
            params[seg[1:]] = t_segs[i]
        elif seg != t_segs[i]:
            return None

    if len(t_segs) != len(p_segs):
        return None
    return params


def find_route(routes: list[Route], method: str, path: str) -> tuple[Route, dict[str, str]] | None:
    for route in routes:
        if route.method != method:
            continue
        params = match_pattern(route.pattern, path)
        if params is not None:
            return route, params
    return None
