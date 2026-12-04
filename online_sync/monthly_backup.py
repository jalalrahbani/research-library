"""Monthly backup of the online library to this PC (OneDrive).

Saves backups/library-backup-YYYY-MM-DD.zip with every table of the online database
(sources, extracted text, AI analyses, access list, settings) as JSON, plus each monthly
AI intelligence note as a readable Markdown file in backups/insight_reports/.
Original files are not copied: they already live in the documents folder.

Run every day at 11:00 by daily_job.py (setup_schedule.bat); it only backs up once per month.
Run by hand with --force to make a backup now. Keeps the last 12 backups.
"""
import argparse
import glob
import json
import os
import re
import sys
import traceback
import zipfile
from datetime import datetime

from sb_client import BACKUP_DIR, HERE, Supabase

TABLES = {"docs": "id", "chunks": "id", "insights": "id", "allowed_users": "email", "app_settings": "key"}
KEEP = 12
LOG = os.path.join(HERE, "backup_log.txt")


def log(msg):
    line = f"{datetime.now():%Y-%m-%d %H:%M}  {msg}"
    print(line, flush=True)
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="back up even if this month is already done")
    a = ap.parse_args()
    os.makedirs(BACKUP_DIR, exist_ok=True)
    sb = Supabase()
    try:                       # daily light request: keeps the free Supabase project from pausing
        sb.select_all("app_settings", "key", order="key")
    except Exception as exc:  # noqa: BLE001
        log(f"Keep-awake request failed: {exc}")
    month = datetime.now().strftime("%Y-%m")
    if not a.force and glob.glob(os.path.join(BACKUP_DIR, f"library-backup-{month}-*.zip")):
        return                                           # already done this month

    target = os.path.join(BACKUP_DIR, f"library-backup-{datetime.now():%Y-%m-%d}.zip")
    tmp = target + ".part"
    counts = {}
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        for table, order in TABLES.items():
            rows = sb.select_all(table, "*", order=order)
            counts[table] = len(rows)
            z.writestr(f"{table}.json", json.dumps(rows, ensure_ascii=False, indent=0, default=str))
            if table == "insights":
                monthly = [r for r in rows if r["kind"] == "monthly"]
                reports_dir = os.path.join(BACKUP_DIR, "insight_reports")
                os.makedirs(reports_dir, exist_ok=True)
                for r in monthly:
                    safe = re.sub(r"[^\w -]", "", r["question"] or "note")[:80]
                    name = f"{r['created_at'][:10]} {safe}.md"
                    md = f"# {r['question']}\n\n_{r['created_at'][:16]} · {r['model']}_\n\n{r['answer_md'] or ''}\n"
                    z.writestr(f"insight_reports/{name}", md)
                    path = os.path.join(reports_dir, name)
                    if not os.path.exists(path):
                        with open(path, "w", encoding="utf-8") as fh:
                            fh.write(md)
        z.writestr("manifest.json", json.dumps({"created": datetime.now().isoformat(timespec="seconds"),
                                                "counts": counts}, indent=1))
    os.replace(tmp, target)
    log(f"Backup saved: {os.path.basename(target)} {counts}")

    old = sorted(glob.glob(os.path.join(BACKUP_DIR, "library-backup-*.zip")))[:-KEEP]
    for f in old:
        os.remove(f)
        log(f"Removed old backup {os.path.basename(f)}")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:  # noqa: BLE001
        log("Backup FAILED:\n" + traceback.format_exc())
        sys.exit(1)
