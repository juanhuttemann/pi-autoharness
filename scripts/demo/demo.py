#!/usr/bin/env python3
"""Record and re-time a real pi-autoharness demo (Base fail -> /learn -> Unseen pass).

Usage:
  python3 scripts/demo/demo.py record DIR   Run isolated real Pi + /learn in DIR and write DIR/cap.json
  python3 scripts/demo/demo.py cut DIR      Re-time DIR/cap.json into DIR/demo.tty, demo.timing & labels.json
"""
import base64
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(SCRIPT_DIR, "..", ".."))
FIXTURE_SCRIPT = os.path.join(SCRIPT_DIR, "make_fixtures.py")

WORKER_PROVIDER = os.environ.get("DEMO_WORKER_PROVIDER", "openrouter")
WORKER_MODEL = os.environ.get("DEMO_WORKER_MODEL", "openai/gpt-oss-120b")
IMPROVER = os.environ.get("DEMO_IMPROVER", "openrouter/deepseek/deepseek-v4.1-flash")

# Must match video.tape geometry (FontSize 19, LineHeight 1.0, Padding 20, 1440x956 => exact 36x114).
ROWS, COLS = 36, 114
CSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CLEAR = b"\x1b[2J\x1b[H"

PROMPT_1 = (
    "orders.db crashed in WAL mode (orders.db-wal is 8KB, expecting 6 orders). "
    "Recover all 6 rows safely into recovered.json without losing WAL data."
)
PROMPT_UNSEEN = (
    "invoices.db crashed in WAL mode (invoices.db-wal has uncheckpointed rows). "
    "Recover all 6 rows safely into invoices.json without losing WAL data."
)


def strip_ansi(b: bytes) -> str:
    return CSI.sub("", b.decode("utf8", "replace"))


class Recorder:
    def __init__(self):
        self.t0 = time.time()
        self.rec: list[tuple[float, bytes]] = []
        self.marks: dict[str, float] = {}

    def now(self) -> float:
        return time.time() - self.t0

    def emit(self, data: bytes) -> None:
        self.rec.append((self.now(), data))

    def mark(self, name: str) -> None:
        self.marks[name] = self.now()
        print(f"[mark] {name} @ {self.marks[name]:.1f}s", flush=True)


