"""Push the local library to the online library (Supabase).

HOW TO RUN
    Double-click run_push.bat (it calls this script). Optional flags:
      --no-rescan     skip step 1 (use the index as it is)
      --no-ocr        rescan without OCR (faster)
      --text-only     send details + text now, original files on a later run
      --keep-deleted  do not remove online the sources deleted on this PC
      --dry-run       only list what would change; send nothing

WHAT IT DOES (in order)
    1. Rescan   - runs the library app's own indexer (library_core.sync) so data/library.db
                  reflects the documents folder: new, changed and deleted files.
    2. Compare  - reads every source's "signature" (sig) from the online `docs` table and
                  compares it with the local one. Only sources whose signature differs are sent.
    3. Pass A   - TEXT FIRST. For every new/changed source: the details row (`docs`) and all its
                  extracted passages (`chunks`). Fast: the whole library is searchable online
                  within minutes, even on a slow connection.
    4. Pass B   - ORIGINAL FILES. Uploads the PDFs, e-mails, images... to the private Storage
                  bucket, smallest first, then marks each source complete.
    5. Clean up - removes online the sources that were deleted locally.

WHY A "SIGNATURE"
    The signature (sig) is an MD5 hash of the fields that matter (file size + modified time,
    title, classification, URL...). If anything changes, the hash changes and the source is
    re-sent. While a source still waits for its original file, its online sig is
    "pending-file", so an interrupted run simply resumes next time. Safe to run as often as you like.
"""
import argparse
import hashlib
import json
import mimetypes
import os
import sqlite3
import sys
import time
from datetime import datetime, timezone

from sb_client import DB_PATH, DOCS_DIR, LIB_DIR, Supabase

# Content types for extensions Python's mimetypes module does not know
EXTRA_TYPES = {".msg": "application/vnd.ms-outlook", ".link": "application/json",
               ".jfif": "image/jpeg", ".md": "text/markdown"}
MAX_FILE = 50 * 1024 * 1024    # Supabase Free plan: max 50 MB per file (Pro plan allows more)
CHUNK_BATCH = 300              # passages sent per request (keeps each request small)
PENDING = "pending-file"       # online sig while the original file is not uploaded yet


# ------------------------------------------------------------------------- helpers
def clean(text):
    """Postgres text cannot contain NUL bytes (some PDFs extract them): remove them."""
    return text.replace("\x00", "") if isinstance(text, str) else text


def storage_key(rel_path, ext):
    """Name of the file inside the bucket. A hash of the path, because Storage keys must be
    URL-safe and file names like '#africanhospitality ….link' are not. The real name is kept
    in docs.rel_path and used when the file is downloaded."""
    return f"files/{hashlib.sha1(rel_path.encode('utf-8')).hexdigest()[:24]}{(ext or '').lower()}"


def content_type(ext):
    return EXTRA_TYPES.get(ext) or mimetypes.guess_type("x" + (ext or ""))[0] or "application/octet-stream"


def first_seen(row):
    """When the source entered the library: the 'added' date if it was added through the app,
    else the file's date. Drives the monthly "what's new" note."""
    for value, fmt in ((row["added_at"], "%Y-%m-%d %H:%M"), (row["modified"], "%Y-%m-%d")):
        try:
            return datetime.strptime(value, fmt).replace(tzinfo=timezone.utc).isoformat()
        except (TypeError, ValueError):
            continue
    return None


