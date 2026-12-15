# vessel-map: Vessel and platform live locations

Flask + SQLite backend, MapLibre GL JS frontend, time slider with playback.
Reads position fixes from CSV/GeoJSON files in `data/`, rescans every 10 s, page refreshes every 30 s.


See a live demo at http://callumrollo.com:5000/

Requirements:

- Python 3.9+
- Java 21+

## Run

```bash
pip install flask
python get_vendor.py        # once, while online: MapLibre, PMTiles reader, fonts -> static/vendor/
python make_tiles.py        # once, while online (needs Java 21+): basemap -> tiles/basemap.pmtiles
python fake_data.py         # terminal 1: 6 h of fake history, then a fix per minute
python app.py               # terminal 2: http://localhost:5000
```

Go to  http://localhost:5000 to see the map

## Basemap

`make_tiles.py` builds a world map with [Planetiler](https://github.com/onthegomap/planetiler):
detailed OpenStreetMap coastlines, plus the names of oceans, seas, bays and straits and
country borders and names from Natural Earth. There is no other land detail. What goes in
is defined in `sea_tiles.yml`, using OpenMapTiles layer names. The borders are generalised
(~1 km), so they don't follow the coastline exactly when zoomed right in.

```bash
python make_tiles.py                           # whole world, zoom 0-14 (~750 MB, ~7 min)
python make_tiles.py --maxzoom 10              # ~95 MB (zoom 12: ~270 MB)
python make_tiles.py --bounds 8,54.5,13.5,60   # one area only: min lon,lat,max lon,lat
```

The result is one file, `tiles/basemap.pmtiles`, which the app serves itself, so no
tileserver is needed. Zooming in past `--maxzoom` still works, with a coarser coastline. The
build downloads ~1 GB into `tiles/data/sources/` (reused on later runs, safe to delete).


**N.B. do the above BEFORE GOING TO SEA to download the necessary libraries and tiles**


## Run as a service (Linux, systemd)

This starts the map at boot and restarts it whenever it stops. systemd runs it as a throwaway
user that can't change anything except its track history in `/var/lib/vessel-map`. The steps
assume the app goes in `/opt/vessel-map`; to use another folder, change the paths in
`deploy/vessel-map.service` too.

1. On a machine with internet, in the project folder: build everything the app needs (see
   [Run](#run)), and download Flask so the target needs no internet either. Do this with the
   same Python version (`python3 --version`) and CPU type (x86-64 or ARM) as the target:

   ```bash
   python get_vendor.py
   python make_tiles.py
   pip download -r requirements.txt -d wheels
   ```

2. Copy the app to the target. Leave out the venv (it only works in the folder it was made in)
   and the tile-building downloads. If the target is another machine, copy the project folder
   over first (or `rsync` to it over the network), then run this there in the project folder:

   ```bash
   sudo mkdir -p /opt/vessel-map/tiles
   sudo rsync -a app.py ingest.py requirements.txt static deploy wheels /opt/vessel-map/
   sudo cp tiles/basemap.pmtiles /opt/vessel-map/tiles/
   sudo python3 -m venv /opt/vessel-map/venv
   sudo /opt/vessel-map/venv/bin/pip install --no-index --find-links /opt/vessel-map/wheels -r requirements.txt
   ```

3. Tell it where the position files are. Settings go in `/etc/vessel-map.env`, one per line
   (all settings are listed at the top of `app.py`):

   ```bash
   DATA_DIR=/srv/nav-data
   ```

   The files there must be readable by everyone. If they're only readable by a group, uncomment
   `SupplementaryGroups=` in the service file and put that group's name there. Without
   `DATA_DIR` it uses `/opt/vessel-map/data`, which you'd need to create.

4. Install and start it:

   ```bash
   sudo cp /opt/vessel-map/deploy/vessel-map.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now vessel-map
   ```

   Open `http://<machine>:5000`. If a firewall is on, allow the port (e.g. `sudo ufw allow 5000/tcp`).

| task | command |
|---|---|
| status | `systemctl status vessel-map` |
| live log | `journalctl -u vessel-map -f` |
| after changing settings or files | `sudo systemctl restart vessel-map` |
| stop, and don't start at boot | `sudo systemctl disable --now vessel-map` |
| clear the track history | stop it, `sudo rm /var/lib/vessel-map/tracks.sqlite*`, start it |

To update the app, repeat step 2 and restart. The track history isn't touched. The log's
"development server" warning is expected: Flask's built-in server is fine for a few browsers
on a local network.

## Input formats

Put data from whatever platforms you want to show in the `data` folder in one of the followinf formats:

CSV, one fix per row (column names are case-insensitive; aliases in `ingest.py`):

```
platform,time,lat,lon
RV Skagerak,2026-12-10T14:16:00Z,57.5,11.161
```

An optional `url` (or `link`, `href`) column adds a link to the vessel's popup (click its
marker). Only http/https links are used; a vessel's newest fix with a link wins.

GeoJSON: a FeatureCollection of Points with `platform` and `time` properties (and optionally `url`).
If there's no platform column/property, the file name is used.
Time can be ISO 8601 (no zone = UTC), epoch seconds or epoch ms.

Files may be appended to or rewritten at any time: duplicates are ignored, and a
half-written line or file is skipped and picked up on the next scan. Write GeoJSON
via temp file + rename (as `fake_data.py` does) so it's never read half-finished.

## Files

| file | what |
|---|---|
| `app.py` | Flask server: `/api/config`, `/api/fixes?after=<cursor>` (incremental), basemap file and fonts |
| `ingest.py` | file parsing, SQLite schema, background scanner |
| `static/app.js` | map, tracks, markers, slider, playback, live mode |
| `static/basemap-style.json` | basemap colours and layers |
| `make_tiles.py`, `sea_tiles.yml` | build `tiles/basemap.pmtiles` |
| `deploy/vessel-map.service` | systemd service (see above) |
| `fake_data.py` | ship survey (CSV), 2 drifters (CSV), glider surfacing every 15 min (GeoJSON) |

Delete `tracks.sqlite` to start with an empty history.

---------------------


## Additional options

The map's look is in `static/basemap-style.json` (editable with
[Maputnik](https://maplibre.org/maputnik/)); labels can only use the fonts in `get_vendor.py`.
That file is the default light theme. The dark theme (button at bottom right, remembered per
browser) swaps in the colours in `DARK_PAINT` in `static/app.js`; panel and platform colours
for both themes are CSS variables at the top of `static/index.html`.

### Tiles from your own tileserver

Useful if the vessel has a tileserver or you've tiled up ice imagery etc.

```bash
TILE_URL="http://localhost:8080/styles/basic-preview/{z}/{x}/{y}.png" python app.py   # raster XYZ
STYLE_URL="http://localhost:8080/styles/basic-preview/style.json" python app.py       # vector style
```

Either one replaces the PMTiles basemap. With no basemap at all you get a plain lat/lon grid.

Raster tiles are proxied through the app (`/tiles/z/x/y`), so the tileserver needs no
CORS headers. Tiles it doesn't have are replaced by a transparent tile, and the first
few missing URLs are logged in the app's terminal. If every tile is missing:

- `TILE_SCHEME=tms`: the tileset numbers rows from the bottom (common for MBTiles exports)
- `TILE_MAXZOOM=<n>`: the highest zoom the tileset has; MapLibre enlarges tiles beyond it
