"""Push the local library to the online library (Supabase).

What it does, in order:
  1. Rescans the documents folder (same as opening the library app), unless --no-rescan.
  2. Compares the local index (data/library.db) with the online database.
  3. New or changed sources: uploads the original file, the details and the extracted text.
  4. Sources deleted locally: removes them online too (use --keep-deleted to skip).

Run it with run_push.bat (double-click). Safe to run as often as you like: only changes are sent.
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

EXTRA_TYPES = {".msg": "application/vnd.ms-outlook", ".link": "application/json",
               ".jfif": "image/jpeg", ".md": "text/markdown"}
MAX_FILE = 50 * 1024 * 1024          # Supabase free-plan limit per file
CHUNK_BATCH = 300


def clean(text):
    return text.replace("\x00", "") if isinstance(text, str) else text


def storage_key(rel_path, ext):
    return f"files/{hashlib.sha1(rel_path.encode('utf-8')).hexdigest()[:24]}{(ext or '').lower()}"


def content_type(ext):
    return EXTRA_TYPES.get(ext) or mimetypes.guess_type("x" + (ext or ""))[0] or "application/octet-stream"


def first_seen(row):
    """Date the source entered the library: when it was added, else the file's date."""
    for value, fmt in ((row["added_at"], "%Y-%m-%d %H:%M"), (row["modified"], "%Y-%m-%d")):
        try:
            return datetime.strptime(value, fmt).replace(tzinfo=timezone.utc).isoformat()
        except (TypeError, ValueError):
            continue
    return None


def local_docs(conn):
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


def doc_payload(d, storage_path):
    return {
        "rel_path": d["rel_path"], "title": clean(d["title"]), "folder": d["folder"], "ext": d["ext"],
        "size": d["size"], "modified": d["modified"] or None, "pages": d["pages"], "chars": d["chars"],
        "status": d["status"], "ocr": bool(d["ocr"]), "doc_type": d["doc_type"], "subject": d["subject"],
        "subjects": d["subjects"], "source_kind": d["source_kind"], "url": d["url"],
        "author": clean(d["author"]), "published": d["published"], "tags": clean(d["tags"]),
        "notes": clean(d["notes"]), "added_at": d["added_at"], "storage_path": storage_path,
        "src_size": d["size"], "src_mtime": d["mtime"], "meta_hash": d["meta_hash"], "sig": d["sig"],
        "synced_at": datetime.now(timezone.utc).isoformat(),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--no-rescan", action="store_true", help="skip the local rescan")
    ap.add_argument("--no-ocr", action="store_true", help="rescan without OCR (faster)")
    ap.add_argument("--keep-deleted", action="store_true", help="do not remove sources deleted locally")
    ap.add_argument("--dry-run", action="store_true", help="show what would change, send nothing")
    a = ap.parse_args()
    t0 = time.time()

    if not a.no_rescan:
        print("1/4  Rescanning the documents folder…", flush=True)
        sys.path.insert(0, LIB_DIR)
        import library_core as lc
        stats = lc.sync(lc.DOCS_DIR, lc.DB_PATH, allow_ocr=not a.no_ocr)
        print(f"     {stats}")

    sb = Supabase()
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    local = local_docs(conn)
    print(f"2/4  Comparing {len(local)} local sources with the online library…", flush=True)
    remote = {r["rel_path"]: r for r in sb.select_all(
        "docs", "id,rel_path,sig,src_size,src_mtime,storage_path")}

    todo = [d for rel, d in local.items() if (remote.get(rel) or {}).get("sig") != d["sig"]]
    gone = [r for rel, r in remote.items() if rel not in local]
    print(f"     {len(todo)} new/changed, {len(gone)} deleted locally, "
          f"{len(local) - len(todo)} unchanged")
    if a.dry_run:
        for d in todo:
            print("     +", d["rel_path"])
        for r in gone:
            print("     -", r["rel_path"])
        return

    errors = []
    print("3/4  Uploading…", flush=True)
    for i, d in enumerate(todo, 1):
        rel, prev = d["rel_path"], remote.get(d["rel_path"])
        print(f"     [{i}/{len(todo)}] {rel}", flush=True)
        try:
            full = os.path.join(DOCS_DIR, *rel.split("/"))
            key = prev["storage_path"] if prev else None
            file_changed = (not prev or not prev["storage_path"] or prev["src_size"] != d["size"]
                            or abs((prev["src_mtime"] or 0) - (d["mtime"] or 0)) >= 1)
            if file_changed and os.path.isfile(full):
                if os.path.getsize(full) > MAX_FILE:
                    errors.append(f"{rel}: file over 50 MB, kept offline (text is still searchable)")
                else:
                    key = storage_key(rel, d["ext"])
                    sb.upload(key, full, content_type(d["ext"]))
            body = doc_payload(d, key)
            if not prev:
                body["first_seen_at"] = first_seen(d) or datetime.now(timezone.utc).isoformat()
            doc_id = sb.upsert("docs", [body], "rel_path")[0]["id"]

            sb.delete("chunks", doc_id=f"eq.{doc_id}")
            rows = [{"doc_id": doc_id, "seq": c["seq"], "page": c["page"], "title": clean(d["title"]),
                     "text": clean(c["text"])}
                    for c in conn.execute("SELECT seq, page, text FROM chunks WHERE doc_id=? ORDER BY seq",
                                          (d["id"],)) if (c["text"] or "").strip()]
            for j in range(0, len(rows), CHUNK_BATCH):
                sb.insert("chunks", rows[j:j + CHUNK_BATCH])
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{rel}: {exc}")
            try:   # make sure it is retried next time
                sb.update("docs", {"sig": "retry"}, rel_path=f"eq.{rel}")
            except Exception:  # noqa: BLE001
                pass

    if gone and not a.keep_deleted:
        print(f"4/4  Removing {len(gone)} sources deleted locally…", flush=True)
        for r in gone:
            try:
                sb.delete("docs", id=f"eq.{r['id']}")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{r['rel_path']}: could not remove ({exc})")
        keys = [r["storage_path"] for r in gone if r["storage_path"]]
        if keys:
            try:
                sb.remove(keys)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"removing files: {exc}")
    else:
        print("4/4  Nothing to remove.")

    sb.update("app_settings", {"value": datetime.now().strftime("%Y-%m-%d %H:%M")}, key="eq.last_sync")
    print(f"\nDone in {time.time() - t0:.0f} s: {len(todo) - len(errors)} uploaded, {len(errors)} problems.")
    for e in errors:
        print("  ! " + e)
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
