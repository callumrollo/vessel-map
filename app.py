"""Minimal situational-awareness map server.

    python app.py            -> http://localhost:5000

Settings (environment variables):
    HOST, PORT      address to listen on                             (default: 0.0.0.0, 5000)
    DATA_DIR        folder with *.csv / *.geojson position files   (default: data)
    DB_PATH         SQLite file                                      (default: tracks.sqlite)
    PMTILES         offline basemap built by make_tiles.py           (default: tiles/basemap.pmtiles)
                    Used when it exists and neither TILE_URL nor STYLE_URL is set.
    TILE_URL        raster XYZ template from your tileserver, e.g.
                    http://127.0.0.1:8000/emodnet/{z}/{x}/{y}.png
                    Tiles are proxied through this app (/tiles/...), so the tileserver
                    needs no CORS headers. Missing tiles come back transparent.
    TILE_SCHEME     xyz (default) or tms (y axis flipped, common for MBTiles exports)
    TILE_MAXZOOM    highest zoom the tileset has; MapLibre enlarges tiles beyond it
    STYLE_URL       OR a full MapLibre style.json URL (vector tiles); wins over TILE_URL
                    (not proxied: that server must send CORS headers itself)
    HISTORY_HOURS   how much history the page loads at start         (default: 48)
    STALE_MINUTES   fix older than this is drawn as stale            (default: 20)
"""
import logging
import os
import struct
import time
import urllib.error
import urllib.request
import zlib
from pathlib import Path

from flask import Flask, Response, abort, jsonify, request, send_file, send_from_directory

import ingest

BASE = Path(__file__).parent
DATA_DIR = Path(os.environ.get("DATA_DIR", BASE / "data"))
DB_PATH = os.environ.get("DB_PATH", str(BASE / "tracks.sqlite"))
TILE_URL = os.environ.get("TILE_URL", "")
PMTILES = Path(os.environ.get("PMTILES", BASE / "tiles" / "basemap.pmtiles"))
FONTS = BASE / "static" / "vendor" / "fonts"
CONFIG = {
    "tileUrl": "tiles/{z}/{x}/{y}" if TILE_URL else "",
    "tileScheme": os.environ.get("TILE_SCHEME", "xyz"),
    "tileMaxZoom": int(os.environ.get("TILE_MAXZOOM", 22)),
    "styleUrl": os.environ.get("STYLE_URL", ""),
    "staleSeconds": float(os.environ.get("STALE_MINUTES", 20)) * 60,
    "maxGapSeconds": 2 * 60 * 60,   # don't draw a track line across gaps longer than this
    "refreshSeconds": 30,
}
HISTORY_S = float(os.environ.get("HISTORY_HOURS", 48)) * 3600

app = Flask(__name__, static_folder="static", static_url_path="")


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/config")
def config():
    # Checked per request, so a basemap built while the app runs is used on the next page load.
    return jsonify({**CONFIG, "pmtilesUrl": "basemap.pmtiles" if PMTILES.is_file() else ""})


@app.get("/basemap.pmtiles")
def basemap():
    """The whole basemap as one file; the browser reads the parts it needs via HTTP Range requests."""
    if not PMTILES.is_file():
        abort(404)
    return send_file(PMTILES, mimetype="application/octet-stream", conditional=True, max_age=3600)


@app.get("/glyphs/<fontstack>/<int:lo>-<int:hi>.pbf")
def glyphs(fontstack, lo, hi):
    """Label glyphs. Ranges get_vendor.py didn't fetch come back empty (those characters
    are simply not drawn) instead of 404, which would make MapLibre log errors."""
    for font in fontstack.split(","):
        f = (FONTS / font.strip() / f"{lo}-{hi}.pbf").resolve()
        if f.is_relative_to(FONTS.resolve()) and f.is_file():
            return send_file(f, mimetype="application/x-protobuf", max_age=86400)
    return Response(b"", mimetype="application/x-protobuf", headers={"Cache-Control": "max-age=86400"})


def _blank_png():
    """1x1 fully transparent PNG, served in place of tiles the tileserver doesn't have."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)            # 1x1, 8-bit RGBA
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(b"\x00\x00\x00\x00\x00")) + chunk(b"IEND", b""))


BLANK_PNG = _blank_png()
# Ignore any http_proxy settings: the tileserver is local.
_tile_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_missing_logged = 0


@app.get("/tiles/<int:z>/<int:x>/<int:y>")
def tile(z, x, y):
    """Pass a tile request on to TILE_URL, so the browser only ever talks to this app."""
    global _missing_logged
    if not TILE_URL:
        return Response(status=404)
    url = TILE_URL.format(z=z, x=x, y=y)
    try:
        with _tile_opener.open(url, timeout=5) as r:
            return Response(r.read(), content_type=r.headers.get("Content-Type", "image/png"),
                            headers={"Cache-Control": "max-age=86400"})
    except urllib.error.HTTPError as e:
        if e.code == 404:
            if _missing_logged < 5:          # log the first few to help debug paths / tms / zoom
                app.logger.warning("tile not found upstream: %s", url)
                _missing_logged += 1
            return Response(BLANK_PNG, content_type="image/png", headers={"Cache-Control": "max-age=3600"})
        return Response(f"tileserver answered {e.code}", status=502)
    except (urllib.error.URLError, TimeoutError) as e:
        return Response(f"tileserver unreachable: {e}", status=502)


@app.get("/api/fixes")
def fixes():
    """Fixes added since `after` (a rowid cursor), grouped by platform.

    The first call (after=0) returns the last HISTORY_HOURS. Later calls return only
    rows inserted since, which also picks up late-arriving older data.
    """
    after = int(request.args.get("after", 0))
    con = ingest.connect(DB_PATH)
    try:
        sql = "SELECT rowid, platform, t, lon, lat FROM fixes WHERE rowid > ?"
        args = [after]
        if after == 0:
            sql += " AND t >= ?"
            args.append(time.time() - HISTORY_S)
        rows = con.execute(sql + " ORDER BY platform, t", args).fetchall()
        cursor = con.execute("SELECT COALESCE(MAX(rowid), 0) FROM fixes").fetchone()[0]
        urls = dict(con.execute("SELECT platform, url FROM platform_urls"))   # small: send all
    finally:
        con.close()

    out = {}
    for _, platform, t, lon, lat in rows:
        out.setdefault(platform, []).append([t, round(lon, 6), round(lat, 6)])
    return jsonify(cursor=max(cursor, after), now=time.time(), fixes=out, urls=urls)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s: %(message)s")
    try:
        DATA_DIR.mkdir(exist_ok=True)
    except OSError as e:     # e.g. read-only under systemd; scanning starts once the folder exists
        app.logger.warning("can't create DATA_DIR %s (%s); waiting for it to appear", DATA_DIR, e)
    ingest.scan(ingest.connect(DB_PATH), DATA_DIR)        # import what's there before serving
    ingest.start_background_scan(DB_PATH, DATA_DIR, every_s=10)
    # Flask's built-in server, threaded: plenty for a handful of browsers on a local network.
    # No debug reloader: it would start two scanners.
    app.run(host=os.environ.get("HOST", "0.0.0.0"), port=int(os.environ.get("PORT", 5000)), threaded=True)
