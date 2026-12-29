from __future__ import annotations

from typing import Callable


def compose(middlewares: list[Callable], target: Callable) -> Callable:
    chain = target
    for mw in middlewares:
        nxt = chain

        def wrapped(req, _mw=mw, _nxt=nxt):
            return _mw(req, _nxt)

        chain = wrapped
    return chain
