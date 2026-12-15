// Live map + time slider. Data model: tracks[platform] = [[t, lon, lat], ...] sorted by t.
const N_COLORS = 8;   // platform colours --c0..--c7, defined per theme in index.html
const S = {
  cfg: null, map: null,
  cursor: 0, tracks: {}, color: {}, markers: {},
  visible: [], groups: [], grouping: true,     // see layoutMarkers()
  current: {}, urls: {},                       // platform -> fix shown at slider time / link
  T: 0, tMin: 0, tMax: 0, live: true, playing: null,
  trail: 6 * 3600,
};
const $ = id => document.getElementById(id);
const fmt = t => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);   // text -> safe HTML
const ago = s => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;

if (!window.maplibregl) { $('novendor').style.display = 'grid'; throw new Error('maplibre-gl missing'); }

// Themes. Map colours in the files (basemap-style.json, the layers added below) are the light
// theme; dark mode swaps in these paint values. UI colours are CSS variables (index.html).
const DARK_PAINT = {
  land: { 'background-color': '#1b2731' },
  water: { 'fill-color': '#0b1620' },
  border: { 'line-color': '#4a6070' },
  'border-disputed': { 'line-color': '#4a6070' },
  'water-name': { 'text-color': '#4f7894', 'text-halo-color': '#0b1620' },
  'country-name': { 'text-color': '#8aa0b0', 'text-halo-color': '#1b2731' },
  bg: { 'background-color': '#0b1620' },
  grid: { 'line-color': '#1d3346' },
};
const lightPaint = {};      // light values of the paint properties above, saved before overwriting
const ownLayers = new Set(['bg', 'grid', 'tracks']);   // plus the basemap's, when it's ours

function trackColor() {     // a platform's colour index -> the current theme's colour
  return ['to-color', ['at', ['get', 'ci'], ['literal', [...Array(N_COLORS).keys()].map(i => cssVar(`--c${i}`))]]];
}

function setDark(dark) {
  S.dark = dark;
  document.documentElement.classList.toggle('dark', dark);
  try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch {}
  $('theme').textContent = dark ? 'Light' : 'Dark';
  $('theme').title = `Switch to ${dark ? 'light' : 'dark'} mode`;
  const map = S.map;
  if (!map) return;
  for (const [id, props] of Object.entries(DARK_PAINT)) {
    if (!ownLayers.has(id) || !map.getLayer(id)) continue;
    lightPaint[id] ??= {};
    for (const [k, v] of Object.entries(props)) {
      if (!(k in lightPaint[id])) lightPaint[id][k] = map.getPaintProperty(id, k);
      map.setPaintProperty(id, k, dark ? v : lightPaint[id][k]);
    }
  }
  if (map.getLayer('tracks')) map.setPaintProperty('tracks', 'line-color', trackColor());
}

// Apply dark colours to a style before the map is created, so dark mode doesn't flash light.
function darken(style) {
  for (const l of style.layers) {
    const d = DARK_PAINT[l.id];
    if (!d) continue;
    l.paint ??= {}; lightPaint[l.id] = {};
    for (const k in d) { lightPaint[l.id][k] = l.paint[k]; l.paint[k] = d[k]; }
  }
  return style;
}

// Base map, first match wins: STYLE_URL (vector style from a tileserver), TILE_URL (raster,
// proxied), the local basemap.pmtiles, or nothing (a lat/lon grid is added in main()).
async function baseStyle(cfg) {
  if (cfg.styleUrl) return cfg.styleUrl;
  const style = { version: 8, sources: {}, layers: [
    { id: 'bg', type: 'background', paint: { 'background-color': '#e9eef2' } }] };
  if (cfg.tileUrl) {
    style.sources.base = { type: 'raster', tiles: [new URL(cfg.tileUrl, location.href).href.replace(/%7B/g, '{').replace(/%7D/g, '}')],
                           tileSize: 256, scheme: cfg.tileScheme, maxzoom: cfg.tileMaxZoom };
    style.layers.push({ id: 'base', type: 'raster', source: 'base' });
  } else if (cfg.pmtilesUrl && window.pmtiles) {
    const s = await (await fetch('basemap-style.json')).json();
    s.sources.basemap.url = 'pmtiles://' + new URL(cfg.pmtilesUrl, location.href).href;
    s.glyphs = new URL('glyphs/', location.href).href + '{fontstack}/{range}.pbf';
    s.layers.forEach(l => ownLayers.add(l.id));
    return S.dark ? darken(s) : s;
  }
  return S.dark ? darken(style) : style;
}

