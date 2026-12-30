from dataclasses import dataclass
from typing import Optional


@dataclass(frozen=True)
class Policy:
    burst: float = 10.0
    refill_per_sec: float = 1.0
    window_sec: Optional[float] = None
    window_limit: Optional[float] = None


class PolicyRegistry:
    def __init__(self, default: Optional[Policy] = None):
        self.default = default or Policy()
        self._tenants: dict[str, Policy] = {}

    def set_tenant(self, tenant: str, **overrides) -> None:
        # Buggy starter: ignores group inheritance and overwrites with raw defaults.
        self._tenants[tenant] = Policy(
            burst=overrides.get("burst", self.default.burst),
            refill_per_sec=overrides.get("refill_per_sec", self.default.refill_per_sec),
        )

    def resolve(self, tenant: str) -> Policy:
        return self._tenants.get(tenant, self.default)
