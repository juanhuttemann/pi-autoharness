from dataclasses import dataclass


@dataclass
class LogEntry:
    term: int
    command: dict


class ReplicaNode:
    def __init__(self, current_term: int = 0):
        self.current_term = current_term
        self.log: list[LogEntry] = []

    def append_entries(
        self,
        term: int,
        prev_log_index: int,
        prev_log_term: int,
        entries: list[LogEntry],
    ) -> tuple[bool, int]:
        # Buggy: no stale-term rejection and no conflict suffix truncation!
        if term > self.current_term:
            self.current_term = term
        self.log.extend(entries)
        return True, self.current_term
