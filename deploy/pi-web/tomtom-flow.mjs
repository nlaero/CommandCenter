/**
 * TomTom road speed for the traffic map.
 *
 * Each refresh makes one relative-flow request. The saved distance is covered
 * by at most four of those responses, plus at most four closer tiles so local
 * roads are in the picture. Those are fetched one per minute, not by a map
 * tile grid. Pan and zoom redraw the roads already in hand. The only stop is
 * 2400 calls in a rolling 24 hours. There is no overnight pause.
 *
 * This file has no Node builtins so the desktop UI can bundle it.
 */

export const FLOW_LIMIT = 2400;
export const FLOW_WINDOW_MS = 24 * 60 * 60 * 1000;
export const FLOW_REFRESH_MS = 60 * 1000;
/** Same place inside this window reuses the last tile and does not count a call. */
export const FLOW_REUSE_MS = 55 * 1000;
export const FLOW_MIN_ZOOM = 5;
export const FLOW_MAX_ZOOM = 12;
/**
 * Zoom where the flow tile includes major-local and local roads.
 * The wide tiles stay at whatever zoom covers the saved distance.
 */
export const FLOW_LOCAL_ZOOM = 12;
/** One call per minute, so four covering responses stay under the daily cap. */
export const FLOW_TILE_CAP = 4;
/**
 * Motorway through minor local road. The request asks for these classes
 * instead of only the major roads a low zoom would otherwise draw.
 * Parking and non-public roads stay out.
 */
export const FLOW_ROAD_TYPES = "[0,1,2,3,4,5,6,7]";

export const FLOW_NEEDS_KEY = "TomTom traffic flow needs an API key.";
export const FLOW_LIMIT_REACHED = "The daily free limit was reached.";
export const FLOW_UNAVAILABLE = "Traffic flow did not respond.";
export const FLOW_KEY_REFUSED = "TomTom refused the traffic flow key.";
export const FLOW_NOT_ON_BOARD = "Traffic flow is only available for a place saved on this board.";

const FLOW_SOURCE_TYPES = new Set(["traffic.roads", "traffic.penndot"]);

/** Relative speed, the way a traffic map colors a road against free-flow. */
export const FLOW_COLORS = {
  free: "#3dcc6a",
  slow: "#f0c419",
  heavy: "#f07a14",
  jammed: "#e23d2b",
  stopped: "#8e1b2c",
};

const TILE = 256;
const MAX_LAT = 85.05112878;
const MILES_PER_DEG_LAT = 69.172;
const EARTH_RADIUS_MI = 3958.7613;

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function clampRadius(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  const raw = Number.isFinite(n) ? n : 80;
  return Math.min(200, Math.max(5, Math.round(raw)));
}

export function regionBounds(lat, lon, miles) {
  const dLat = miles / MILES_PER_DEG_LAT;
  const cos = Math.cos((lat * Math.PI) / 180);
  const milesPerDegLon = Math.max(1, MILES_PER_DEG_LAT * Math.abs(cos));
  const dLon = miles / milesPerDegLon;
  return {
    south: clamp(lat - dLat, -90, 90),
    north: clamp(lat + dLat, -90, 90),
    west: Math.max(-180, lon - dLon),
    east: Math.min(180, lon + dLon),
  };
}

export function milesBetween(lat1, lon1, lat2, lon2) {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}

