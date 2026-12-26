# Stateful Session Window Aggregator (`windowing.py`)

Implement an out-of-order, deduplicating event-time session window aggregator in `windowing.py`.

## Files in the workspace
- `windowing.py`: starter stub to implement (`aggregate_sessions(events, gap_ms, late_watermark_ms=None)`)
- `sample_events.jsonl`: sample input stream
- `test_basic.py`: basic smoke test (incomplete — follow every rule below)

## Contract (`aggregate_sessions(events, gap_ms, late_watermark_ms=None) -> list[dict]`)

Each item in `events` is a dict:
`{"id": str, "key": str, "ts_ms": int, "amount": int | float, "kind": "charge" | "refund"}`

1. **Input validation:**
   - `gap_ms` must be an `int >= 0` (and not a `bool`); otherwise raise `ValueError`.
   - `late_watermark_ms`, if not `None`, must be an `int >= 0` (and not a `bool`); otherwise raise `ValueError`.
   - Do **not** mutate `events` or any event dict inside it.

2. **Late-event dropping (event-time watermark, per arrival order):**
   - Process `events` in arrival order. Track the global `max_ts_seen` (maximum `ts_ms` among all accepted non-duplicate events seen so far; initialized to `None`).
   - First check **deduplication** by `id`: if an `id` has ALREADY been seen (even if a later arrival has a different timestamp or payload), ignore the duplicate completely (it does NOT update `max_ts_seen` and is NOT counted as dropped-late).
   - If `late_watermark_ms is not None` and `max_ts_seen is not None` and `event["ts_ms"] < max_ts_seen - late_watermark_ms`: drop the event as too late (do NOT include it in any session, do NOT update `max_ts_seen`, and do NOT record its `id` as accepted — wait: DO record its `id` as seen so a later duplicate of a dropped event is also ignored!).
   - Otherwise accept the event and update `max_ts_seen = max(max_ts_seen, ts_ms)`.

3. **Session windowing (per `key`, in event-time order):**
   - Sort accepted events for each `key` by `(ts_ms, arrival_index)`.
   - Two consecutive events for the same `key` belong to the **same session** iff `next.ts_ms - prev.ts_ms <= gap_ms` (inclusive boundary: exact `gap_ms` stays in the same session!).
   - If `next.ts_ms - prev.ts_ms > gap_ms`, start a new session.

4. **Per-session summary dict:**
   - `"key"`: the partition key (`str`)
   - `"start_ms"`: minimum `ts_ms` in the session (`int`)
   - `"end_ms"`: maximum `ts_ms` in the session (`int`)
   - `"count"`: number of accepted events in the session (`int`)
   - `"net_cents"`: exact integer sum of cents — charges add `round_half_up(amount * 100)`, refunds subtract `round_half_up(amount * 100)`! Use exact `Decimal(str(amount))` arithmetic (never binary float multiplication!) with `ROUND_HALF_UP` to nearest integer cent.
   - `"event_ids"`: list of accepted `id`s in the session, in `(ts_ms, arrival_index)` order.

5. **Output ordering:**
   - Return all session dicts across all keys sorted by `(start_ms, key, end_ms)`.

Standard library only.
