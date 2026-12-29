from __future__ import annotations

from typing import Callable

from .headers import Request, Response, parse_query
from .matcher import Route, find_route, normalize_path
from .middleware import compose


class Router:
    def __init__(self):
        self._routes: list[Route] = []
        self._middlewares: list[Callable] = []

    def use(self, mw: Callable) -> "Router":
        self._middlewares.append(mw)
        return self

    def add(self, method: str, pattern: str, handler: Callable) -> "Router":
        self._routes.append(Route(method=method.upper(), pattern=pattern, handler=handler))
        return self

    def get(self, pattern: str, handler: Callable) -> "Router":
        return self.add("GET", pattern, handler)

    def post(self, pattern: str, handler: Callable) -> "Router":
        return self.add("POST", pattern, handler)

    def put(self, pattern: str, handler: Callable) -> "Router":
        return self.add("PUT", pattern, handler)

    def delete(self, pattern: str, handler: Callable) -> "Router":
        return self.add("DELETE", pattern, handler)

    def patch(self, pattern: str, handler: Callable) -> "Router":
        return self.add("PATCH", pattern, handler)

    def mount(self, prefix: str, sub_router: "Router") -> "Router":
        for route in sub_router._routes:
            joined = prefix + route.pattern
            self._routes.append(Route(method=route.method, pattern=joined, handler=route.handler))
        return self

    def dispatch(self, method: str, full_path: str, headers=None, body: str = "") -> Response:
        if "?" in full_path:
            raw_path, raw_query = full_path.split("?", 1)
        else:
            raw_path, raw_query = full_path, ""
        path = normalize_path(raw_path)
        req = Request(method=method, path=path, headers=headers, body=body, query=parse_query(raw_query))

        matched = find_route(self._routes, req.method, path)
        if matched is None:
            return Response(404, "Not Found")

        route, params = matched
        req.params = params
        chain = compose(self._middlewares, route.handler)
        return chain(req)