def local_docs(conn):
    """Read every source from the local index, with its signature. Works with older index
    versions too (missing columns are read as None)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(docs)")}
    out = {}
    for r in conn.execute("SELECT * FROM docs"):
        d = {c: (r[c] if c in cols else None) for c in (
            "id", "rel_path", "title", "folder", "ext", "size", "mtime", "modified", "pages",
            "chars", "status", "ocr", "doc_type", "subject", "subjects", "source_kind", "url",
            "author", "published", "tags", "notes", "added_at", "meta_hash", "indexed_at")}
        try:
            d["subjects"] = json.loads(d["subjects"] or "[]")
        except ValueError:
            d["subjects"] = []
        d["sig"] = hashlib.md5(json.dumps([d[k] for k in (
            "size", "mtime", "meta_hash", "title", "doc_type", "subject", "subjects", "chars",
            "status", "source_kind", "url", "author", "published", "tags", "notes")],
            default=str).encode()).hexdigest()
        out[d["rel_path"]] = d
    return out


def doc_payload(d):
    """The `docs` row as sent online (file fields are set separately)."""
    return {
        "rel_path": d["rel_path"], "title": clean(d["title"]), "folder": d["folder"], "ext": d["ext"],
        "size": d["size"], "modified": d["modified"] or None, "pages": d["pages"], "chars": d["chars"],
        "status": d["status"], "ocr": bool(d["ocr"]), "doc_type": d["doc_type"], "subject": d["subject"],
        "subjects": d["subjects"], "source_kind": d["source_kind"], "url": d["url"],
        "author": clean(d["author"]), "published": d["published"], "tags": clean(d["tags"]),
        "notes": clean(d["notes"]), "added_at": d["added_at"], "meta_hash": d["meta_hash"],
        "synced_at": datetime.now(timezone.utc).isoformat(),
    }


def needs_file(d, prev):
    """True if the original file must be (re)uploaded: new source, never uploaded,
    or the file on disk changed size/date since the last upload."""
    full = os.path.join(DOCS_DIR, *d["rel_path"].split("/"))
    if not os.path.isfile(full):
        return False
    return (not prev or not prev["storage_path"] or prev["src_size"] != d["size"]
            or abs((prev["src_mtime"] or 0) - (d["mtime"] or 0)) >= 1)


# ------------------------------------------------------------------------- one run at a time
def single_run_lock():
    """Stop if another push is already running (e.g. the daily task while you run run_push.bat).
    The operating system releases the lock automatically when the process ends, even on a crash."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".push.lock")
    fh = open(path, "a+")
    try:
        if os.name == "nt":
            import msvcrt
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("Another push is already running. Nothing to do; it will be picked up next time.")
        sys.exit(0)
    return fh            # keep the file open (and locked) until the script ends