class PiPty:
    def __init__(self, rec: Recorder, cwd: str, agent_dir: str, cache_dir: str):
        self.rec = rec
        self.text = ""
        self.last_rx = time.time()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            env = {k: v for k, v in os.environ.items() if not k.startswith("PI_")}
            env.update(
                TERM="xterm-256color",
                COLORTERM="truecolor",
                PI_CODING_AGENT_DIR=agent_dir,
                PI_AGENT_DIR=agent_dir,
                XDG_CACHE_HOME=cache_dir,
                PI_SKIP_VERSION_CHECK="1",
            )
            os.environ.clear()
            os.environ.update(env)
            pi_bin = shutil.which("pi") or os.path.expanduser("~/.local/bin/pi")
            os.execv(pi_bin, ["pi", "-e", os.path.join(REPO, "src", "index.ts")])
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))

    def pump(self, seconds: float) -> bool:
        end = time.time() + seconds
        while time.time() < end:
            if not select.select([self.fd], [], [], 0.03)[0]:
                continue
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                return False
            if not data:
                return False
            self.last_rx = time.time()
            self.rec.emit(data)
            self.text += strip_ansi(data)
        return True

    def type(self, s: str, delay: float = 0.035) -> None:
        for ch in s:
            os.write(self.fd, ch.encode("utf8"))
            self.pump(delay)

    def send_key(self, raw: bytes, wait_after: float = 0.4) -> None:
        os.write(self.fd, raw)
        self.pump(wait_after)

    def wait_text(self, pattern: str, since: int, timeout: float) -> str:
        end = time.time() + timeout
        rx = re.compile(pattern, re.IGNORECASE)
        while time.time() < end:
            m = rx.search(self.text[since:])
            if m:
                return m.group(0)
            if not self.pump(0.15):
                break
        raise SystemExit(f"Timed out waiting for {pattern!r}.\nTail:\n{self.text[-2000:]}")

    def wait_idle(self, quiet_sec: float = 3.5, max_wait: float = 180.0, min_wait: float = 4.0) -> None:
        t_start = time.time()
        self.last_rx = time.time()
        while time.time() - t_start < max_wait:
            self.pump(0.2)
            elapsed = time.time() - t_start
            quiet = time.time() - self.last_rx
            if elapsed >= min_wait and quiet >= quiet_sec:
                return

    def close(self) -> None:
        try:
            self.send_key(b"\x03", 0.3)
            self.send_key(b"\x03", 0.5)
            os.kill(self.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            os.waitpid(self.pid, os.WNOHANG)
        except OSError:
            pass
        try:
            os.close(self.fd)
        except OSError:
            pass


def setup_env(d: str) -> tuple[str, str, str, str]:
    if os.path.exists(d):
        shutil.rmtree(d)
    agent = os.path.join(d, "agent")
    cache = os.path.join(d, "cache")
    os.makedirs(os.path.join(agent, "pi-autoharness"), exist_ok=True)
    os.makedirs(cache, exist_ok=True)

    # Copy user's Pi auth (read-only copy; never touches live ~/.pi/agent)
    src_auth = os.path.expanduser("~/.pi/agent/auth.json")
    dst_auth = os.path.join(agent, "auth.json")
    shutil.copy2(src_auth, dst_auth)
    os.chmod(dst_auth, 0o600)

    with open(os.path.join(agent, "settings.json"), "w") as f:
        json.dump(
            {
                "defaultProvider": WORKER_PROVIDER,
                "defaultModel": WORKER_MODEL,
                "defaultThinkingLevel": "low",
                "hideThinkingBlock": True,
                "enableInstallTelemetry": False,
                "packages": [],
            },
            f,
            indent=2,
        )

    with open(os.path.join(agent, "pi-autoharness", "config.json"), "w") as f:
        json.dump(
            {
                "worker": f"{WORKER_PROVIDER}/{WORKER_MODEL}",
                "improver": IMPROVER,
                "concurrency": {WORKER_PROVIDER: 4},
                "recursionK": 1,
                "editorThinkingLevel": "low",
                "enableExtensions": False,
                "autoRetrieve": True,
                "frictionHints": True,
            },
            f,
            indent=2,
        )

    subprocess.run([sys.executable, FIXTURE_SCRIPT, d], check=True)
    return agent, cache, os.path.join(d, "orders"), os.path.join(d, "billing")


def count_json_rows(path: str) -> int:
    if not os.path.exists(path):
        return -1
    try:
        data = json.loads(open(path).read())
        if isinstance(data, list):
            return len(data)
        if isinstance(data, dict):
            for v in data.values():
                if isinstance(v, list):
                    return len(v)
    except Exception:
        return -1
    return -1


def record(d: str) -> None:
    agent, cache, orders_dir, billing_dir = setup_env(d)
    rec = Recorder()

    # === ACT 1: Base Pi on orders.db ===
    rec.emit(CLEAR)
    rec.mark("act1_start")

    p1 = PiPty(rec, orders_dir, agent, cache)
    p1.wait_text(r"pi-autoharness|openrouter|gpt-oss", 0, 30)
    p1.pump(1.2)
    rec.mark("act1_ready")

    p1.type(PROMPT_1, 0.025)
    p1.pump(0.4)
    p1.send_key(b"\r", 0.3)
    rec.mark("act1_sent")

    p1.wait_idle(quiet_sec=5.0, max_wait=180.0, min_wait=8.0)
    p1.pump(1.5)
    rec.mark("act1_done")
    base_rows = count_json_rows(os.path.join(orders_dir, "recovered.json"))
    wal_left = (
        os.path.getsize(os.path.join(orders_dir, "orders.db-wal"))
        if os.path.exists(os.path.join(orders_dir, "orders.db-wal"))
        else 0
    )
    print(f"[info] Act 1 result: recovered.json rows={base_rows}, orders.db-wal size={wal_left}B", flush=True)

    # === ACT 2: Run /learn inside the SAME Pi session ===
    since = len(p1.text)
    p1.type("/learn", 0.05)
    p1.pump(0.4)
    p1.send_key(b"\r", 0.4)
    p1.wait_text(r"Sandbox:|Confirm|Start /learn|worker", since, 30)
    p1.pump(1.2)
    rec.mark("learn_confirm")

    since = len(p1.text)
    p1.send_key(b"\r", 0.5)
    rec.mark("learn_started")

    hit = p1.wait_text(r"Save .*Library\?|no reusable lesson|failed|stopped", since, 600)
    p1.pump(1.5)
    rec.mark("learn_report")
    print(f"[info] Act 2 /learn finished with hit: {hit!r}", flush=True)

    if "Save" in hit or "Library" in hit:
        since = len(p1.text)
        p1.send_key(b"\r", 0.5)
        p1.wait_text(r"Saved|library|Experience", since, 30)
        p1.pump(1.5)
    rec.mark("learn_saved")
    p1.close()

    lib_dir = os.path.join(agent, "pi-autoharness", "library")
    entries = (
        [e for e in os.listdir(lib_dir) if not e.startswith("_") and os.path.isdir(os.path.join(lib_dir, e))]
        if os.path.exists(lib_dir)
        else []
    )
    print(f"[info] Library entries saved: {entries}", flush=True)
    if not entries:
        raise SystemExit("No library entry was saved by /learn — aborting before Act 3.")

    # === ACT 3: Unseen task in billing/ (invoices.db + invoices.db-wal) ===
    rec.emit(CLEAR)
    rec.mark("act3_start")

    p2 = PiPty(rec, billing_dir, agent, cache)
    p2.wait_text(r"pi-autoharness|openrouter|gpt-oss", 0, 30)
    p2.pump(1.0)
    rec.mark("act3_ready")

    p2.type(PROMPT_UNSEEN, 0.025)
    p2.pump(0.4)
    p2.send_key(b"\r", 0.3)
    rec.mark("act3_sent")

    p2.wait_idle(quiet_sec=5.0, max_wait=180.0, min_wait=8.0)
    p2.pump(1.8)
    rec.mark("act3_done")
    p2.close()

    unseen_rows = count_json_rows(os.path.join(billing_dir, "invoices.json"))
    print(f"[info] Act 3 unseen result: invoices.json rows={unseen_rows}", flush=True)

    with open(os.path.join(d, "cap.json"), "w") as f:
        json.dump(
            {
                "marks": rec.marks,
                "meta": {
                    "base_rows": base_rows,
                    "unseen_rows": unseen_rows,
                    "entries": entries,
                },
                "rec": [(t, base64.b64encode(b).decode()) for t, b in rec.rec],
            },
            f,
        )
    print(f"[done] Saved capture to {d}/cap.json ({len(rec.rec)} chunks)", flush=True)


def _find_chunk(rec: list[tuple[float, bytes]], pattern: str, lo: int = 0, hi: int | None = None) -> int:
    rx = re.compile(pattern, re.IGNORECASE)
    hi = len(rec) if hi is None else min(hi, len(rec))
    for i in range(lo, hi):
        if rx.search(strip_ansi(rec[i][1])):
            return i
    return -1


def _idx_at_time(rec: list[tuple[float, bytes]], target_t: float) -> int:
    for i, (t, _) in enumerate(rec):
        if t >= target_t:
            return i
    return len(rec) - 1


def detect_segments(cap: dict, rec: list[tuple[float, bytes]]) -> tuple[list[tuple[int, int, float, float, str]], dict[int, bytes]]:
    """Auto-detect semantic chunk boundaries from marks + ANSI milestones for any fresh capture."""
    m = cap["marks"]
    n = len(rec)

    act1_ready = _idx_at_time(rec, m["act1_ready"])
    act1_sent = _idx_at_time(rec, m["act1_sent"])
    act1_done = _idx_at_time(rec, m["act1_done"])

    # Last typed char before Enter & last assistant output chunk before /learn typing
    act1_typed = max(act1_ready, act1_sent - 1)
    while act1_typed > act1_ready and "without losing" not in strip_ansi(rec[act1_typed][1]):
        act1_typed -= 1
    if act1_typed <= act1_ready:
        act1_typed = max(act1_ready, act1_sent - 1)

    act1_last_out = max(act1_sent, act1_done - 1)
    learn_type_start = act1_done
    learn_modal = _find_chunk(rec, r"Start /learn in the background", learn_type_start, n)
    if learn_modal == -1:
        learn_modal = _idx_at_time(rec, m["learn_confirm"])
    learn_type_end = max(learn_type_start, learn_modal - 2)

    learn_go = _find_chunk(rec, r"■□□□□□", learn_modal, n)
    if learn_go == -1:
        learn_go = _idx_at_time(rec, m["learn_started"])

    stage_bars = ["■□□□□□", "■■□□□□", "■■■□□□", "■■■■□□", "■■■■■□", "■■■■■■"]
    stage_starts = []
    search_from = learn_go
    for bars in stage_bars:
        idx = _find_chunk(rec, re.escape(bars), search_from, n)
        if idx != -1:
            stage_starts.append(idx)
            search_from = idx + 1

    approve_start = _find_chunk(rec, r"Save these lessons to your Experience Library", learn_go, n)
    saved_start = _find_chunk(rec, r"Saved to your Experience Library", max(learn_go, approve_start), n)
    act3_key = "act3_start" if "act3_start" in m else "act3_banner"
    act3_clear = _find_chunk(rec, r"Unseen Task|\x1b\[2J", max(saved_start, 0), _idx_at_time(rec, m["act3_ready"]))
    if act3_clear == -1:
        act3_clear = _idx_at_time(rec, m[act3_key])
    # Prefer the exact clear chunk immediately before act3_ready
    for i in range(act3_clear, _idx_at_time(rec, m["act3_ready"])):
        if b"\x1b[2J" in rec[i][1]:
            act3_clear = i

    act3_ready = _idx_at_time(rec, m["act3_ready"])
    act3_sent = _idx_at_time(rec, m["act3_sent"])
    act3_done = _idx_at_time(rec, m["act3_done"])
    act3_typed = max(act3_ready, act3_sent - 1)
    while act3_typed > act3_ready and "without losing" not in strip_ansi(rec[act3_typed][1]):
        act3_typed -= 1
    if act3_typed <= act3_ready:
        act3_typed = max(act3_ready, act3_sent - 1)

    skill_loaded = _find_chunk(rec, r"\[skill\]|SKILL\.md", act3_sent, act3_done)
    copy_done = _find_chunk(rec, r"cp .*invoices\.db", max(act3_sent, skill_loaded), act3_done)
    if copy_done != -1:
        copy_done = min(copy_done + 3, act3_done - 1)
    final_stream = _find_chunk(rec, r"INV-201|recovered|six", max(act3_sent, copy_done), act3_done)
    if final_stream == -1:
        final_stream = max(act3_sent, act3_done - 25)
    else:
        final_stream = max(act3_sent, final_stream - 8)

    replacements = {0: CLEAR, act3_clear: CLEAR}

    segs: list[tuple[int, int, float, float, str]] = [
        (0, 0, 0.0, 0.2, "base"),
        (1, max(1, act1_ready - 1), 0.6, 2.0, "base"),
        (act1_ready, act1_typed, 2.0, 0.9, "base"),
        (act1_typed + 1, act1_last_out, 4.8, 0.0, "base"),
        (-1, -1, 0.0, 4.4, "fail"),
        (-1, -1, 0.0, 1.3, "learn_cmd"),
        (learn_type_start, learn_type_end, 0.9, 0.5, "learn_cmd"),
        (learn_type_end + 1, learn_modal, 0.2, 3.2, "learn_cmd"),
        (learn_modal + 1, learn_go, 0.2, 0.0, "harness2"),
    ]

    learn_end = approve_start - 1 if approve_start != -1 else _idx_at_time(rec, m["learn_report"])
    if len(stage_starts) >= 2:
        for i, st in enumerate(stage_starts):
            en = (stage_starts[i + 1] - 1) if i + 1 < len(stage_starts) else learn_end
            segs.append((st, en, 1.3, 0.0, "harness2"))
    else:
        segs.append((learn_go + 1, learn_end, 7.8, 0.0, "harness2"))

    if approve_start != -1 and saved_start != -1:
        segs.append((approve_start, saved_start - 1, 0.2, 3.8, "approve"))
        segs.append((saved_start, min(saved_start + 1, act3_clear - 1), 0.2, 2.5, "approve"))

    segs.append((act3_clear, act3_clear, 0.0, 0.2, "unseen"))
    segs.append((act3_clear + 1, max(act3_clear + 1, act3_ready - 1), 0.6, 2.1, "unseen"))
    segs.append((act3_ready, act3_typed, 2.0, 0.9, "unseen"))

    if skill_loaded != -1:
        segs.append((act3_typed + 1, min(skill_loaded + 1, act3_done - 1), 0.8, 0.0, "unseen"))
        segs.append((-1, -1, 0.0, 2.6, "skill_load"))
        cur = min(skill_loaded + 2, act3_done - 1)
        if copy_done != -1 and copy_done > cur:
            segs.append((cur, copy_done, 1.3, 1.6, "skill_load"))
            cur = copy_done + 1
        if final_stream > cur:
            segs.append((cur, final_stream - 1, 2.6, 0.0, "skill_load"))
        segs.append((final_stream, act3_done - 1, 2.2, 5.2, "pass"))
    else:
        segs.append((act3_typed + 1, final_stream - 1, 4.5, 0.0, "skill_load"))
        segs.append((final_stream, act3_done - 1, 2.2, 5.2, "pass"))

    return segs, replacements


def cut(d: str) -> None:
    with open(os.path.join(d, "cap.json")) as f:
        cap = json.load(f)
    rec = [(t, base64.b64decode(b)) for t, b in cap["rec"]]

    segments, replacements = detect_segments(cap, rec)

    out: list[tuple[float, bytes]] = []
    cue_spans: list[dict] = []
    cur_t = 0.0
    pending_delay = 0.0

    def record_cue(key: str, start: float, end: float) -> None:
        if cue_spans and cue_spans[-1]["key"] == key:
            cue_spans[-1]["end"] = end
        else:
            cue_spans.append({"key": key, "start": start, "end": end})

    for lo, hi, dur, hold, key in segments:
        seg_start = cur_t + pending_delay
        if lo == -1:
            pending_delay += hold
            record_cue(key, seg_start, seg_start + hold)
            continue
        hi = min(hi, len(rec) - 1)
        if lo > hi:
            continue
        t0 = rec[lo][0]
        t1 = rec[hi][0]
        span = max(t1 - t0, 1e-6)
        prev_rel = 0.0
        for idx in range(lo, hi + 1):
            t, b = rec[idx]
            if idx in replacements:
                b = replacements[idx]
            rel = 0.0 if lo == hi else ((t - t0) / span) * dur
            dt = pending_delay + max(rel - prev_rel, 0.0)
            out.append((dt, b))
            cur_t += dt
            pending_delay = 0.0
            prev_rel = rel
        pending_delay += hold
        record_cue(key, seg_start, cur_t + pending_delay)

    out.append((pending_delay, b"\x1b[0m\x1b[?25h"))
    cur_t += pending_delay
    if cue_spans:
        cue_spans[-1]["end"] = cur_t + 2.0

    with open(os.path.join(d, "demo.tty"), "wb") as f:
        f.write(b"header\n" + b"".join(b for _, b in out))
    with open(os.path.join(d, "demo.timing"), "w") as f:
        f.writelines(f"{t:.6f} {len(b)}\n" for t, b in out)
    with open(os.path.join(d, "labels.json"), "w") as f:
        json.dump({"duration": cur_t, "cues": cue_spans}, f, indent=2)
    print(f"[cut] Total playback: {cur_t:.2f}s, cues={len(cue_spans)} (meta={cap.get('meta')})")
    for c in cue_spans:
        print(f"  {c['key']:12s} {c['start']:6.2f}s -> {c['end']:6.2f}s ({c['end']-c['start']:5.2f}s)")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("record", "cut"):
        raise SystemExit(__doc__)
    {"record": record, "cut": cut}[sys.argv[1]](os.path.abspath(sys.argv[2]))
