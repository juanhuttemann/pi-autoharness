from __future__ import annotations

_DELETED = object()


class WriteConflictError(Exception):
    pass


class MVCCStore:
    def __init__(self):
        self.version = 0
        # key -> list[(commit_ts, val_or_DELETED)]
        self._versions: dict[str, list[tuple[int, object]]] = {}

    def begin(self) -> "Transaction":
        return Transaction(self, self.version)

    def _latest(self, key: str):
        vs = self._versions.get(key)
        return vs[-1] if vs else None

    def _visible(self, key: str, ts: int):
        vs = self._versions.get(key)
        if not vs:
            return None
        # Buggy: returns latest regardless of ts!
        val = vs[-1][1]
        return None if val is _DELETED else val


class Transaction:
    def __init__(self, store: MVCCStore, start_ts: int):
        self.store = store
        self.start_ts = start_ts
        self._writes: dict[str, object] = {}
        self._closed = False

    def get(self, key: str):
        # Buggy: doesn't check self._writes for local delete / read-your-own-writes!
        return self.store._visible(key, self.start_ts)

    def put(self, key: str, value) -> None:
        self._writes[key] = value

    def incr(self, key: str, delta: int = 1) -> int:
        cur = self.get(key)
        nv = (int(cur) if cur is not None else 0) + int(delta)
        self._writes[key] = nv
        return nv

    def delete(self, key: str) -> None:
        self._writes[key] = _DELETED

    def scan(self, prefix: str = "") -> list[tuple[str, object]]:
        # Buggy: reads latest committed versions and ignores self._writes!
        out = []
        for k, vs in sorted(self.store._versions.items()):
            if k.startswith(prefix) and vs[-1][1] is not _DELETED:
                out.append((k, vs[-1][1]))
        return out

    def commit(self) -> int:
        # Buggy: no First-Committer-Wins conflict check!
        self.store.version += 1
        ts = self.store.version
        for k, v in self._writes.items():
            self.store._versions.setdefault(k, []).append((ts, v))
        self._closed = True
        return ts
