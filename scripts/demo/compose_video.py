#!/usr/bin/env python3
"""Composites a 1440x1080 H.264 MP4 with a top narrator label bar over raw.mp4.

Usage:
  python3 scripts/demo/compose_video.py [--run-dir DIR] [--raw RAW_MP4] [--out OUT_MP4]
"""
import argparse
import json
import os
import subprocess
import tempfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, "..", ".."))

FONT_SANS_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_SANS = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_MONO_BOLD = "/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Bold.ttf"

HEADER_H = 124  # 956 + 124 = 1080 exact HD height, zero scaling of terminal pixels
WIDTH = 1440

CUES = {
    "base": {
        "badge": "1 / 5  BASE PI",
        "accent": "0xBD93F9",
        "badge_fg": "0x181924",
        "title": "Base Pi (gpt-oss-120b) — no learned skills yet",
        "sub": "Task: recover 6 rows from crashed SQLite WAL (orders.db + orders.db-wal)",
    },
    "fail": {
        "badge": "FAIL  3 / 6 ROWS",
        "accent": "0xFF5555",
        "badge_fg": "0xFFFFFF",
        "title": "Base Pi recovers only 3 of 6 rows and gives up on the WAL",
        "sub": "Naive sqlite3.connect() loses uncheckpointed data — friction hint suggests /learn",
    },
    "learn_cmd": {
        "badge": "2 / 5  RUN /learn",
        "accent": "0x8BE9FD",
        "badge_fg": "0x181924",
        "title": "Run /learn inside the same session — sandboxed in bubblewrap",
        "sub": "Real files and Pi config stay untouched until you review and approve",
    },
    "harness2": {
        "badge": "3 / 5  HARNESS2",
        "accent": "0xBD93F9",
        "badge_fg": "0x181924",
        "title": "/learn replays, proposes edits & verifies in isolation",
        "sub": "6 stages: reference -> propose -> probe -> compose -> check -> reflect",
    },
    "approve": {
        "badge": "4 / 5  SAVE LESSON",
        "accent": "0xFFB86C",
        "badge_fg": "0x181924",
        "title": "Evidence-backed lessons staged — approve to save",
        "sub": "Matching prompts load it automatically · /learn undo reverts anytime",
    },
    "unseen": {
        "badge": "5 / 5  UNSEEN TASK",
        "accent": "0x8BE9FD",
        "badge_fg": "0x181924",
        "title": "Unseen task: billing/invoices.db (same frozen model)",
        "sub": "Different folder, filename & schema — watch the learned skill auto-load",
    },
    "skill_load": {
        "badge": "SKILL AUTO-LOADED",
        "accent": "0x50FA7B",
        "badge_fg": "0x181924",
        "title": "Auto-loaded [sqlite-wal-recovery] — copies DB + WAL first",
        "sub": "Never touches originals · writes a raw SQLite WAL frame parser in /tmp",
    },
    "pass": {
        "badge": "PASS  6 / 6 ROWS",
        "accent": "0x50FA7B",
        "badge_fg": "0x181924",
        "title": "All 6 / 6 rows recovered on an unseen task",
        "sub": "Original WAL untouched · same frozen gpt-oss-120b · learned from one /learn run",
    },
}


