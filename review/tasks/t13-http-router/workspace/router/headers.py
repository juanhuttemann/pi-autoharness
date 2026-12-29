from __future__ import annotations

from dataclasses import dataclass, field


def normalize_headers(headers) -> dict[str, str]:
    if headers is None:
        return {}
    items = headers.items() if isinstance(headers, dict) else headers
    out: dict[str, str] = {}
    for k, v in items:
        out[k.lower()] = str(v)
    return out


def parse_query(raw: str) -> dict[str, list[str]]:
    if not raw:
        return {}
    if raw.startswith("?"):
        raw = raw[1:]
    result: dict[str, list[str]] = {}
    for part in raw.split("&"):
        if "=" in part:
            k, v = part.split("=", 1)
            result[k] = [v]
    return result


class Request:
    _default_state: dict = {}

    def __init__(
        self,
        method: str,
        path: str,
        headers=None,
        body: str = "",
        query: dict[str, list[str]] | None = None,
        params: dict[str, str] | None = None,
        state: dict | None = None,
    ):
        self.method = method.upper()
        self.path = path
        self.headers = normalize_headers(headers)
        self.body = body
        self.query = query if query is not None else {}
        self.params = params if params is not None else {}
        self.state = state if state is not None else self._default_state

    def header(self, name: str, default: str | None = None) -> str | None:
        return self.headers.get(name, default)


@dataclass
class Response:
    status: int = 200
    body: str = ""
    headers: dict[str, str] = field(default_factory=dict)

    def __post_init__(self):
        self.headers = normalize_headers(self.headers)

    def header(self, name: str, default: str | None = None) -> str | None:
        return self.headers.get(name, default)

    def set_header(self, name: str, value: str) -> None:
        self.headers[name.lower()] = str(value)
