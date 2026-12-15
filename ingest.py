"""Read position fixes from CSV / GeoJSON files into SQLite.

Every fix becomes one row: (platform, t, lat, lon), with t as UTC epoch seconds.
An optional url column/property gives a link per platform (the one on its newest fix wins).
Files are re-read whenever their mtime or size changes; duplicates are ignored
via the (platform, t) primary key, so appending to or rewriting a file is safe.
"""
import csv
import json
import logging
import sqlite3
import threading
import time
from urllib.parse import urlparse
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger("ingest")

SCHEMA = """
CREATE TABLE IF NOT EXISTS fixes (
    platform TEXT NOT NULL,
    t        REAL NOT NULL,          -- UTC epoch seconds
    lat      REAL NOT NULL,
    lon      REAL NOT NULL,
    PRIMARY KEY (platform, t)
);
CREATE INDEX IF NOT EXISTS fixes_t ON fixes(t);
CREATE TABLE IF NOT EXISTS seen_files (path TEXT PRIMARY KEY, mtime REAL, size INTEGER);
CREATE TABLE IF NOT EXISTS platform_urls (
    platform TEXT PRIMARY KEY,
    url      TEXT NOT NULL,
    t        REAL NOT NULL           -- time of the fix the url came from
);
"""
SCHEMA_VERSION = 1   # bump to make every file be read again (e.g. after adding a column)

# Accepted column / property names (case-insensitive)
PLATFORM_KEYS = ("platform", "name", "id", "platform_id")
TIME_KEYS = ("time", "timestamp", "datetime", "t", "utc")
LAT_KEYS = ("lat", "latitude")
LON_KEYS = ("lon", "lng", "long", "longitude")
URL_KEYS = ("url", "link", "href")


def connect(db_path):
    con = sqlite3.connect(db_path, timeout=10)
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    if con.execute("PRAGMA user_version").fetchone()[0] < SCHEMA_VERSION:
        with con:   # re-read all files once; fixes already stored are ignored as duplicates
            con.execute("DELETE FROM seen_files")
            con.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
    return con


def parse_time(value):
    """ISO 8601 (naive = UTC), epoch seconds or epoch milliseconds -> epoch seconds."""
    s = str(value).strip()
    try:
        x = float(s)
        return x / 1000.0 if x > 1e11 else x
    except ValueError:
        pass
    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _pick(d, keys):
    for k in keys:
        if k in d and d[k] not in (None, ""):
            return d[k]
    return None


def _url(value):
    """value if it's an http(s) link, else None: anything else (javascript:, file:...) is
    dropped because it ends up as a clickable link in the browser."""
    s = str(value or "").strip()
    try:
        u = urlparse(s)
    except ValueError:
        return None
    return s if u.scheme in ("http", "https") and u.netloc else None


def _fix(platform, t, lat, lon, url=None):
    t, lat, lon = parse_time(t), float(lat), float(lon)
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError("lat/lon out of range")
    return (str(platform), t, lat, lon, _url(url))


def read_csv(path):
    with open(path, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            row = {(k or "").strip().lower(): (v or "").strip() for k, v in row.items()}
            try:
                yield _fix(_pick(row, PLATFORM_KEYS) or path.stem, _pick(row, TIME_KEYS),
                           _pick(row, LAT_KEYS), _pick(row, LON_KEYS), _pick(row, URL_KEYS))
            except (TypeError, ValueError):
                continue  # bad or half-written line: skip, it will be retried next scan


def read_geojson(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    features = data.get("features", [data] if data.get("type") == "Feature" else [])
    for feat in features:
        geom = feat.get("geometry") or {}
        props = {k.lower(): v for k, v in (feat.get("properties") or {}).items()}
        if geom.get("type") != "Point":
            continue
        lon, lat = geom["coordinates"][:2]
        try:
            yield _fix(_pick(props, PLATFORM_KEYS) or path.stem, _pick(props, TIME_KEYS), lat, lon,
                       _pick(props, URL_KEYS))
        except (TypeError, ValueError):
            continue


READERS = {".csv": read_csv, ".geojson": read_geojson, ".json": read_geojson}


def scan(con, data_dir):
    """Import every new or changed file in data_dir. Returns number of new fixes."""
    added = 0
    for path in sorted(Path(data_dir).glob("*")):
        reader = READERS.get(path.suffix.lower())
        if not reader or not path.is_file():
            continue
        st = path.stat()
        seen = con.execute("SELECT mtime, size FROM seen_files WHERE path=?", (str(path),)).fetchone()
        if seen == (st.st_mtime, st.st_size):
            continue
        try:
            rows = list(reader(path))
        except (OSError, ValueError) as e:  # e.g. GeoJSON caught mid-write
            log.warning("skipping %s for now: %s", path.name, e)
            continue
        cur = con.executemany("INSERT OR IGNORE INTO fixes VALUES (?,?,?,?)", [r[:4] for r in rows])
        urls = {}       # platform -> (t, url) of its newest fix with a url in this file
        for platform, t, _, _, url in rows:
            if url and t >= urls.get(platform, (-1e18,))[0]:
                urls[platform] = (t, url)
        con.executemany("""INSERT INTO platform_urls VALUES (?,?,?) ON CONFLICT(platform) DO UPDATE
                           SET url=excluded.url, t=excluded.t WHERE excluded.t >= platform_urls.t""",
                        [(p, url, t) for p, (t, url) in urls.items()])
        con.execute("INSERT OR REPLACE INTO seen_files VALUES (?,?,?)", (str(path), st.st_mtime, st.st_size))
        con.commit()
        if cur.rowcount:
            log.info("%s: +%d fixes", path.name, cur.rowcount)
        added += max(cur.rowcount, 0)
    return added


def start_background_scan(db_path, data_dir, every_s=10):
    def loop():
        con = connect(db_path)
        while True:
            try:
                scan(con, data_dir)
            except Exception:
                log.exception("scan failed")
            time.sleep(every_s)

    threading.Thread(target=loop, daemon=True, name="ingest").start()
