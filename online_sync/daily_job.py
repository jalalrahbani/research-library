"""Daily job run by Windows Task Scheduler (see setup_schedule.bat). No window, no clicks.

WHAT IT DOES
    1. Push    - runs push_to_supabase.py: rescans the documents folder and sends only what is
                 new, changed or deleted. On a day with nothing new it finishes in seconds.
    2. Backup  - runs monthly_backup.py: a light request that keeps the free Supabase project
                 awake, and once per month a zip backup of the whole online database.

WHEN
    Every day at 11:00. If the PC is off or asleep at 11:00, Windows runs it as soon as the PC
    is back on ("run as soon as possible after a missed start"). Missing days is harmless:
    each run catches up on everything that changed since the last one.

LOG
    Everything is written to online_sync/daily_log.txt (newest at the bottom).
"""
import os
import subprocess
import sys
import traceback
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "daily_log.txt")
PY = sys.executable.replace("pythonw.exe", "python.exe")   # console python, run without a window
NO_WINDOW = 0x08000000 if os.name == "nt" else 0             # CREATE_NO_WINDOW on Windows


def run(step, script):
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(f"\n===== {datetime.now():%Y-%m-%d %H:%M}  {step} =====\n")
        fh.flush()
        res = subprocess.run([PY, "-u", os.path.join(HERE, script)], cwd=HERE, stdout=fh,
                             stderr=subprocess.STDOUT, creationflags=NO_WINDOW,
                             env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        fh.write(f"----- {step} finished with code {res.returncode}\n")


def trim_log(max_lines=4000):
    """Keep the log small: only the most recent lines."""
    try:
        with open(LOG, encoding="utf-8") as fh:
            lines = fh.readlines()
        if len(lines) > max_lines:
            with open(LOG, "w", encoding="utf-8") as fh:
                fh.writelines(lines[-max_lines:])
    except FileNotFoundError:
        pass


if __name__ == "__main__":
    try:
        run("Push to online library", "push_to_supabase.py")
        run("Backup check", "monthly_backup.py")
    except Exception:  # noqa: BLE001
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(traceback.format_exc())
    trim_log()