// Without a tileserver the map is empty; a lat/lon grid at least gives scale.
function graticule(step = 0.1) {
  const f = [];
  for (let lon = -180; lon <= 180; lon += step)
    f.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[lon, -85], [lon, 85]] } });
  for (let lat = -80; lat <= 80; lat += step)
    f.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[-180, lat], [180, lat]] } });
  return { type: 'FeatureCollection', features: f };
}

// One small LineString per pair of consecutive fixes, tagged with the later fix's time,
// so the time window becomes a GPU-side filter instead of rebuilding geometry.
function segments() {
  const features = [];
  for (const [p, fx] of Object.entries(S.tracks)) {
    for (let i = 1; i < fx.length; i++) {
      if (fx[i][0] - fx[i - 1][0] > S.cfg.maxGapSeconds) continue;
      features.push({ type: 'Feature',
        properties: { p, t: fx[i][0], ci: S.color[p] },
        geometry: { type: 'LineString', coordinates: [fx[i - 1].slice(1), fx[i].slice(1)] } });
    }
  }
  return { type: 'FeatureCollection', features };
}

// Index of the last fix at or before T (binary search), or -1.
function fixAt(fx, T) {
  let lo = 0, hi = fx.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (fx[m][0] <= T) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

function render() {
  const { map, T } = S;
  map.setFilter('tracks', ['all', ['<=', ['get', 't'], T], ['>', ['get', 't'], T - S.trail]]);
  $('clock').textContent = fmt(T);
  $('slider').value = T;

  const rows = [];
  S.visible = [];
  for (const p of Object.keys(S.tracks).sort()) {
    const fx = S.tracks[p], i = fixAt(fx, T), m = S.markers[p];
    if (i < 0) continue;
    const [t, lon, lat] = fx[i], age = T - t, stale = age > S.cfg.staleSeconds;
    m.setLngLat([lon, lat]);
    m.getElement().classList.toggle('stale', stale);
    S.visible.push({ p, lngLat: [lon, lat], stale });
    S.current[p] = { t, lon, lat, age, stale };
    if (m.getPopup().isOpen()) m.getPopup().setDOMContent(popupContent(p));
    rows.push(`<div class="row${stale ? ' stale' : ''}" data-p="${esc(p)}">
      <span class="sw" style="background:var(--c${S.color[p]})"></span><b>${esc(p)}</b><span class="age">${ago(age)}</span>
      <small>${lat.toFixed(4)}°, ${lon.toFixed(4)}° · ${fmt(t).slice(11)}</small></div>`);
  }
  $('list').innerHTML = rows.join('') || '<i>no fixes before this time</i>';
  layoutMarkers();
}

// Popup shown when a vessel marker is clicked: name, fix time and position, and its link
// (url column in the data) if it has one. Built with DOM methods: names and links come
// from data files, so they must never be parsed as HTML.
function popupContent(p) {
  const c = S.current[p], div = document.createElement('div');
  const line = (tag, text, cls) => {
    const e = div.appendChild(document.createElement(tag));
    e.textContent = text; if (cls) e.className = cls; return e;
  };
  line('b', p);
  if (c) {
    line('div', `${fmt(c.t)} · ${ago(c.age)} old`, c.stale ? 'stale' : '');
    line('div', `${c.lat.toFixed(4)}°, ${c.lon.toFixed(4)}°`);
  }
  const url = S.urls[p];
  if (url) {
    const a = line('a', `${new URL(url).hostname} ↗`);
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = url;
  }
  return div;
}

// ---- Grouping: vessels whose marker + label would overlap on screen are drawn as one
// numbered circle. Done here rather than with MapLibre's clustering so it needs no font
// files and works with any basemap. Recomputed on every render and map move.
const GROUP_MAX_ZOOM = 14;      // at this zoom and closer, never group
const ctx2d = document.createElement('canvas').getContext('2d');
const labelWidth = {};          // platform -> label width in px (same font as .mk span)

const groupSize = n => Math.min(22 + 4 * Math.log2(n), 44);     // circle diameter, px

// Screen rectangle covered by a lone marker + its label, or by a group circle (+ border).
function vesselBox(p, x, y) {
  if (!(p in labelWidth)) {
    ctx2d.font = `600 12px ${getComputedStyle(document.body).fontFamily}`;
    labelWidth[p] = ctx2d.measureText(p).width;
  }
  return { x0: x - 9, x1: x + 18 + labelWidth[p], y0: y - 10, y1: y + 10 };
}
function groupBox(n, x, y) {
  const r = groupSize(n) / 2 + 4;
  return { x0: x - r, x1: x + r, y0: y - r, y1: y + r };
}
const overlap = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

function setShown(marker, on) {
  if (on !== !!marker._shown) { on ? marker.addTo(S.map) : marker.remove(); marker._shown = on; }
}

// Start with every vessel on its own, then keep merging any two items (vessels or groups)
// whose boxes overlap until none do. A group sits at the mean screen position of its members.
function cluster(vs) {
  let items = vs.map(v => {
    const { x, y } = S.map.project(v.lngLat);
    return { members: [v], x, y, box: vesselBox(v.p, x, y) };
  });
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i], b = items[j];
        if (!overlap(a.box, b.box)) continue;
        const na = a.members.length, nb = b.members.length, n = na + nb;
        a.x = (a.x * na + b.x * nb) / n; a.y = (a.y * na + b.y * nb) / n;
        a.members = a.members.concat(b.members);
        a.box = groupBox(n, a.x, a.y);
        items.splice(j, 1); j = i; merged = true;   // a grew: recheck it against everything after it
      }
    }
  }
  return items;
}

