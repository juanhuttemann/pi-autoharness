# Demo Video Pipeline (`docs/demo.mp4`)

Reproducible pipeline that records a real end-to-end `pi-autoharness` session in an isolated Pi directory (never touching `~/.pi/agent`) and composites a crisp `1440×1080` H.264 MP4 with a color-coded top narrator bar.

## What the demo shows

1. **Base Pi fails (`orders/orders.db`):** Frozen `gpt-oss-120b` tries naive `sqlite3.connect()` on a crashed SQLite WAL database, recovers only 3/6 rows, and gives up on the WAL.
2. **`/learn` in the same session:** Runs sandboxed in `bubblewrap` (`reference -> propose -> probe -> compose -> check -> reflect`), stages an evidence-backed `sqlite-wal-recovery` skill, and saves it to the local Experience Library.
3. **Unseen task passes (`billing/invoices.db`):** Different folder, filename, and schema with the same frozen model. Pi auto-loads `[skill] sqlite-wal-recovery` (`library: orders-1da9bdfe` in the footer), copies the DB + WAL safely to `/tmp`, parses raw WAL frames, and recovers all **6/6 rows** with original files untouched.

## Prerequisites

- `pi` installed on `PATH` with `~/.pi/agent/auth.json` configured
- `bubblewrap` (`bwrap`) on Linux (or `sandbox-exec` on macOS)
- [`vhs`](https://github.com/charmbracelet/vhs) and `ffmpeg` / `ffprobe`
- Fonts: `JetBrains Mono` (`fonts-jetbrains-mono`) and `DejaVu Sans` (`fonts-dejavu-core`)

## Full rebuild (re-record live Pi + render + composite)

```bash
# 1. Record a fresh live capture into scripts/demo/run1/cap.json
python3 scripts/demo/demo.py record scripts/demo/run1

# 2. Re-time the capture into demo.tty, demo.timing, and labels.json
python3 scripts/demo/demo.py cut scripts/demo/run1

# 3. Render raw 1440x956 terminal video (exact 36x114 PTY geometry)
(cd scripts/demo && DEMO="$PWD/run1" vhs video.tape)

# 4. Composite the 124px top narrator bar -> docs/demo.mp4 (1440x1080, crf=16)
python3 scripts/demo/compose_video.py --run-dir scripts/demo/run1 --raw scripts/demo/raw.mp4 --out docs/demo.mp4
```

Override worker/improver models via environment variables during step 1:

```bash
DEMO_WORKER_PROVIDER=openrouter DEMO_WORKER_MODEL=openai/gpt-oss-120b \
DEMO_IMPROVER=openrouter/deepseek/deepseek-v4.1-flash \
python3 scripts/demo/demo.py record scripts/demo/run1
```

## Fast edits (no LLM calls)

- **Change top label copy or colors (~4 seconds):** Edit `CUES` in `compose_video.py` and re-run step 4 only.
- **Change pause holds or playback speed (~70 seconds):** Edit `detect_segments()` durations/holds in `demo.py` and re-run steps 2–4 (reuses existing `cap.json`).
- **Keep `ROWS, COLS = 36, 114` in `demo.py` matched to `video.tape`** (`FontSize 19`, `LineHeight 1.0`, `Padding 20`, `1440×956` = exact `36×114` cells) so Pi's `────` input borders and status footer never clip.

## Embedding on GitHub

GitHub strips raw `<video>` tags pointing at repo files. To show an inline HTML5 player directly in `README.md`, drag `docs/demo.mp4` into any GitHub issue/PR comment box (or README web editor), copy the generated `https://github.com/user-attachments/assets/...` URL, and paste it on its own line in `README.md`.