def ff_probe_duration(path: str) -> float:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
        text=True,
    ).strip()
    return float(out)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-dir", default=os.path.join(SCRIPT_DIR, "run1"))
    ap.add_argument("--raw", default=os.path.join(SCRIPT_DIR, "raw.mp4"))
    ap.add_argument("--out", default=os.path.join(REPO_ROOT, "docs", "demo.mp4"))
    ap.add_argument("--poster", default=os.path.join(REPO_ROOT, "docs", "demo-poster.png"))
    args = ap.parse_args()

    labels_json = os.path.join(args.run_dir, "labels.json")
    meta = json.load(open(labels_json))
    cues = meta["cues"]
    raw_dur = ff_probe_duration(args.raw)
    trim_dur = min(meta["duration"] - 0.1, raw_dur - 0.35)
    if trim_dur <= 5.0:
        trim_dur = raw_dur

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        filters: list[str] = [
            f"pad={WIDTH}:{956 + HEADER_H}:0:{HEADER_H}:color=0x181924",
            f"drawbox=x=0:y={HEADER_H - 3}:w={WIDTH}:h=3:color=0x383A4E:t=fill",
            (
                f"drawtext=fontfile={FONT_MONO_BOLD}:text='pi-autoharness'"
                f":fontsize=18:fontcolor=0x7A7E9D:x=w-tw-28:y=24"
            ),
        ]

        t_offset = -0.15
        for i, span in enumerate(cues):
            key = span["key"]
            cfg = CUES[key]
            t0 = max(0.0, span["start"] + t_offset) if i > 0 else 0.0
            t1 = span["end"] + t_offset if i < len(cues) - 1 else trim_dur + 5.0
            enable = f"between(t\\,{t0:.3f}\\,{t1:.3f})"

            badge_file = os.path.join(tmp, f"b_{i}.txt")
            title_file = os.path.join(tmp, f"t_{i}.txt")
            sub_file = os.path.join(tmp, f"s_{i}.txt")
            open(badge_file, "w").write(cfg["badge"])
            open(title_file, "w").write(cfg["title"])
            open(sub_file, "w").write(cfg["sub"])

            filters.append(
                f"drawbox=x=0:y={HEADER_H - 4}:w={WIDTH}:h=4:color={cfg['accent']}:t=fill:enable='{enable}'"
            )
            pill_w = 230
            filters.append(
                f"drawbox=x=24:y=24:w={pill_w}:h=38:color={cfg['accent']}:t=fill:enable='{enable}'"
            )
            filters.append(
                f"drawtext=fontfile={FONT_MONO_BOLD}:textfile={badge_file}"
                f":fontsize=16:fontcolor={cfg['badge_fg']}"
                f":x=24+({pill_w}-tw)/2:y=24+(38-th)/2:enable='{enable}'"
            )
            filters.append(
                f"drawtext=fontfile={FONT_SANS_BOLD}:textfile={title_file}"
                f":fontsize=24:fontcolor=0xF8F8F2:x=276:y=28:enable='{enable}'"
            )
            filters.append(
                f"drawtext=fontfile={FONT_SANS}:textfile={sub_file}"
                f":fontsize=18:fontcolor=0xB8BCD0:x=276:y=72:enable='{enable}'"
            )

        filter_script = os.path.join(tmp, "filters.txt")
        open(filter_script, "w").write(",\n".join(filters))

        subprocess.run(
            [
                "ffmpeg",
                "-v", "error",
                "-y",
                "-i", args.raw,
                "-t", f"{trim_dur:.3f}",
                "-filter_script:v", filter_script,
                "-c:v", "libx264",
                "-preset", "slow",
                "-crf", "16",
                "-pix_fmt", "yuv420p",
                "-movflags", "+faststart",
                args.out,
            ],
            check=True,
        )

    size_mb = os.path.getsize(args.out) / (1024 * 1024)
    out_dur = ff_probe_duration(args.out)
    print(f"[video] Built {args.out} ({size_mb:.2f} MB, {out_dur:.2f}s, 1440x1080 H.264 crf=16)")

    if args.poster:
        poster_t = max(0.0, out_dur - 1.4)
        dur_label = f"{round(out_dur)}s"
        subprocess.run(
            [
                "ffmpeg",
                "-v", "error",
                "-y",
                "-ss", f"{poster_t:.2f}",
                "-i", args.out,
                "-vframes", "1",
                "-vf", (
                    "drawbox=x=960:y=236:w=390:h=76:color=0x181924@0.95:t=fill,"
                    "drawbox=x=960:y=236:w=390:h=76:color=0x50FA7B@1.0:t=3,"
                    f"drawtext=fontfile={FONT_SANS_BOLD}:text='▶  Watch Demo ({dur_label})':"
                    "fontsize=24:fontcolor=0x50FA7B:x=960+(390-tw)/2:y=236+(76-th)/2"
                ),
                args.poster,
            ],
            check=True,
        )
        print(f"[poster] Built {args.poster}")


if __name__ == "__main__":
    main()