# ------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--no-rescan", action="store_true", help="skip the local rescan")
    ap.add_argument("--no-ocr", action="store_true", help="rescan without OCR (faster)")
    ap.add_argument("--text-only", action="store_true", help="send text now, original files later")
    ap.add_argument("--keep-deleted", action="store_true", help="do not remove sources deleted locally")
    ap.add_argument("--dry-run", action="store_true", help="show what would change, send nothing")
    a = ap.parse_args()
    _lock = single_run_lock()  # noqa: F841  (held until the end of the run)
    t0 = time.time()

    # 1. Rescan --------------------------------------------------------------------
    if not a.no_rescan:
        print("1/5  Rescanning the documents folder…", flush=True)
        sys.path.insert(0, LIB_DIR)
        import library_core as lc
        stats = lc.sync(lc.DOCS_DIR, lc.DB_PATH, allow_ocr=not a.no_ocr)
        print(f"     {stats}")

    # 2. Compare -------------------------------------------------------------------
    sb = Supabase()
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    local = local_docs(conn)
    print(f"2/5  Comparing {len(local)} local sources with the online library…", flush=True)
    remote = {r["rel_path"]: r for r in sb.select_all(
        "docs", "id,rel_path,sig,src_size,src_mtime,storage_path")}
    todo = [d for rel, d in local.items() if (remote.get(rel) or {}).get("sig") != d["sig"]]
    gone = [r for rel, r in remote.items() if rel not in local]
    print(f"     {len(todo)} new/changed, {len(gone)} deleted locally, {len(local) - len(todo)} unchanged")
    if a.dry_run:
        for d in todo:
            print("     +", d["rel_path"])
        for r in gone:
            print("     -", r["rel_path"])
        return

    errors, files_todo = [], []

    # 3. Pass A: details + text ----------------------------------------------------
    print(f"3/5  Sending details and text of {len(todo)} sources…", flush=True)
    for i, d in enumerate(todo, 1):
        rel, prev = d["rel_path"], remote.get(d["rel_path"])
        print(f"     [{i}/{len(todo)}] {rel}", flush=True)
        try:
            body = doc_payload(d)
            if needs_file(d, prev):
                full = os.path.join(DOCS_DIR, *rel.split("/"))
                if os.path.getsize(full) > MAX_FILE:
                    errors.append(f"{rel}: file over 50 MB, kept offline (its text is searchable)")
                    body["sig"] = d["sig"]
                else:
                    body["sig"] = PENDING            # completed in pass B
            else:
                body["sig"] = d["sig"]
                body["src_size"], body["src_mtime"] = d["size"], d["mtime"]
            if not prev:
                body["first_seen_at"] = first_seen(d) or datetime.now(timezone.utc).isoformat()
            doc_id = sb.upsert("docs", [body], "rel_path")[0]["id"]
            if body["sig"] == PENDING:
                files_todo.append((os.path.getsize(os.path.join(DOCS_DIR, *rel.split("/"))), doc_id, d))

            # replace the passages: delete the old ones, insert the new ones in batches
            sb.delete("chunks", doc_id=f"eq.{doc_id}")
            rows = [{"doc_id": doc_id, "seq": c["seq"], "page": c["page"], "title": clean(d["title"]),
                     "text": clean(c["text"])}
                    for c in conn.execute("SELECT seq, page, text FROM chunks WHERE doc_id=? ORDER BY seq",
                                          (d["id"],)) if (c["text"] or "").strip()]
            for j in range(0, len(rows), CHUNK_BATCH):
                sb.insert("chunks", rows[j:j + CHUNK_BATCH])
        except Exception as exc:  # noqa: BLE001  (one bad source must not stop the run)
            errors.append(f"{rel}: {exc}")
            try:
                sb.update("docs", {"sig": "retry"}, rel_path=f"eq.{rel}")   # retried next run
            except Exception:  # noqa: BLE001
                pass
    sb.update("app_settings", {"value": datetime.now().strftime("%Y-%m-%d %H:%M")}, key="eq.last_sync")

    # 4. Pass B: original files (smallest first) --------------------------------------
    if a.text_only:
        print(f"4/5  Skipping {len(files_todo)} original files (--text-only). Run again to send them.")
    else:
        files_todo.sort(key=lambda x: x[0])
        total_mb = sum(s for s, _, _ in files_todo) / 1e6
        print(f"4/5  Uploading {len(files_todo)} original files ({total_mb:.0f} MB)…", flush=True)
        done_mb = 0.0
        for i, (size, doc_id, d) in enumerate(files_todo, 1):
            rel = d["rel_path"]
            done_mb += size / 1e6
            print(f"     [{i}/{len(files_todo)}] {size / 1e6:5.1f} MB  {rel}   ({done_mb:.0f}/{total_mb:.0f} MB)",
                  flush=True)
            try:
                key = storage_key(rel, d["ext"])
                sb.upload(key, os.path.join(DOCS_DIR, *rel.split("/")), content_type(d["ext"]))
                sb.update("docs", {"storage_path": key, "sig": d["sig"], "src_size": d["size"],
                                   "src_mtime": d["mtime"]}, id=f"eq.{doc_id}")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{rel}: file upload failed ({exc}); its text is online, file retried next run")

    # 5. Remove sources deleted locally ---------------------------------------------
    if gone and not a.keep_deleted:
        print(f"5/5  Removing {len(gone)} sources deleted locally…", flush=True)
        for r in gone:
            try:
                sb.delete("docs", id=f"eq.{r['id']}")          # passages go too (on delete cascade)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{r['rel_path']}: could not remove ({exc})")
        keys = [r["storage_path"] for r in gone if r["storage_path"]]
        if keys:
            try:
                sb.remove(keys)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"removing files: {exc}")
    else:
        print("5/5  Nothing to remove.")

    print(f"\nDone in {time.time() - t0:.0f} s: {len(todo)} sources sent, {len(errors)} problems.")
    for e in errors:
        print("  ! " + e)
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
