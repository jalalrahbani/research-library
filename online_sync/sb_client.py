r"""Small Supabase client (REST + Storage) used by the sync and backup scripts.

Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from a private .env file (or the environment).
The service-role / secret key bypasses the access rules: keep .env private, never upload it.

WHERE THE .env FILE LIVES (first one found wins)
    1. %USERPROFILE%\.research-library\.env   <- recommended: outside OneDrive, so the secret key
                                                is never copied to the cloud or shared with the folder.
                                                move_secret_key.bat moves it there in one click.
    2. online_sync\.env                         <- old location, inside the OneDrive library folder.
"""
import os
import sys
import time
from urllib.parse import quote

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

HERE = os.path.dirname(os.path.abspath(__file__))
LIB_DIR = os.path.dirname(HERE)                       # the library folder
DB_PATH = os.path.join(LIB_DIR, "data", "library.db")
DOCS_DIR = os.path.join(LIB_DIR, "documents")
BACKUP_DIR = os.path.join(LIB_DIR, "backups")
BUCKET = "library"
SAFE_ENV = os.path.join(os.path.expanduser("~"), ".research-library", ".env")   # outside OneDrive
OLD_ENV = os.path.join(HERE, ".env")                                            # inside OneDrive


def env_path():
    """The .env file in use: the safe location first, the old one as a fallback."""
    return SAFE_ENV if os.path.exists(SAFE_ENV) else OLD_ENV


def load_env():
    path = env_path()
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    k, v = k.strip(), v.strip().strip('"').strip("'").strip()
                    while v.upper().startswith(k.upper() + "="):   # "KEY=KEY=value" pasted by mistake
                        v = v[len(k) + 1:].strip().strip('"').strip("'").strip()
                    os.environ.setdefault(k, v)
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key or "PASTE" in key:
        sys.exit(f"Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY: fill in {SAFE_ENV} (or online_sync\\.env) first.")
    return url, key


class Supabase:
    def __init__(self, url=None, key=None):
        if not url:
            url, key = load_env()
        self.url = url
        self.s = requests.Session()
        # Automatic retries for flaky connections (Wi-Fi drops, "connection forcibly closed",
        # Supabase briefly busy). Connection errors are retried for every request: the request
        # never reached the server, so it is safe. Read timeouts and 5xx answers are retried only
        # for requests that are safe to repeat (GET, DELETE...). Waits 1.5s, 3s, 6s, 12s... between tries.
        retry = Retry(total=8, connect=8, read=3, status=4, backoff_factor=1.5,
                      status_forcelist=(429, 500, 502, 503, 504, 520, 522, 524),
                      respect_retry_after_header=True, raise_on_status=False)
        adapter = HTTPAdapter(max_retries=retry)
        self.s.mount("https://", adapter)
        self.s.mount("http://", adapter)
        self.s.headers["apikey"] = key
        if not key.startswith("sb_"):                 # legacy JWT keys also go in Authorization
            self.s.headers["Authorization"] = f"Bearer {key}"

    # ---------------------------------------------------------------- database (PostgREST)
    def _check(self, r, what):
        if r.status_code >= 300:
            raise RuntimeError(f"{what}: HTTP {r.status_code} {r.text[:400]}")
        return r

    def select_all(self, table, cols="*", order="id", page=1000):
        out, offset = [], 0
        while True:
            r = self._check(self.s.get(f"{self.url}/rest/v1/{table}", timeout=120, params={
                "select": cols, "order": order, "limit": page, "offset": offset}), f"read {table}")
            rows = r.json()
            out += rows
            if len(rows) < page:
                return out
            offset += page

    def upsert(self, table, rows, on_conflict):
        r = self.s.post(f"{self.url}/rest/v1/{table}", params={"on_conflict": on_conflict}, json=rows,
                        headers={"Prefer": "resolution=merge-duplicates,return=representation"},
                        timeout=180)
        return self._check(r, f"upsert {table}").json()

    def insert(self, table, rows):
        r = self.s.post(f"{self.url}/rest/v1/{table}", json=rows,
                        headers={"Prefer": "return=minimal"}, timeout=180)
        self._check(r, f"insert {table}")

    def delete(self, table, **filters):
        r = self.s.delete(f"{self.url}/rest/v1/{table}", timeout=120,
                          params={k: v for k, v in filters.items()})
        self._check(r, f"delete {table}")

    def update(self, table, values, **filters):
        r = self.s.patch(f"{self.url}/rest/v1/{table}", json=values, timeout=60,
                         params={k: v for k, v in filters.items()})
        self._check(r, f"update {table}")

    # ---------------------------------------------------------------- storage
    def upload(self, key, path, content_type, attempts=4):
        """Upload one file (x-upsert: replaces an older version). A dropped connection in the
        middle of a big file is retried from the start, up to `attempts` times."""
        for attempt in range(1, attempts + 1):
            try:
                with open(path, "rb") as fh:
                    r = self.s.post(f"{self.url}/storage/v1/object/{BUCKET}/{quote(key)}", data=fh,
                                    headers={"Content-Type": content_type, "x-upsert": "true",
                                             "cache-control": "3600"}, timeout=(30, 1800))
                self._check(r, f"upload {key}")
                return
            except (requests.ConnectionError, requests.Timeout):
                if attempt == attempts:
                    raise
                time.sleep(5 * attempt)

    def remove(self, keys):
        for i in range(0, len(keys), 100):
            r = self.s.delete(f"{self.url}/storage/v1/object/{BUCKET}",
                              json={"prefixes": keys[i:i + 100]}, timeout=120)
            self._check(r, "remove files")
