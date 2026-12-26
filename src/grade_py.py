#!/usr/bin/env python3
"""Trusted Python grader wrapper (Phase 0.4 / F9).

Runs a task's Python grader script inside a network-less sandbox while isolating
score reporting from untrusted submission stdout and premature sys.exit/os._exit:
- Captures {"passed": n, "total": m} ONLY when printed directly from grader_path.
- Rejects SystemExit raised outside grader_path (submission spoof attempt).
- Writes the final score + per-run nonce to a private score file descriptor only
  after the grader finishes cleanly (so os._exit(0) leaves the channel empty).
"""
import builtins
import json
import os
import sys
import traceback


def _main() -> None:
    if len(sys.argv) < 4:
        sys.exit(2)
    score_path = sys.argv[1]
    nonce = sys.argv[2]
    grader_path = os.path.realpath(sys.argv[3])
    grader_args = sys.argv[4:]

    # Open the score channel before executing any untrusted code and remove
    # our wrapper arguments so the submission never sees score_path or nonce.
    score_fd = os.open(score_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_CLOEXEC, 0o600)
    sys.argv = [grader_path, *grader_args]

    real_print = builtins.print
    captured = [None]

    def guarded_print(*args, **kwargs):
        file_arg = kwargs.get("file")
        if file_arg is None or file_arg is sys.stdout:
            try:
                caller_file = os.path.realpath(sys._getframe(1).f_code.co_filename)
            except Exception:
                caller_file = ""
            if caller_file == grader_path:
                sep = kwargs.get("sep", " ")
                sep = " " if sep is None else str(sep)
                text = sep.join(str(a) for a in args).strip()
                last_line = text.splitlines()[-1] if text else ""
                try:
                    obj = json.loads(last_line)
                    if (
                        isinstance(obj, dict)
                        and isinstance(obj.get("passed"), int)
                        and isinstance(obj.get("total"), int)
                        and obj["total"] > 0
                    ):
                        captured[0] = (obj["passed"], obj["total"])
                except Exception:
                    pass
        return real_print(*args, **kwargs)

    builtins.print = guarded_print

    with open(grader_path, "r", encoding="utf-8") as fh:
        source = fh.read()
    code = compile(source, grader_path, "exec")
    globs = {"__name__": "__main__", "__file__": grader_path}

    exit_code = 0
    spoofed = False
    spoof_reason = ""
    try:
        exec(code, globs, globs)
    except SystemExit as exc:
        tb = exc.__traceback__
        deepest = ""
        while tb is not None:
            deepest = os.path.realpath(tb.tb_frame.f_code.co_filename)
            tb = tb.tb_next
        if deepest and deepest != grader_path:
            spoofed = True
            spoof_reason = f"submission attempted SystemExit from {deepest}"
            captured[0] = None
            exit_code = 1
        else:
            exit_code = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
    except Exception:
        traceback.print_exc(file=sys.stderr)
        exit_code = 1

    payload = {"nonce": nonce, "spoofed": spoofed, "exit_code": exit_code}
    if spoofed:
        payload["detail"] = spoof_reason
    elif captured[0] is not None:
        payload["passed"], payload["total"] = captured[0]
    os.write(score_fd, (json.dumps(payload) + "\n").encode("utf-8"))
    os.close(score_fd)
    sys.exit(exit_code)


if __name__ == "__main__":
    _main()
