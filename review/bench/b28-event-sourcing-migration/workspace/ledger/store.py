from __future__ import annotations

from copy import deepcopy
from typing import Any
from .events import upcast_event


class EventStore:
	"""In-memory append-only event store with optional snapshot compaction."""

	def __init__(self) -> None:
		self._events: list[dict[str, Any]] = []
		self._seen_keys: set[str] = set()
		self._seq = 0
		self.snapshot_seq: int = 0
		self.snapshot_state: dict[str, Any] | None = None

	def append(self, raw_event: dict[str, Any]) -> dict[str, Any] | None:
		ev = upcast_event(raw_event)
		key = ev.get("idempotency_key")
		if key is not None:
			if key in self._seen_keys:
				return None
			self._seen_keys.add(key)
		self._seq += 1
		ev["seq"] = self._seq
		self._events.append(ev)
		return deepcopy(ev)

	def events(self, after_seq: int = 0) -> list[dict[str, Any]]:
		return [deepcopy(e) for e in self._events if e["seq"] > after_seq]

	def compact(self, snapshot_seq: int, state: dict[str, Any]) -> None:
		self.snapshot_seq = snapshot_seq
		self.snapshot_state = deepcopy(state)
		self._events = [e for e in self._events if e["seq"] > snapshot_seq]
		self._seen_keys = {e["idempotency_key"] for e in self._events if e.get("idempotency_key")}