function project(lat, lon, zoom) {
  const clamped = clamp(lat, -MAX_LAT, MAX_LAT);
  const sin = Math.sin((clamped * Math.PI) / 180);
  const scale = TILE * 2 ** zoom;
  return {
    x: ((lon + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
}

function unproject(x, y, zoom) {
  const scale = TILE * 2 ** zoom;
  let lon = (x / scale) * 360 - 180;
  lon = ((lon + 180) % 360 + 360) % 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(Math.sinh(n));
  return { lat: clamp(lat, -MAX_LAT, MAX_LAT), lon };
}

export function tileBounds(z, x, y) {
  const nw = unproject(x * TILE, y * TILE, z);
  const se = unproject((x + 1) * TILE, (y + 1) * TILE, z);
  return { north: nw.lat, west: nw.lon, south: se.lat, east: se.lon };
}

function tileIndex(lat, lon, zoom) {
  const point = project(lat, lon, zoom);
  const n = 2 ** zoom;
  let x = Math.floor(point.x / TILE);
  let y = Math.floor(point.y / TILE);
  x = ((x % n) + n) % n;
  y = Math.min(n - 1, Math.max(0, y));
  return { x, y };
}

export function flowTileCovers(lat, lon, radiusMi, tile) {
  const bounds = regionBounds(lat, lon, clampRadius(radiusMi));
  if (bounds.west > bounds.east) return false;
  const box = tileBounds(tile.z, tile.x, tile.y);
  return box.south <= bounds.south && box.north >= bounds.north && box.west <= bounds.west && box.east >= bounds.east;
}

/** Tiles that together contain the distance box. Zoom 0–4 returns an empty flow tile. */
export function tilesCovering(lat, lon, radiusMi, zoom) {
  const bounds = regionBounds(lat, lon, clampRadius(radiusMi));
  if (bounds.west > bounds.east) {
    const center = tileIndex(lat, lon, zoom);
    return [{ z: zoom, x: center.x, y: center.y }];
  }
  const nw = project(bounds.north, bounds.west, zoom);
  const se = project(bounds.south, bounds.east, zoom);
  const x0 = Math.floor(nw.x / TILE);
  const x1 = Math.floor(Math.max(nw.x, se.x - 1e-9) / TILE);
  const y0 = Math.floor(nw.y / TILE);
  const y1 = Math.floor(Math.max(nw.y, se.y - 1e-9) / TILE);
  const n = 2 ** zoom;
  const tiles = [];
  for (let y = y0; y <= y1; y += 1) {
    if (y < 0 || y >= n) continue;
    for (let x = x0; x <= x1; x += 1) {
      tiles.push({ z: zoom, x: ((x % n) + n) % n, y });
    }
  }
  return tiles;
}

/**
 * Up to four tiles around the saved place at the local-road zoom.
 * The block expands toward the half of the center tile that holds the place.
 */
export function localFlowTiles(lat, lon, zoom = FLOW_LOCAL_ZOOM) {
  const center = tileIndex(lat, lon, zoom);
  const point = project(lat, lon, zoom);
  const fracX = point.x / TILE - center.x;
  const fracY = point.y / TILE - center.y;
  const dx = fracX >= 0.5 ? 1 : -1;
  const dy = fracY >= 0.5 ? 1 : -1;
  const n = 2 ** zoom;
  const tiles = [];
  const seen = new Set();
  for (const ox of [0, dx]) {
    for (const oy of [0, dy]) {
      let x = center.x + ox;
      const y = center.y + oy;
      if (y < 0 || y >= n) continue;
      x = ((x % n) + n) % n;
      const id = `${zoom}/${x}/${y}`;
      if (seen.has(id)) continue;
      seen.add(id);
      tiles.push({ z: zoom, x, y });
    }
  }
  return tiles;
}

/**
 * Most detailed zoom whose covering set is at most four tiles, then closer
 * tiles so smaller local roads are in the response. One of those tiles is
 * requested per refresh.
 */
export function flowTilesFor(lat, lon, radiusMi) {
  let wide = [];
  for (let z = FLOW_MAX_ZOOM; z >= FLOW_MIN_ZOOM; z -= 1) {
    const tiles = tilesCovering(lat, lon, radiusMi, z);
    if (tiles.length > 0 && tiles.length <= FLOW_TILE_CAP) {
      wide = tiles;
      break;
    }
  }
  if (wide.length === 0) wide = tilesCovering(lat, lon, radiusMi, FLOW_MIN_ZOOM).slice(0, FLOW_TILE_CAP);
  if (wide.some((tile) => tile.z >= FLOW_LOCAL_ZOOM)) return wide;
  const seen = new Set(wide.map(flowTileId));
  return [...wide, ...localFlowTiles(lat, lon).filter((tile) => !seen.has(flowTileId(tile)))];
}

export function flowTileId(tile) {
  return `${tile.z}/${tile.x}/${tile.y}`;
}

export function flowPlaceKey(lat, lon, radiusMi) {
  const radius = clampRadius(radiusMi);
  return `${Number(lat).toFixed(3)},${Number(lon).toFixed(3)},${radius}`;
}

function finiteCoord(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Same coordinate read as the traffic panel: saved lat/lon, then a confirmed place. */
function savedCoords(params) {
  if (!params || typeof params !== "object") return null;
  let lat = finiteCoord(params.lat);
  let lon = finiteCoord(params.lon);
  if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    const location = params.location;
    if (!location || typeof location !== "object" || location.confirmed !== true) return null;
    lat = finiteCoord(location.lat);
    lon = finiteCoord(location.lon);
  }
  if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/**
 * Place keys for traffic panels saved on the board. A source that is not on a
 * panel cannot spend the TomTom key.
 */
export function savedFlowPlaceKeys(state) {
  const sources = state?.sources && typeof state.sources === "object" ? state.sources : {};
  const boards = Array.isArray(state?.boards) ? state.boards : [];
  const used = new Set();
  for (const board of boards) {
    const panels = Array.isArray(board?.panels) ? board.panels : [];
    for (const panel of panels) {
      if (typeof panel?.source === "string") used.add(panel.source);
      const ids = panel?.rotation?.sourceIds;
      if (!Array.isArray(ids)) continue;
      for (const id of ids) {
        if (typeof id === "string") used.add(id);
      }
    }
  }
  const keys = [];
  for (const id of used) {
    const source = sources[id];
    if (!source || typeof source !== "object") continue;
    if (source.draft === true || source.enabled === false) continue;
    if (!FLOW_SOURCE_TYPES.has(source.type)) continue;
    const coords = savedCoords(source.params);
    if (!coords) continue;
    keys.push(flowPlaceKey(coords.lat, coords.lon, source.params?.radiusMi));
  }
  return keys;
}

/**
 * Rolling 24-hour budget. Hour of day is not an input: a call at night counts
 * the same as a call in the afternoon.
 */
export function flowBudget(timestamps, now) {
  const kept = timestamps
    .filter((stamp) => Number.isFinite(stamp) && stamp <= now && now - stamp < FLOW_WINDOW_MS)
    .sort((a, b) => a - b);
  return { allowed: kept.length < FLOW_LIMIT, kept };
}

export function flowRequestUrl(tile, key) {
  const url = new URL(
    `https://api.tomtom.com/traffic/map/4/tile/flow/relative/${tile.z}/${tile.x}/${tile.y}.pbf`,
  );
  url.searchParams.set("key", key);
  return `${url.toString()}&roadTypes=${FLOW_ROAD_TYPES}`;
}

export function flowSpeedColor(level, closed) {
  if (closed || !(level > 0.15)) return FLOW_COLORS.stopped;
  if (level < 0.35) return FLOW_COLORS.jammed;
  if (level < 0.55) return FLOW_COLORS.heavy;
  if (level < 0.8) return FLOW_COLORS.slow;
  return FLOW_COLORS.free;
}

export function flowStrokeWidth(roadType) {
  const name = String(roadType ?? "");
  if (/motorway|international/i.test(name)) return 3.6;
  if (/major/i.test(name)) return 3;
  return 2.2;
}

export function paintOrder(segments) {
  return [...segments].sort((a, b) => b.level - a.level);
}

export function segmentsInRadius(segments, lat, lon, radiusMi) {
  const miles = clampRadius(radiusMi);
  return segments.filter((segment) =>
    segment.points.some((point) => milesBetween(lat, lon, point.lat, point.lon) <= miles + 0.5),
  );
}

function zigzagDecode(n) {
  return (n >>> 1) ^ -(n & 1);
}

class Reader {
  constructor(buf, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  done() {
    return this.pos >= this.end;
  }

  varint() {
    let result = 0;
    let shift = 0;
    while (this.pos < this.end && shift <= 28) {
      const byte = this.buf[this.pos++];
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    while (this.pos < this.end && (this.buf[this.pos++] & 0x80) !== 0) {
      /* drop a too-wide varint */
    }
    return result;
  }

  readBytes() {
    const len = this.varint();
    const start = this.pos;
    const end = Math.min(this.end, start + len);
    this.pos = end;
    return this.buf.subarray(start, end);
  }

  readString() {
    return new TextDecoder().decode(this.readBytes());
  }

  readDouble() {
    if (this.pos + 8 > this.end) {
      this.pos = this.end;
      return 0;
    }
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 8);
    this.pos += 8;
    return view.getFloat64(0, true);
  }

  readFloat() {
    if (this.pos + 4 > this.end) {
      this.pos = this.end;
      return 0;
    }
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    this.pos += 4;
    return view.getFloat32(0, true);
  }

  skip(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos = Math.min(this.end, this.pos + 8);
    else if (wire === 2) this.readBytes();
    else if (wire === 5) this.pos = Math.min(this.end, this.pos + 4);
    else this.pos = this.end;
  }
}

function readPacked(bytes) {
  const reader = new Reader(bytes);
  const values = [];
  while (!reader.done()) values.push(reader.varint());
  return values;
}

function decodeLines(geom) {
  const lines = [];
  let line = [];
  let x = 0;
  let y = 0;
  let i = 0;
  const push = () => {
    if (line.length >= 2) lines.push(line);
    line = [];
  };
  while (i < geom.length) {
    const cmd = geom[i++];
    const id = cmd & 7;
    const count = cmd >>> 3;
    if (id === 1 || id === 2) {
      if (id === 1) push();
      for (let c = 0; c < count; c += 1) {
        if (i + 1 >= geom.length) return lines;
        x += zigzagDecode(geom[i++]);
        y += zigzagDecode(geom[i++]);
        line.push([x, y]);
      }
    } else if (id === 7) {
      push();
    } else {
      break;
    }
  }
  push();
  return lines;
}

function tilePixelToLatLon(z, x, y, px, py, extent) {
  const n = 2 ** z;
  const lon = ((x + px / extent) / n) * 360 - 180;
  const mercY = (y + py / extent) / n;
  const lat = (180 / Math.PI) * Math.atan(Math.sinh(Math.PI * (1 - 2 * mercY)));
  return { lat, lon };
}

function parseValue(bytes) {
  const reader = new Reader(bytes);
  let value = null;
  while (!reader.done()) {
    const key = reader.varint();
    const field = key >>> 3;
    const wire = key & 7;
    if (field === 1 && wire === 2) value = { kind: "string", value: reader.readString() };
    else if (field === 2 && wire === 5) value = { kind: "float", value: reader.readFloat() };
    else if (field === 3 && wire === 1) value = { kind: "double", value: reader.readDouble() };
    else if ((field === 4 || field === 5 || field === 6) && wire === 0) value = { kind: "int", value: reader.varint() };
    else if (field === 7 && wire === 0) value = { kind: "bool", value: reader.varint() !== 0 };
    else reader.skip(wire);
  }
  return value;
}

function parseFeature(bytes) {
  const reader = new Reader(bytes);
  let tags = [];
  let type = 0;
  let geometry = [];
  while (!reader.done()) {
    const key = reader.varint();
    const field = key >>> 3;
    const wire = key & 7;
    if (field === 2 && wire === 2) tags = readPacked(reader.readBytes());
    else if (field === 2 && wire === 0) tags.push(reader.varint());
    else if (field === 3 && wire === 0) type = reader.varint();
    else if (field === 4 && wire === 2) geometry = readPacked(reader.readBytes());
    else if (field === 4 && wire === 0) geometry.push(reader.varint());
    else reader.skip(wire);
  }
  return { tags, type, geometry };
}

function parseLayer(bytes) {
  const reader = new Reader(bytes);
  const keys = [];
  const values = [];
  const features = [];
  let extent = 4096;
  while (!reader.done()) {
    const key = reader.varint();
    const field = key >>> 3;
    const wire = key & 7;
    if (field === 2 && wire === 2) features.push(parseFeature(reader.readBytes()));
    else if (field === 3 && wire === 2) keys.push(reader.readString());
    else if (field === 4 && wire === 2) values.push(parseValue(reader.readBytes()));
    else if (field === 5 && wire === 0) extent = reader.varint() || 4096;
    else reader.skip(wire);
  }
  return { keys, values, features, extent };
}

function propertyValue(layer, tags, name) {
  const keyIndex = layer.keys.indexOf(name);
  if (keyIndex < 0) return undefined;
  for (let i = 0; i + 1 < tags.length; i += 2) {
    if (tags[i] === keyIndex) return layer.values[tags[i + 1]] ?? null;
  }
  return undefined;
}

function asNumber(value) {
  if (!value) return null;
  if (value.kind === "double" || value.kind === "float" || value.kind === "int") return value.value;
  return null;
}

/**
 * Decode one relative flow tile into road lines.
 * `traffic_level` is the fraction of free-flow speed (0 stopped, 1 free).
 */
export function decodeFlowTile(bytes, z, x, y) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const reader = new Reader(input);
  const segments = [];
  while (!reader.done()) {
    const key = reader.varint();
    const field = key >>> 3;
    const wire = key & 7;
    if (field !== 3 || wire !== 2) {
      reader.skip(wire);
      continue;
    }
    const layer = parseLayer(reader.readBytes());
    const extent = layer.extent > 0 ? layer.extent : 4096;
    for (const feature of layer.features) {
      if (feature.type !== 2) continue;
      const levelValue = asNumber(propertyValue(layer, feature.tags, "traffic_level"));
      const closedValue = propertyValue(layer, feature.tags, "road_closure");
      const roadValue = propertyValue(layer, feature.tags, "road_type");
      const closed = Boolean(closedValue && closedValue.kind === "bool" && closedValue.value);
      if (levelValue == null || !Number.isFinite(levelValue)) continue;
      if (levelValue > 1.05 && !closed) continue;
      const level = clamp(levelValue, 0, 1);
      const roadType = roadValue && roadValue.kind === "string" ? roadValue.value : undefined;
      for (const line of decodeLines(feature.geometry)) {
        const points = line.map(([px, py]) => tilePixelToLatLon(z, x, y, px, py, extent));
        if (points.length >= 2) segments.push({ level, closed, roadType, points });
      }
    }
  }
  return segments;
}
