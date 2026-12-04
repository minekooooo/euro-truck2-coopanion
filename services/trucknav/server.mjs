/**
 * Local TruckNav-compatible route service.
 *
 * This is a standalone test service. It is not bundled into the Coopanion
 * World and it does not import TruckNav's browser app. It reads the graph
 * data downloaded from TruckNav and exposes a tiny HTTP API:
 *
 *   GET  /health
 *   POST /route { game: "ets2"|"ats", start: {x,y}, dest: {x,y} }
 *
 * Game coordinates are converted to WGS84 using the same Mercator math as
 * TruckNav's converters.ts.
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import proj4 from 'proj4';

const ROOT = resolve(process.argv[2] ?? join(import.meta.dirname, '..', '..', 'data', 'trucknav'));
const ASSETS_DIR = join(import.meta.dirname, '..', '..', 'assets');
const PORT = Number(process.env.TRUCKNAV_PORT ?? 17890);
const USER_DIR = resolve(process.env.TRUCKNAV_USER_DIR || join(ROOT, 'user'));
const EARTH_RADIUS = 6370997;
const DEG_LEN = (EARTH_RADIUS * Math.PI) / 180;
const ETS2 = proj4('+proj=lcc +lat_1=37 +lat_2=65 +lat_0=50 +lon_0=15 +R=6370997');
const ATS = proj4('+proj=lcc +lat_1=33 +lat_2=45 +lat_0=39 +lon_0=-96 +x_0=0 +y_0=0 +R=6370997');
const ETS2_OFFSET = [16660, 4150];
const ETS2_FACTOR = [-0.000171570875, 0.0001729241463];
const ATS_FACTOR = [-0.00017706234, 0.000176689948];

function toGeo(game, x, y) {
  if (game === 'ats') {
    return ATS.inverse([x * ATS_FACTOR[1] * DEG_LEN, y * ATS_FACTOR[0] * DEG_LEN]);
  }
  let px = x - ETS2_OFFSET[0];
  let py = y - ETS2_OFFSET[1];
  // UK/Ireland use a 0.75 map scale; Iceland is farther north-west but is
  // stored at normal scale, so do not apply the UK correction below -70000.
  if (x < -31100 && y < -5500 && y > -70000) {
    px = (px - 31100 / 2) * 0.75;
    py = (py - 5500 / 2) * 0.75;
  }
  return ETS2.inverse([px * ETS2_FACTOR[1] * DEG_LEN, py * ETS2_FACTOR[0] * DEG_LEN]);
}

function toGame(game, lon, lat) {
  if (game === 'ats') {
    const projected = ATS.forward([lon, lat]);
    return [projected[0] / (ATS_FACTOR[1] * DEG_LEN), projected[1] / (ATS_FACTOR[0] * DEG_LEN)];
  }
  const projected = ETS2.forward([lon, lat]);
  let x = projected[0] / (ETS2_FACTOR[1] * DEG_LEN);
  let y = projected[1] / (ETS2_FACTOR[0] * DEG_LEN);
  const uk = x + ETS2_OFFSET[0] < -31100 && y + ETS2_OFFSET[1] < -5500 && y + ETS2_OFFSET[1] > -70000;
  if (uk) {
    x = x / 0.75 - -31100 / 2;
    y = y / 0.75 - -5500 / 2;
  }
  return [x + ETS2_OFFSET[0], y + ETS2_OFFSET[1]];
}

const CUSTOM_TYPES = new Set(['fuel', 'toll', 'parking', 'service', 'other']);
const CUSTOM_LABELS = { fuel: '加油站', toll: '收费站', parking: '停车区', service: '维修站', other: '自定义点位' };

function customFile(game) {
  return join(USER_DIR, `${game}-custom-pois.json`);
}

function boundariesFile(game) {
  return join(USER_DIR, `${game}-city-boundaries.geojson`);
}

function bundledBoundariesFile(game) {
  return join(ASSETS_DIR, `city-boundaries${game === 'ats' ? '_ats' : ''}.json`);
}

function readBoundaryCollection(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return raw && raw.type === 'FeatureCollection' && Array.isArray(raw.features)
      ? raw
      : { type: 'FeatureCollection', features: [] };
  } catch {
    return { type: 'FeatureCollection', features: [] };
  }
}

function readUserBoundaries(game) {
  return readBoundaryCollection(boundariesFile(game));
}

function boundaryKey(feature) {
  const props = feature?.properties || {};
  return String(props.cityToken || props.cityName || '').trim().toLowerCase();
}

function readBoundaries(game) {
  const merged = new Map();
  for (const feature of readBoundaryCollection(bundledBoundariesFile(game)).features) {
    const key = boundaryKey(feature);
    if (!key) continue;
    merged.set(key, {
      ...feature,
      properties: { ...(feature.properties || {}), game, source: 'bundled' },
    });
  }
  for (const feature of readUserBoundaries(game).features) {
    const key = boundaryKey(feature);
    if (!key) continue;
    merged.set(key, {
      ...feature,
      properties: { ...(feature.properties || {}), game, source: 'manual' },
    });
  }
  return { type: 'FeatureCollection', features: [...merged.values()] };
}

function writeBoundaries(game, collection) {
  mkdirSync(USER_DIR, { recursive: true });
  const target = boundariesFile(game);
  const temp = `${target}.tmp`;
  writeFileSync(temp, JSON.stringify(collection, null, 2));
  renameSync(temp, target);
}

function readCustom(game) {
  try {
    const raw = JSON.parse(readFileSync(customFile(game), 'utf8'));
    return Array.isArray(raw.points) ? raw.points : [];
  } catch {
    return [];
  }
}

function writeCustom(game, points) {
  mkdirSync(USER_DIR, { recursive: true });
  const target = customFile(game);
  const temp = `${target}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, game, points }, null, 2));
  renameSync(temp, target);
}

function customGeoJson(game) {
  const points = readCustom(game);
  return {
    type: 'FeatureCollection',
    features: points.map((point) => {
      const [lng, lat] = toGeo(game, Number(point.x), Number(point.z));
      return {
        type: 'Feature',
        id: point.id,
        geometry: { type: 'Point', coordinates: [lng, lat] },
        properties: {
          id: point.id,
          type: point.type,
          name: point.name,
          custom: true,
        },
      };
    }),
  };
}

function haversine(a, b) {
  const R = 6371008.8;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

class MinHeap {
  constructor() { this.a = []; }
  push(id, f) { const a = this.a; a.push([f, id]); let i = a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() { const a = this.a; if (!a.length) return null; const top = a[0]; const last = a.pop(); if (a.length) { a[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } } return top; }
  get size() { return this.a.length; }
}

class GameGraph {
  constructor(game) {
    const dir = join(ROOT, game);
    const graphBuf = readFileSync(join(dir, 'roadnetwork', 'graph.bin'));
    const geometryBuf = readFileSync(join(dir, 'roadnetwork', 'geometry.bin'));
    const graph = new Float32Array(graphBuf.buffer, graphBuf.byteOffset, graphBuf.byteLength / 4);
    const geometry = new Float32Array(geometryBuf.buffer, geometryBuf.byteOffset, geometryBuf.byteLength / 4);
    this.geometry = geometry;
    this.game = game;
    this.adj = new Map();
    this.coords = new Map();
    this.areas = [];
    try {
      const cities = JSON.parse(readFileSync(join(dir, 'map-data', 'cities.json'), 'utf8'));
      for (const city of cities) {
        for (const area of city.areas ?? []) {
          if (![area.x, area.y, area.width, area.height].every(Number.isFinite)) continue;
          this.areas.push({
            minX: area.x - area.width / 2,
            maxX: area.x + area.width / 2,
            minY: area.y - area.height / 2,
            maxY: area.y + area.height / 2,
          });
        }
      }
    } catch {
      // Without city areas, use the rural scale for display distance.
    }
    let edges = 0;
    for (let i = 0; i + 11 < graph.length; i += 12) {
      const u = Math.round(graph[i]);
      const v = Math.round(graph[i + 1]);
      const w = graph[i + 2];
      const startIndex = Math.round(graph[i + 8]);
      const pointCount = Math.round(graph[i + 9]);
      if (!Number.isFinite(u) || !Number.isFinite(v) || pointCount < 1) continue;
      if (!this.adj.has(u)) this.adj.set(u, []);
      this.adj.get(u).push({
        to: v,
        w: Number.isFinite(w) && w > 0 ? w : 1,
        startIndex,
        pointCount,
        maneuverType: graph[i + 10] || 0,
        exitNumber: graph[i + 11] || 0,
      });
      const a = [geometry[startIndex], geometry[startIndex + 1]];
      const last = startIndex + (pointCount - 1) * 2;
      const b = [geometry[last], geometry[last + 1]];
      if (!this.coords.has(u) && Number.isFinite(a[0]) && Number.isFinite(a[1])) this.coords.set(u, a);
      if (!this.coords.has(v) && Number.isFinite(b[0]) && Number.isFinite(b[1])) this.coords.set(v, b);
      edges++;
    }
    this.edges = edges;
    this.nodeList = [...this.coords.entries()];
  }

  nearest(point, count = 1) {
    const best = [];
    for (const [id, coord] of this.nodeList) {
      const d = haversine(point, coord);
      if (best.length < count || d < best[best.length - 1][0]) {
        best.push([d, id]);
        best.sort((a, b) => a[0] - b[0]);
        if (best.length > count) best.pop();
      }
    }
    return best;
  }

  route(start, dest) {
    const startCandidates = this.nearest(start, 3);
    const destCandidates = this.nearest(dest, 3);
    if (!startCandidates.length || !destCandidates.length) return null;
    const targets = new Set(destCandidates.map((x) => x[1]));
    const targetCoord = this.coords.get(destCandidates[0][1]);
    const open = new MinHeap();
    const g = new Map();
    const prev = new Map();
    const prevEdge = new Map();
    const visited = new Set();
    for (const [, id] of startCandidates) { g.set(id, 0); open.push(id, haversine(this.coords.get(id), targetCoord)); }
    let end = null;
    let iter = 0;
    while (open.size && iter++ < 3_000_000) {
      const top = open.pop();
      if (!top) break;
      const [, u] = top;
      if (visited.has(u)) continue;
      visited.add(u);
      if (targets.has(u)) { end = u; break; }
      const gu = g.get(u) ?? Infinity;
      for (const e of this.adj.get(u) ?? []) {
        const ng = gu + e.w;
        if (ng >= (g.get(e.to) ?? Infinity)) continue;
        const c = this.coords.get(e.to);
        if (!c) continue;
        g.set(e.to, ng);
        prev.set(e.to, u);
        prevEdge.set(e.to, e);
        open.push(e.to, ng + haversine(c, targetCoord));
      }
    }
    if (end == null) return null;
    const nodes = [];
    for (let at = end; at != null; at = prev.get(at)) { nodes.push(at); if (nodes.length > 1_000_000) break; }
    nodes.reverse();
    const path = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const id = nodes[i];
      const next = nodes[i + 1];
      const edge = next == null ? null : (prevEdge.get(next) ?? this.adj.get(id)?.find((e) => e.to === next));
      if (edge && edge.startIndex >= 0 && edge.pointCount > 0) {
        for (let p = 0; p < edge.pointCount; p += 1) {
          const idx = edge.startIndex + p * 2;
          path.push([this.geometry[idx], this.geometry[idx + 1]]);
        }
      } else {
        const coord = this.coords.get(id);
        if (coord) path.push(coord);
      }
    }
    if (!path.length) {
      for (const id of nodes) {
        const coord = this.coords.get(id);
        if (coord) path.push(coord);
      }
    }
    const displayCumulative = [0];
    for (let i = 1; i < path.length; i += 1) {
      const a = toGame(this.game, path[i - 1][0], path[i - 1][1]);
      const b = toGame(this.game, path[i][0], path[i][1]);
      const raw = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const mx = (a[0] + b[0]) / 2;
      const mz = (a[1] + b[1]) / 2;
      const urban = this.areas.some((area) =>
        mx >= area.minX && mx <= area.maxX && mz >= area.minY && mz <= area.maxY,
      );
      const uk = this.game === 'ets2' && mx < -31100 && mz < -5500 && mz > -70000;
      const scale = urban ? 3 : uk ? 15 : 19;
      displayCumulative.push(displayCumulative[i - 1] + raw * scale);
    }
    const graphDistance = g.get(end) ?? 0;
    const displayDistance = displayCumulative[displayCumulative.length - 1] ?? 0;
    return {
      distance: graphDistance,
      displayDistance,
      nodeCount: nodes.length,
      path,
    };
  }
}

const graphs = new Map();
function graphFor(game) {
  const key = String(game).toLowerCase();
  if (!['ets2', 'ats'].includes(key)) throw new Error('game must be ets2 or ats');
  if (!graphs.has(key)) {
    const started = Date.now();
    const g = new GameGraph(key);
    console.log(`[graph] ${key}: ${g.adj.size} nodes / ${g.edges} edges in ${Date.now() - started}ms`);
    graphs.set(key, g);
  }
  return graphs.get(key);
}

let latestJobRoute = null;
let latestTelemetry = null;
const radarCache = new Map();
const facilityCache = new Map();

const server = createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'GET' && (new URL(req.url, 'http://127.0.0.1').pathname === '/' || new URL(req.url, 'http://127.0.0.1').pathname === '/index.html')) {
      const page = readFileSync(join(import.meta.dirname, 'public', 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(page);
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      const remote = req.socket.remoteAddress || '';
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
        return send(403, { ok: false, error: 'loopback only' });
      }
      send(200, { ok: true });
      server.closeAllConnections?.();
      server.close(() => setTimeout(() => process.exit(0), 50));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/game-coords')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      const lng = Number(url.searchParams.get('lng'));
      const lat = Number(url.searchParams.get('lat'));
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
        return send(400, { ok: false, error: 'lng/lat required' });
      }
      const point = toGame(game, lng, lat);
      return send(200, { x: point[0], z: point[1], lng, lat });
    }
    if (req.method === 'GET' && req.url.startsWith('/map-overlays')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      const suffix = game === 'ats' ? '_ats' : '';
      const assets = join(import.meta.dirname, '..', '..', 'assets');
      const read = (name, fallback) => {
        try { return JSON.parse(readFileSync(join(assets, name), 'utf8')); } catch { return fallback; }
      };
      const cityRaw = read(`cities${suffix}.json`, { cities: [] });
      const cityFeatures = (cityRaw.cities ?? []).map((city) => {
        const halfW = Math.max(100, Number(city.width_m) || Number(city.radius_m) * 2) / 2;
        const halfH = Math.max(100, Number(city.height_m) || Number(city.radius_m) * 2) / 2;
        const corners = [
          toGeo(game, city.x - halfW, city.z - halfH),
          toGeo(game, city.x + halfW, city.z - halfH),
          toGeo(game, city.x + halfW, city.z + halfH),
          toGeo(game, city.x - halfW, city.z + halfH),
          toGeo(game, city.x - halfW, city.z - halfH),
        ];
        return {
          type: 'Feature',
          properties: { name: city.name, token: city.token },
          geometry: { type: 'Polygon', coordinates: [corners] },
        };
      });
      const companyRaw = read(`company_sites${suffix}.json`, { sites: [] });
      const companyFeatures = (companyRaw.sites ?? []).map((site) => ({
        type: 'Feature',
        properties: { name: site.companyName || site.cityName, city: site.cityName },
        geometry: { type: 'Point', coordinates: toGeo(game, site.x, site.z) },
      }));
      return send(200, {
        cities: { type: 'FeatureCollection', features: cityFeatures },
        companies: { type: 'FeatureCollection', features: companyFeatures },
        countries: (() => {
          const real = read('countries_real.geojson', null);
          if (real?.features) {
            return {
              type: 'FeatureCollection',
              features: real.features.map((feature) => {
                const props = feature.properties || {};
                const isTaiwan = props.ISO_A3 === 'TWN' || props.NAME === 'Taiwan';
                return {
                  type: 'Feature',
                  properties: {
                    name: isTaiwan ? 'Taiwan, China' : (props.NAME || props.ADMIN || ''),
                    nameZh: isTaiwan ? '中国台湾' : (props.NAME_ZH || ''),
                  },
                  geometry: feature.geometry,
                };
              }),
            };
          }
          return read(`countries${suffix}.json`, { type: 'FeatureCollection', features: [] });
        })(),
        villages: (() => {
          if (game !== 'ets2') return { type: 'FeatureCollection', features: [] };
          const raw = read('villages.json', { points: [] });
          return {
            type: 'FeatureCollection',
            features: (raw.points ?? []).map((point) => ({
              type: 'Feature',
              properties: { name: point.name || '' },
              geometry: { type: 'Point', coordinates: [point.lng, point.lat] },
            })),
          };
        })(),
      });
    }
    if (req.method === 'GET' && req.url.startsWith('/cities')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      const suffix = game === 'ats' ? '_ats' : '';
      try {
        const raw = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'assets', `cities${suffix}.json`), 'utf8'));
        return send(200, (raw.cities ?? []).map((city) => ({
          token: city.token,
          name: city.name,
          x: city.x,
          z: city.z,
          radiusM: city.radius_m,
          widthM: city.width_m,
          heightM: city.height_m,
        })));
      } catch {
        return send(200, []);
      }
    }
    if (req.method === 'GET' && req.url.startsWith('/city-boundaries')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      return send(200, readBoundaries(game));
    }
    if (req.method === 'POST' && req.url === '/city-boundaries') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const game = body.game === 'ats' ? 'ats' : 'ets2';
      const token = String(body.cityToken || '').trim();
      const name = String(body.cityName || token).trim();
      const coordinates = Array.isArray(body.coordinates) ? body.coordinates : [];
      const ring = coordinates
        .filter((point) => Array.isArray(point) && point.length >= 2)
        .map((point) => [Number(point[0]), Number(point[1])])
        .filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]));
      if (!token && !name) return send(400, { ok: false, error: 'city token/name required' });
      if (ring.length < 3) return send(400, { ok: false, error: 'polygon needs at least 3 points' });
      ring.push([...ring[0]]);
      const collection = readUserBoundaries(game);
      const key = (token || name).toLowerCase();
      collection.features = collection.features.filter((feature) => {
        const props = feature.properties || {};
        return String(props.cityToken || props.cityName || '').toLowerCase() !== key;
      });
      collection.features.push({
        type: 'Feature',
        properties: { cityToken: token, cityName: name, source: 'manual' },
        geometry: { type: 'Polygon', coordinates: [ring] },
      });
      writeBoundaries(game, collection);
      return send(200, { ok: true, boundaries: readBoundaries(game) });
    }
    if (req.method === 'POST' && req.url === '/city-boundaries/import') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const game = body.game === 'ats' ? 'ats' : 'ets2';
      const data = body.data;
      if (!data || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
        return send(400, { ok: false, error: 'GeoJSON FeatureCollection required' });
      }
      writeBoundaries(game, data);
      return send(200, { ok: true, boundaries: readBoundaries(game) });
    }
    if (req.method === 'DELETE' && req.url.startsWith('/city-boundaries')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      const token = (url.searchParams.get('cityToken') || '').toLowerCase();
      const collection = readUserBoundaries(game);
      collection.features = collection.features.filter((feature) => {
        const props = feature.properties || {};
        return String(props.cityToken || props.cityName || '').toLowerCase() !== token;
      });
      writeBoundaries(game, collection);
      return send(200, { ok: true, boundaries: readBoundaries(game) });
    }
    if (req.method === 'GET' && req.url.startsWith('/landmarks-zh')) {
      try {
        const file = join(import.meta.dirname, '..', '..', 'assets', 'landmarks_zh.json');
        return send(200, JSON.parse(readFileSync(file, 'utf8')));
      } catch {
        return send(200, {});
      }
    }
    if (req.method === 'GET' && req.url.startsWith('/custom-pois')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      return send(200, customGeoJson(game));
    }
    if (req.method === 'POST' && req.url === '/custom-pois') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const game = body.game === 'ats' ? 'ats' : 'ets2';
      const type = CUSTOM_TYPES.has(body.type) ? body.type : 'other';
      const name = String(body.name || CUSTOM_LABELS[type]).trim().slice(0, 80) || CUSTOM_LABELS[type];
      let x = Number(body.x);
      let z = Number(body.z);
      if (!Number.isFinite(x) || !Number.isFinite(z)) {
        const lng = Number(body.lng);
        const lat = Number(body.lat);
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) return send(400, { ok: false, error: 'lng/lat or x/z required' });
        [x, z] = toGame(game, lng, lat);
      }
      const points = readCustom(game);
      if (points.length >= 500) return send(400, { ok: false, error: 'custom point limit reached' });
      const point = {
        id: `custom_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        type,
        name,
        x,
        z,
        createdAt: new Date().toISOString(),
      };
      points.push(point);
      writeCustom(game, points);
      return send(200, { ok: true, point });
    }
    if (req.method === 'DELETE' && req.url.startsWith('/custom-pois')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      const id = url.searchParams.get('id') || '';
      const points = readCustom(game);
      const next = points.filter((point) => point.id !== id);
      if (next.length === points.length) return send(404, { ok: false, error: 'custom point not found' });
      writeCustom(game, next);
      return send(200, { ok: true });
    }
    if (req.method === 'GET' && req.url.startsWith('/pois/facilities')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      if (!facilityCache.has(game)) {
        const suffix = game === 'ats' ? '_ats' : '';
        const file = join(import.meta.dirname, '..', '..', 'assets', `facilities${suffix}.json`);
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const features = (raw.points ?? []).map((point, index) => {
          const [lng, lat] = toGeo(game, Number(point.x), Number(point.z));
          return {
            type: 'Feature',
            id: `${point.type}-${index}`,
            geometry: { type: 'Point', coordinates: [lng, lat] },
            properties: { type: point.type ?? 'facility' },
          };
        });
        facilityCache.set(game, { type: 'FeatureCollection', features });
      }
      return send(200, facilityCache.get(game));
    }
    if (req.method === 'GET' && req.url.startsWith('/pois/radar')) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const game = url.searchParams.get('game') === 'ats' ? 'ats' : 'ets2';
      if (!radarCache.has(game)) {
        const suffix = game === 'ats' ? '_ats' : '';
        const file = join(import.meta.dirname, '..', '..', 'assets', `radar_points${suffix}.json`);
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const features = (raw.points ?? []).map((point, index) => {
          const [lng, lat] = toGeo(game, Number(point.x), Number(point.z));
          return {
            type: 'Feature',
            id: point.id ?? index,
            geometry: { type: 'Point', coordinates: [lng, lat] },
            properties: {
              id: point.id ?? '',
              type: point.type ?? 'radar',
              name: point.name ?? '',
              speedLimit: Number(point.speed_limit_kmh) || 0,
            },
          };
        });
        radarCache.set(game, { type: 'FeatureCollection', features });
      }
      return send(200, radarCache.get(game));
    }
    if (req.method === 'GET' && req.url === '/telemetry') {
      if (!latestTelemetry) return send(204, null);
      return send(200, { ok: true, ...latestTelemetry });
    }
    if (req.method === 'POST' && req.url === '/telemetry') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const game = body.game === 'ats' ? 'ats' : 'ets2';
      const x = Number(body.x);
      const y = Number(body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return send(400, { ok: false, error: 'x/y must be finite' });
      const [lng, lat] = toGeo(game, x, y);
      latestTelemetry = {
        game,
        x,
        y,
        lng,
        lat,
        heading: Number(body.heading) || 0,
        speedKmh: Number(body.speedKmh) || 0,
        navDistanceM: Number(body.navDistanceM) || 0,
        navTimeS: Number(body.navTimeS) || 0,
        nextRestStopMin: Number(body.nextRestStopMin) || 0,
        connected: body.connected !== false,
        paused: Boolean(body.paused),
        job: body.job && typeof body.job === 'object' ? body.job : null,
        coach: body.coach && typeof body.coach === 'object' ? body.coach : null,
        truck: body.truck && typeof body.truck === 'object' ? body.truck : null,
        updated: Date.now(),
      };
      return send(200, { ok: true, updated: latestTelemetry.updated });
    }
    if (req.method === 'GET' && req.url === '/job-route') {
      if (!latestJobRoute) return send(204, null);
      return send(200, { ok: true, ...latestJobRoute });
    }
    if (req.method === 'DELETE' && req.url === '/job-route') {
      latestJobRoute = null;
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && req.url === '/job-route') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const game = body.game === 'ats' ? 'ats' : 'ets2';
      const path = Array.isArray(body.path)
        ? body.path
            .filter((p) => Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
            .map((p) => toGeo(game, Number(p.x), Number(p.y)))
        : [];
      if (path.length < 2) return send(400, { ok: false, error: 'job-route path too short' });
      latestJobRoute = {
        game,
        label: String(body.label ?? ''),
        start: body.start,
        dest: body.dest,
        distanceKm: Number(body.distanceKm) || 0,
        path,
        updated: Date.now(),
      };
      return send(200, { ok: true, updated: latestJobRoute.updated });
    }
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      req.url.startsWith('/tiles/')
    ) {
      const match = req.url.match(/^\/tiles\/(ets2|ats)\/(roads|map-data)\.pmtiles$/);
      if (!match) return send(404, { ok: false, error: 'unknown tile set' });
      const [, game, kind] = match;
      const file = kind === 'roads' ? 'roads.mp3' : 'map-data-combined.mp3';
      const path = join(ROOT, game, 'map-data', 'tiles', file);
      if (!existsSync(path)) return send(404, { ok: false, error: 'tile file missing' });
      const size = statSync(path).size;
      const range = req.headers.range;
      const headers = {
        'content-type': 'application/vnd.pmtiles',
        'accept-ranges': 'bytes',
        'access-control-allow-origin': '*',
        'cache-control': 'public, max-age=3600',
      };
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m) return send(416, { ok: false, error: 'invalid range' });
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (start > end || start >= size) return send(416, { ok: false, error: 'range out of bounds' });
        res.writeHead(206, {
          ...headers,
          'content-range': `bytes ${start}-${end}/${size}`,
          'content-length': end - start + 1,
        });
        if (req.method === 'HEAD') return res.end();
        return createReadStream(path, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...headers, 'content-length': size });
      if (req.method === 'HEAD') return res.end();
      return createReadStream(path).pipe(res);
    }
    if (req.method === 'GET' && req.url === '/health') {
      return send(200, { ok: true, graphs: [...graphs.keys()], root: ROOT });
    }
    if (req.method === 'POST' && req.url === '/route') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body.start || !body.dest || !Number.isFinite(body.start.x) || !Number.isFinite(body.start.y) || !Number.isFinite(body.dest.x) || !Number.isFinite(body.dest.y)) return send(400, { ok: false, error: 'start/dest need finite x,y game coordinates' });
      const game = body.game ?? 'ets2';
      const g = graphFor(game);
      const start = toGeo(game, body.start.x, body.start.y);
      const dest = toGeo(game, body.dest.x, body.dest.y);
      const route = g.route(start, dest);
      if (!route) return send(404, { ok: false, error: 'no route' });
      return send(200, {
        ok: true,
        game,
        startGeo: start,
        destGeo: dest,
        distanceKm: route.displayDistance / 1000,
        graphDistanceKm: route.distance / 1000,
        nodeCount: route.nodeCount,
        pathPoints: route.path.length,
        path: route.path,
      });
    }
    return send(404, { ok: false, error: 'not found' });
  } catch (error) {
    return send(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`TruckNav local service listening on http://0.0.0.0:${PORT} (LAN accessible)`));
