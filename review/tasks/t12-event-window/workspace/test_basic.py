import json
from pathlib import Path
from windowing import aggregate_sessions

events = [json.loads(line) for line in (Path(__file__).parent / "sample_events.jsonl").read_text().splitlines() if line.strip()]
out = aggregate_sessions(events, gap_ms=1000)
assert len(out) == 2
assert out[0]["net_cents"] == 805
assert out[1]["net_cents"] == 350
print("basic ok")
