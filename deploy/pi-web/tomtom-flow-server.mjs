/**
 * Pi (and browser-dev) side of TomTom flow.
 * The key is CC_TOMTOM_KEY. A key on the query string is ignored.
 * The ledger is the rolling 24-hour count plus the flow responses kept for each place.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import {
  FLOW_KEY_REFUSED,
  FLOW_LIMIT_REACHED,
  FLOW_NEEDS_KEY,
  FLOW_NOT_ON_BOARD,
  FLOW_REUSE_MS,
  FLOW_UNAVAILABLE,
  clampRadius,
  flowBudget,
  flowPlaceKey,
  flowRequestUrl,
  flowTileId,
  flowTilesFor,
} from "./tomtom-flow.mjs";

const LEDGER = "tomtom-flow.json";
const MAX_BYTES = 8_000_000;
const USER_AGENT = "CommandCenter/0.1 (personal traffic flow; +https://github.com/nlaero/CommandCenter)";

let tail = Promise.resolve();

function emptyLedger() {
  return { requests: [], places: {} };
}

function publicBody(body, key) {
  if (key && JSON.stringify(body).includes(key)) {
    return { status: "error", detail: FLOW_UNAVAILABLE };
  }
  return body;
}

async function readLedger(file) {
  try {
    const raw = await fsp.readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.requests) || typeof parsed.places !== "object") {
      return { ok: false };
    }
    return { ok: true, ledger: { requests: parsed.requests.filter((n) => Number.isFinite(n)), places: parsed.places } };
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, ledger: emptyLedger() };
    return { ok: false };
  }
}

async function writeLedger(file, ledger) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(ledger));
  await fsp.rename(tmp, file);
}

function placeRecord(ledger, placeKey) {
  const found = ledger.places?.[placeKey];
  if (!found || typeof found !== "object") return { tiles: {}, lastCallAt: 0 };
  const tiles = found.tiles && typeof found.tiles === "object" ? found.tiles : {};
  return { tiles, lastCallAt: Number(found.lastCallAt) || 0 };
}

function responseTiles(wanted, stored) {
  const tiles = [];
  for (const tile of wanted) {
    const cached = stored[flowTileId(tile)];
    if (!cached || typeof cached.tile !== "string" || !cached.tile) continue;
    tiles.push({ z: tile.z, x: tile.x, y: tile.y, pbf: cached.tile, fetchedAt: cached.fetchedAt });
  }
  return tiles;
}

function tileBody(status, detail, tiles) {
  const body = { status, tiles };
  if (detail) body.detail = detail;
  const newest = tiles.map((tile) => tile.fetchedAt).filter(Boolean).sort().at(-1);
  if (newest) body.fetchedAt = newest;
  return body;
}

function prunePlaces(ledger, allowed) {
  let changed = false;
  for (const key of Object.keys(ledger.places ?? {})) {
    if (allowed.has(key)) continue;
    delete ledger.places[key];
    changed = true;
  }
  return changed;
}

function chooseTile(wanted, stored) {
  const missing = wanted.find((tile) => !stored[flowTileId(tile)]?.tile);
  if (missing) return missing;
  return [...wanted].sort(
    (a, b) => (Number(stored[flowTileId(a)]?.at) || 0) - (Number(stored[flowTileId(b)]?.at) || 0),
  )[0];
}

async function loadTrafficFlowExclusive(input) {
  const env = input.env ?? process.env;
  const key = String(env.CC_TOMTOM_KEY ?? "").trim();
  const lat = Number(input.lat);
  const lon = Number(input.lon);
  const radiusMi = clampRadius(input.radiusMi);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return { statusCode: 400, body: { status: "error", detail: "Confirm a location before traffic flow can load." } };
  }
  const allowed = Array.isArray(input.allowedPlaces) ? new Set(input.allowedPlaces.map((item) => String(item))) : null;
  const placeKey = flowPlaceKey(lat, lon, radiusMi);
  const file = path.join(input.dataDir, LEDGER);
  if (allowed && !allowed.has(placeKey)) {
    const loaded = await readLedger(file);
    if (loaded.ok && prunePlaces(loaded.ledger, allowed)) {
      try {
        await writeLedger(file, loaded.ledger);
      } catch {
        /* A failed prune must not turn into a TomTom call. */
      }
    }
    return { statusCode: 200, body: { status: "error", detail: FLOW_NOT_ON_BOARD } };
  }
  if (!key) {
    return { statusCode: 200, body: publicBody({ status: "needs-key", detail: FLOW_NEEDS_KEY }, "") };
  }

  const loaded = await readLedger(file);
  if (!loaded.ok) {
    return { statusCode: 200, body: { status: "error", detail: FLOW_UNAVAILABLE } };
  }
  const ledger = loaded.ledger;
  const pruned = allowed ? prunePlaces(ledger, allowed) : false;
  const now = typeof input.now === "function" ? input.now() : Date.now();
  const budget = flowBudget(ledger.requests, now);
  ledger.requests = budget.kept;
  const wanted = flowTilesFor(lat, lon, radiusMi);
  const place = placeRecord(ledger, placeKey);
  const held = responseTiles(wanted, place.tiles);

  if (!budget.allowed || (held.length > 0 && place.lastCallAt && now - place.lastCallAt < FLOW_REUSE_MS)) {
    if (pruned) {
      try {
        await writeLedger(file, ledger);
      } catch {
        /* The cap and the cache still hold. The next refresh retries the prune. */
      }
    }
    if (!budget.allowed) {
      return { statusCode: 200, body: publicBody(tileBody("limit", FLOW_LIMIT_REACHED, held), key) };
    }
    return { statusCode: 200, body: publicBody(tileBody("live", undefined, held), key) };
  }

  const tile = chooseTile(wanted, place.tiles);
  const url = flowRequestUrl(tile, key);
  const fetchImpl = input.fetchImpl ?? fetch;
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
      headers: {
        accept: "application/vnd.mapbox-vector-tile, application/x-protobuf, */*",
        "user-agent": USER_AGENT,
      },
    });
  } catch {
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_UNAVAILABLE, held), key) };
  }

  ledger.requests.push(now);
  place.lastCallAt = now;
  ledger.places[placeKey] = place;
  try {
    await writeLedger(file, ledger);
  } catch {
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_UNAVAILABLE, held), key) };
  }

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel?.();
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_KEY_REFUSED, held), key) };
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel?.();
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_UNAVAILABLE, held), key) };
  }

  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_UNAVAILABLE, held), key) };
  }
  if (bytes.length === 0 || bytes.length > MAX_BYTES || bytes[0] === 0x7b) {
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_UNAVAILABLE, held), key) };
  }

  place.tiles[flowTileId(tile)] = {
    tile: bytes.toString("base64"),
    fetchedAt: new Date(now).toISOString(),
    at: now,
  };
  ledger.places[placeKey] = place;
  const shown = responseTiles(wanted, place.tiles);
  try {
    await writeLedger(file, ledger);
  } catch {
    return { statusCode: 200, body: publicBody(tileBody("error", FLOW_UNAVAILABLE, held), key) };
  }
  return { statusCode: 200, body: publicBody(tileBody("live", undefined, shown), key) };
}

export function loadTrafficFlow(input) {
  const run = tail.then(() => loadTrafficFlowExclusive(input));
  tail = run.then(
    () => {},
    () => {},
  );
  return run;
}

export function ledgerPath(dataDir) {
  return path.join(dataDir, LEDGER);
}

export function resetFlowQueueForTests() {
  tail = Promise.resolve();
}
