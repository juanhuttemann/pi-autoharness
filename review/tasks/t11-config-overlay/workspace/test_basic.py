import json
from pathlib import Path
from cfgmerge import resolve_config

root = Path(__file__).parent
base = json.loads((root / "base.json").read_text())
env = json.loads((root / "env.json").read_text())
out = resolve_config(base, env, ["db.port=6432"])
assert out["db"]["url"] == "postgres://db.internal:6432/billing"
assert "legacy" not in out
print("basic ok")