function layoutMarkers() {
  const grouping = S.grouping && S.map.getZoom() < GROUP_MAX_ZOOM;
  const items = grouping ? cluster(S.visible) : S.visible.map(v => ({ members: [v] }));
  const single = new Set(items.filter(it => it.members.length === 1).map(it => it.members[0].p));
  const groups = items.filter(it => it.members.length > 1);
  for (const [p, m] of Object.entries(S.markers)) setShown(m, single.has(p));

  // Reuse group markers; make more if needed, hide the rest.
  while (S.groups.length < groups.length) {
    const el = document.createElement('div');
    el.className = 'grp';
    const m = new maplibregl.Marker({ element: el });
    el.onclick = () => {        // zoom in until the group splits
      const b = new maplibregl.LngLatBounds();
      m._members.forEach(v => b.extend(v.lngLat));
      S.map.fitBounds(b, { padding: 100, maxZoom: GROUP_MAX_ZOOM, duration: 600 });
    };
    S.groups.push(m);
  }
  S.groups.forEach((m, i) => {
    const g = groups[i];
    if (!g) return setShown(m, false);
    const vs = g.members;
    m._members = vs;
    const el = m.getElement();
    el.textContent = vs.length;
    el.title = vs.map(v => v.p).join('\n') + '\n(click to zoom in)';
    el.classList.toggle('stale', vs.every(v => v.stale));
    el.style.setProperty('--size', `${groupSize(vs.length)}px`);
    m.setLngLat(S.map.unproject([g.x, g.y]));
    setShown(m, true);
  });
}

let layoutPending = false;      // at most one re-layout per frame while the map moves
function scheduleLayout() {
  if (layoutPending) return;
  layoutPending = true;
  requestAnimationFrame(() => { layoutPending = false; layoutMarkers(); });
}

function setGrouping(on) {
  S.grouping = on;
  $('group').classList.toggle('on', on);
  try { localStorage.setItem('grouping', on ? 'on' : 'off'); } catch {}
  if (S.map) layoutMarkers();
}

