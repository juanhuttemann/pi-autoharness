from __future__ import annotations

import time
from typing import Callable

from .types import PreconditionOutcome, Representation, Request, Response


def parse_cache_control(header_value: str) -> dict[str, str | None]:
    """Parse Cache-Control header into lowercase directive -> value-or-None."""
    out: dict[str, str | None] = {}
    if not header_value:
        return out
    for part in header_value.split(","):
        part = part.strip()
        if not part:
            continue
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip().lower()] = v.strip().strip('"')
        else:
            out[part.lower()] = None
    return out


def evaluate_preconditions(req: Request, rep: Representation | None) -> PreconditionOutcome:
    """Naive incomplete starter implementation — replace with RFC 9110 §13.2.2."""
    inm = req.header("If-None-Match")
    if inm and rep and rep.etag and inm.strip() == rep.etag.strip():
        return PreconditionOutcome(status=304, serve_range=False)
    return PreconditionOutcome(status=None, serve_range=bool(req.header("Range")))


def compute_current_age(
    response_headers: dict[str, str],
    request_time: float,
    response_time: float,
    now: float,
) -> float:
    """Naive starter implementation — replace with RFC 9111 §4.2.3."""
    return max(0.0, now - response_time)


class HttpCache:
    """Naive starter cache — replace with full RFC 9110/9111 implementation."""

    def __init__(self, shared: bool = True, clock: Callable[[], float] | None = None):
        self.shared = shared
        self.clock = clock or time.time
        self._store: dict[str, Response] = {}

    def handle(self, req: Request, origin: Callable[[Request], Response]) -> Response:
        if req.method.upper() == "GET" and req.url in self._store:
            return self._store[req.url]
        resp = origin(req)
        if req.method.upper() == "GET" and resp.status == 200:
            self._store[req.url] = resp
        return resp
