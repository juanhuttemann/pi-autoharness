from dataclasses import dataclass
from .policy import PolicyRegistry


@dataclass
class Decision:
    allowed: bool
    remaining: float
    retry_after: int
    reason: str = "ok"


class TokenBucketLimiter:
    def __init__(self, registry: PolicyRegistry):
        self.registry = registry
        self._tokens: dict[str, float] = {}
        self._last_ts: dict[str, float] = {}

    def allow(self, tenant: str, cost: float = 1.0, now: float = 0.0) -> Decision:
        pol = self.registry.resolve(tenant)
        if tenant not in self._tokens:
            self._tokens[tenant] = pol.burst
            self._last_ts[tenant] = now
        else:
            # Buggy starter: does not clamp clock rollback, mutates on deny, truncates retry_after.
            elapsed = now - self._last_ts[tenant]
            self._tokens[tenant] = min(pol.burst, self._tokens[tenant] + elapsed * pol.refill_per_sec)
            self._last_ts[tenant] = now
        self._tokens[tenant] -= cost
        if self._tokens[tenant] >= 0:
            return Decision(True, self._tokens[tenant], 0, "ok")
        return Decision(False, self._tokens[tenant], int(-self._tokens[tenant] / pol.refill_per_sec), "bucket_exhausted")