async function refresh() {
  try {
    const r = await (await fetch(`api/fixes?after=${S.cursor}`)).json();
    S.cursor = r.cursor;
    S.urls = r.urls || {};
    let added = 0;
    for (const [p, fx] of Object.entries(r.fixes)) {
      if (!S.tracks[p]) {
        S.tracks[p] = [];
        S.color[p] = Object.keys(S.color).length % N_COLORS;
        const el = document.createElement('div');
        el.className = 'mk'; el.style.background = `var(--c${S.color[p]})`;
        el.appendChild(document.createElement('span')).textContent = p;
        const popup = new maplibregl.Popup({ offset: 12, maxWidth: '280px', className: 'vessel' });
        popup.on('open', () => popup.setDOMContent(popupContent(p)));
        S.markers[p] = new maplibregl.Marker({ element: el }).setPopup(popup);
      }
      const arr = S.tracks[p], late = arr.length && fx[0][0] < arr[arr.length - 1][0];
      arr.push(...fx); added += fx.length;
      if (late) arr.sort((a, b) => a[0] - b[0]);  // late-arriving older data
    }
    if (added) S.map.getSource('tracks').setData(segments());

    const all = Object.values(S.tracks).flat();
    if (all.length) {
      S.tMin = Math.min(...Object.values(S.tracks).map(a => a[0][0]));
      S.tMax = Math.max(r.now, ...Object.values(S.tracks).map(a => a[a.length - 1][0]));
      $('slider').min = S.tMin; $('slider').max = S.tMax;
      if (S.live) S.T = S.tMax;
      if (!S.fitted) {
        const b = new maplibregl.LngLatBounds();
        all.forEach(f => b.extend([f[1], f[2]]));
        S.map.fitBounds(b, { padding: 60, duration: 0 }); S.fitted = true;
      }
    }
    $('status').textContent = `updated ${new Date().toISOString().slice(11, 19)}Z · ${all.length} fixes`;
    render();
  } catch (e) {
    $('status').textContent = `⚠ update failed: ${e.message}`;  // keep showing the last data
  }
}

function setLive(on) {
  S.live = on; $('live').classList.toggle('on', on);
  if (on) { stopPlay(); S.T = S.tMax; render(); }
}
function stopPlay() { clearInterval(S.playing); S.playing = null; $('play').textContent = '▶'; }

async function main() {
  S.cfg = await (await fetch('api/config')).json();
  setDark(document.documentElement.classList.contains('dark'));   // set before first paint (index.html)
  $('theme').onclick = () => setDark(!S.dark);
  let grouping = true;
  try { grouping = localStorage.getItem('grouping') !== 'off'; } catch {}
  setGrouping(grouping);
  $('group').onclick = () => setGrouping(!S.grouping);
  if (window.pmtiles) maplibregl.addProtocol('pmtiles', new pmtiles.Protocol().tile);
  S.map = new maplibregl.Map({ container: 'map', style: await baseStyle(S.cfg), center: [11.25, 57.55], zoom: 9 });
  S.map.addControl(new maplibregl.NavigationControl(), 'top-left');
  S.map.addControl(new maplibregl.ScaleControl({ unit: 'nautical' }));
  await new Promise(res => S.map.on('load', res));
  S.map.on('move', scheduleLayout);

  if (!S.map.getSource('basemap') && !S.cfg.styleUrl && !S.cfg.tileUrl) {
    S.map.addSource('grid', { type: 'geojson', data: graticule() });
    S.map.addLayer({ id: 'grid', type: 'line', source: 'grid', paint: { 'line-color': '#c9d4dc', 'line-width': 1 } });
  }
  S.map.addSource('tracks', { type: 'geojson', data: segments() });
  S.map.addLayer({ id: 'tracks', type: 'line', source: 'tracks',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': trackColor(), 'line-width': 2.5, 'line-opacity': 0.85 } });
  setDark(S.dark);    // theme the layers just added

  $('slider').oninput = e => { stopPlay(); S.T = +e.target.value; setLive(S.T >= S.tMax - 60); render(); };
  $('trail').onchange = e => { S.trail = +e.target.value; render(); };
  $('live').onclick = () => setLive(!S.live);
  $('play').onclick = () => {
    if (S.playing) return stopPlay();
    setLive(false);
    if (S.T >= S.tMax - 60) S.T = S.tMin;
    const step = (S.tMax - S.tMin) / 300;       // whole range in ~30 s
    $('play').textContent = '❚❚';
    S.playing = setInterval(() => {
      S.T = Math.min(S.T + step, S.tMax); render();
      if (S.T >= S.tMax) setLive(true);
    }, 100);
  };
  $('list').onclick = e => {
    const p = e.target.closest('.row')?.dataset.p;
    if (p) S.map.flyTo({ center: S.markers[p].getLngLat(), zoom: Math.max(S.map.getZoom(), 11) });
  };

  await refresh();
  setInterval(refresh, S.cfg.refreshSeconds * 1000);
}
main();
