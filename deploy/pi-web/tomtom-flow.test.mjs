import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FLOW_COLORS,
  FLOW_LIMIT,
  FLOW_LIMIT_REACHED,
  FLOW_NEEDS_KEY,
  FLOW_NOT_ON_BOARD,
  FLOW_WINDOW_MS,
  decodeFlowTile,
  flowBudget,
  flowPlaceKey,
  FLOW_LOCAL_ZOOM,
  FLOW_ROAD_TYPES,
  flowRequestUrl,
  flowSpeedColor,
  flowTileId,
  flowTilesFor,
  localFlowTiles,
  savedFlowPlaceKeys,
  segmentsInRadius,
  tilesCovering,
} from "./tomtom-flow.mjs";
import { ledgerPath, loadTrafficFlow, resetFlowQueueForTests } from "./tomtom-flow-server.mjs";

assert.equal(FLOW_LIMIT, 2400);

const penn = { lat: 40.475, lon: -79.835 };
const region = flowTilesFor(penn.lat, penn.lon, 80);
const regionWide = region.filter((tile) => tile.z === region[0].z);
const regionLocal = region.filter((tile) => tile.z === FLOW_LOCAL_ZOOM);
assert.deepEqual(regionWide, tilesCovering(penn.lat, penn.lon, 80, regionWide[0].z));
assert.ok(regionWide.length >= 1 && regionWide.length <= 4);
assert.ok(regionLocal.length >= 1 && regionLocal.length <= 4);
assert.ok(regionLocal[0].z > regionWide[0].z);
assert.deepEqual(regionLocal, localFlowTiles(penn.lat, penn.lon));
assert.ok(region.every((tile) => tile.z >= 5));
const local = flowTilesFor(penn.lat, penn.lon, 5);
const localWide = local.filter((tile) => tile.z === local[0].z);
assert.ok(localWide.length >= 1 && localWide.length <= 4);
assert.ok(local[0].z > region[0].z);
assert.ok(local.some((tile) => tile.z === FLOW_LOCAL_ZOOM));
const wide = flowTilesFor(penn.lat, penn.lon, 200);
const wideCover = wide.filter((tile) => tile.z === wide[0].z);
assert.ok(wideCover.length >= 1 && wideCover.length <= 4);
assert.ok(wide.every((tile) => tile.z >= 5));
assert.ok(wide.some((tile) => tile.z === FLOW_LOCAL_ZOOM));

const url = flowRequestUrl(region[0], "unit-test-key");
assert.match(url, new RegExp(`/traffic/map/4/tile/flow/relative/${region[0].z}/${region[0].x}/${region[0].y}\\.pbf`));
assert.equal((url.match(/\/tile\/flow\//g) ?? []).length, 1);
assert.equal(new URL(url.split("&roadTypes=")[0]).searchParams.get("key"), "unit-test-key");
assert.ok(url.endsWith(`&roadTypes=${FLOW_ROAD_TYPES}`));
assert.ok(FLOW_ROAD_TYPES.includes("6"));
assert.ok(FLOW_ROAD_TYPES.includes("7"));

assert.equal(flowSpeedColor(0.9, false), FLOW_COLORS.free);
assert.equal(flowSpeedColor(1, false), FLOW_COLORS.free);
assert.equal(flowSpeedColor(0.6, false), FLOW_COLORS.slow);
assert.equal(flowSpeedColor(0.4, false), FLOW_COLORS.heavy);
assert.equal(flowSpeedColor(0.2, false), FLOW_COLORS.jammed);
assert.equal(flowSpeedColor(0.1, false), FLOW_COLORS.stopped);
assert.equal(flowSpeedColor(0.95, true), FLOW_COLORS.stopped);

const now = Date.parse("2026-06-02T19:30:00Z");
const night = Date.parse("2026-06-02T07:30:00Z");
assert.equal(flowBudget([], now).allowed, true);
assert.equal(flowBudget(Array.from({ length: 2399 }, () => now), now).allowed, true);
assert.equal(flowBudget(Array.from({ length: 2400 }, () => now), now).allowed, false);
assert.equal(flowBudget(Array.from({ length: 2400 }, (_, i) => night - i * 1000), night).allowed, false);
assert.equal(flowBudget([now - FLOW_WINDOW_MS], now).allowed, true);
assert.equal(flowBudget([now - FLOW_WINDOW_MS + 1], now).kept.length, 1);
const mixed = flowBudget([now - FLOW_WINDOW_MS - 1, ...Array.from({ length: 2399 }, () => now - 5)], now);
assert.equal(mixed.allowed, true);
assert.equal(mixed.kept.length, 2399);

function varint(value) {
  const bytes = [];
  let n = value >>> 0;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return bytes;
}

function zz(n) {
  return (n << 1) ^ (n >> 31);
}

function key(field, wire) {
  return varint((field << 3) | wire);
}

function lenDelim(field, payload) {
  return [...key(field, 2), ...varint(payload.length), ...payload];
}

function doubleBytes(n) {
  const buf = Buffer.alloc(8);
  buf.writeDoubleLE(n);
  return [...buf];
}

function text(value) {
  return [...Buffer.from(value)];
}

function packed(nums) {
  return nums.flatMap((n) => varint(n));
}

function sampleTile() {
  const level = [...key(3, 1), ...doubleBytes(0.42)];
  const closed = [...key(7, 0), ...varint(1)];
  const road = lenDelim(1, text("Motorway"));
  const free = [...key(3, 1), ...doubleBytes(1)];
  const open = [...key(7, 0), ...varint(0)];
  const localRoad = lenDelim(1, text("Local road"));
  const feature = (tags, geometry) => [
    ...lenDelim(2, packed(tags)),
    ...key(3, 0),
    ...varint(2),
    ...lenDelim(4, packed(geometry)),
  ];
  const slowGeom = [9, zz(10), zz(20), 10, zz(30), zz(40)];
  const freeGeom = [9, zz(100), zz(80), 10, zz(20), zz(-10), 9, zz(5), zz(5), 10, zz(8), zz(6)];
  const layer = [
    ...lenDelim(1, text("Traffic flow")),
    ...lenDelim(2, feature([0, 0, 1, 1, 2, 2], slowGeom)),
    ...lenDelim(2, feature([0, 3, 1, 4, 2, 5], freeGeom)),
    ...lenDelim(3, text("traffic_level")),
    ...lenDelim(3, text("road_closure")),
    ...lenDelim(3, text("road_type")),
    ...lenDelim(4, level),
    ...lenDelim(4, closed),
    ...lenDelim(4, road),
    ...lenDelim(4, free),
    ...lenDelim(4, open),
    ...lenDelim(4, localRoad),
    ...key(5, 0),
    ...varint(4096),
    ...key(15, 0),
    ...varint(2),
  ];
  return Uint8Array.from(lenDelim(3, layer));
}

const decoded = decodeFlowTile(sampleTile(), 1, 0, 0);
assert.equal(decoded.length, 3);
assert.equal(decoded[0].closed, true);
assert.ok(Math.abs(decoded[0].level - 0.42) < 1e-9);
assert.equal(decoded[0].roadType, "Motorway");
assert.equal(decoded[0].points.length, 2);
assert.equal(decoded[1].closed, false);
assert.equal(decoded[1].level, 1);
assert.equal(decoded[1].roadType, "Local road");
assert.equal(decoded[2].points.length, 2);
assert.ok(decoded[0].points[0].lon < decoded[0].points[1].lon || decoded[0].points[0].lat !== decoded[0].points[1].lat);

const near = {
  level: 1,
  closed: false,
  points: [
    { lat: penn.lat, lon: penn.lon },
    { lat: penn.lat + 0.01, lon: penn.lon },
  ],
};
const far = {
  level: 0.2,
  closed: false,
  points: [
    { lat: penn.lat + 5, lon: penn.lon },
    { lat: penn.lat + 5.1, lon: penn.lon },
  ],
};
assert.equal(segmentsInRadius([near, far], penn.lat, penn.lon, 80).length, 1);

const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-tomtom-"));
resetFlowQueueForTests();
let calls = 0;
let lastUrl = "";
const apiKey = "unit-test-key";

function fakeFetch(status, body = Buffer.from([0x1a, 0x00])) {
  return async (requestUrl) => {
    calls += 1;
    lastUrl = requestUrl;
    return new Response(body, { status, headers: { "content-type": "application/x-protobuf" } });
  };
}

const missing = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: dir,
  env: { CC_TOMTOM_KEY: "  " },
  key: "typed-in-the-browser",
  fetchImpl: fakeFetch(200),
});
assert.equal(missing.body.status, "needs-key");
assert.equal(missing.body.detail, FLOW_NEEDS_KEY);
assert.equal(missing.body.tile, undefined);
assert.equal(calls, 0);

const clock = { t: Date.parse("2026-06-02T15:00:00Z") };
const live = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: dir,
  env: { CC_TOMTOM_KEY: apiKey },
  now: () => clock.t,
  fetchImpl: fakeFetch(200, sampleTile()),
});
assert.equal(live.body.status, "live");
assert.equal(live.body.tiles.length, 1);
assert.equal(calls, 1);
assert.equal(region.some((tile) => lastUrl.includes(`/relative/${tile.z}/${tile.x}/${tile.y}.pbf`)), true);
assert.equal((lastUrl.match(/\/tile\/flow\//g) ?? []).length, 1);
assert.equal(new URL(lastUrl).searchParams.get("key"), apiKey);
const saved = JSON.parse(await fsp.readFile(ledgerPath(dir), "utf8"));
assert.equal(saved.requests.length, 1);
assert.equal(JSON.stringify(saved).includes(apiKey), false);
assert.equal(JSON.stringify(live.body).includes(apiKey), false);

clock.t += 10_000;
const reused = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: dir,
  env: { CC_TOMTOM_KEY: apiKey },
  now: () => clock.t,
  fetchImpl: fakeFetch(200),
});
assert.equal(reused.body.status, "live");
assert.equal(reused.body.tiles[0].pbf, live.body.tiles[0].pbf);
assert.equal(calls, 1);

clock.t += 60_000;
const again = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: dir,
  env: { CC_TOMTOM_KEY: apiKey },
  now: () => clock.t,
  fetchImpl: async (requestUrl) => {
    calls += 1;
    lastUrl = requestUrl;
    throw new Error(`network ${requestUrl}`);
  },
});
assert.equal(again.body.status, "error");
assert.equal(again.body.detail, "Traffic flow did not respond.");
assert.equal(again.body.tiles[0].pbf, live.body.tiles[0].pbf);
assert.equal(JSON.stringify(again.body).includes(apiKey), false);
assert.equal(calls, 2);
const afterError = JSON.parse(await fsp.readFile(ledgerPath(dir), "utf8"));
assert.equal(afterError.requests.length, 1);

clock.t += 60_000;
const refused = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: dir,
  env: { CC_TOMTOM_KEY: apiKey },
  now: () => clock.t,
  fetchImpl: fakeFetch(403),
});
assert.equal(refused.body.detail, "TomTom refused the traffic flow key.");
assert.equal(refused.body.tiles[0].pbf, live.body.tiles[0].pbf);
assert.equal(JSON.stringify(refused.body).includes(apiKey), false);
const afterRefusal = JSON.parse(await fsp.readFile(ledgerPath(dir), "utf8"));
assert.equal(afterRefusal.requests.length, 2);

const fullDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-tomtom-full-"));
const frozenAt = Date.parse("2026-06-02T07:30:00Z");
await fsp.writeFile(
  ledgerPath(fullDir),
  JSON.stringify({
    requests: Array.from({ length: 2400 }, (_, i) => frozenAt - i * 1000),
    places: {
      [`${penn.lat.toFixed(3)},${penn.lon.toFixed(3)},80`]: {
        lastCallAt: frozenAt - 60_000,
        tiles: {
          [flowTileId(region[0])]: {
            tile: Buffer.from(sampleTile()).toString("base64"),
            fetchedAt: "2026-06-02T07:29:00.000Z",
            at: frozenAt - 60_000,
          },
        },
      },
    },
  }),
);
let blockedCalls = 0;
const blocked = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: fullDir,
  env: { CC_TOMTOM_KEY: apiKey },
  now: () => frozenAt,
  fetchImpl: async () => {
    blockedCalls += 1;
    return new Response(Buffer.from([0]), { status: 200 });
  },
});
assert.equal(blocked.body.status, "limit");
assert.equal(blocked.body.detail, FLOW_LIMIT_REACHED);
assert.equal(blocked.body.tiles.length, 1);
assert.equal(blockedCalls, 0);

const cycleDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-tomtom-cycle-"));
const seen = new Set();
let cycleClock = Date.parse("2026-06-02T16:00:00Z");
for (let step = 0; step < region.length; step += 1) {
  const stepResult = await loadTrafficFlow({
    lat: penn.lat,
    lon: penn.lon,
    radiusMi: 80,
    dataDir: cycleDir,
    env: { CC_TOMTOM_KEY: apiKey },
    now: () => cycleClock,
    fetchImpl: async (requestUrl) => {
      seen.add(new URL(requestUrl).pathname);
      return new Response(sampleTile(), { status: 200, headers: { "content-type": "application/x-protobuf" } });
    },
  });
  assert.equal(stepResult.body.tiles.length, step + 1);
  cycleClock += 60_000;
}
assert.equal(seen.size, region.length);
assert.equal(blockedCalls, 0);

const bad = await loadTrafficFlow({
  lat: "north",
  lon: penn.lon,
  radiusMi: 80,
  dataDir: dir,
  env: { CC_TOMTOM_KEY: apiKey },
  fetchImpl: fakeFetch(200),
});
assert.equal(bad.statusCode, 400);
assert.equal(calls, 3);

const savedKeys = savedFlowPlaceKeys({
  boards: [
    {
      panels: [
        { source: "roads" },
        { source: "events", rotation: { sourceIds: ["events", "disabled"] } },
        { source: "cameras" },
      ],
    },
  ],
  sources: {
    roads: {
      type: "traffic.roads",
      enabled: true,
      draft: false,
      params: { lat: penn.lat, lon: penn.lon, radiusMi: 80, location: { confirmed: true, lat: penn.lat, lon: penn.lon } },
    },
    events: {
      type: "traffic.penndot",
      enabled: true,
      draft: false,
      params: { location: { confirmed: true, lat: 41.2, lon: -80.1 }, radiusMi: "40" },
    },
    unused: {
      type: "traffic.roads",
      enabled: true,
      draft: false,
      params: { lat: 10, lon: 10, radiusMi: 80 },
    },
    cameras: {
      type: "camera.penndot",
      enabled: true,
      draft: false,
      params: { lat: penn.lat, lon: penn.lon, radiusMi: 80 },
    },
    disabled: {
      type: "traffic.roads",
      enabled: false,
      draft: false,
      params: { lat: 12, lon: 12, radiusMi: 80 },
    },
    drafty: {
      type: "traffic.roads",
      enabled: true,
      draft: true,
      params: { lat: penn.lat, lon: penn.lon, radiusMi: 80 },
    },
  },
});
assert.deepEqual(savedKeys.sort(), [flowPlaceKey(penn.lat, penn.lon, 80), flowPlaceKey(41.2, -80.1, 40)].sort());

const boundDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-tomtom-bound-"));
const pennKey = flowPlaceKey(penn.lat, penn.lon, 80);
await fsp.writeFile(
  ledgerPath(boundDir),
  JSON.stringify({
    requests: [Date.parse("2026-06-02T15:00:00Z")],
    places: {
      [pennKey]: { lastCallAt: 0, tiles: {} },
      "10.000,10.000,80": {
        lastCallAt: 1,
        tiles: { "7/1/1": { tile: "abc", fetchedAt: "2026-06-02T15:00:00.000Z", at: 1 } },
      },
    },
  }),
);
let boundCalls = 0;
const refusedPlace = await loadTrafficFlow({
  lat: 10,
  lon: 10,
  radiusMi: 80,
  dataDir: boundDir,
  env: { CC_TOMTOM_KEY: apiKey },
  allowedPlaces: [pennKey],
  fetchImpl: async () => {
    boundCalls += 1;
    return new Response(sampleTile(), { status: 200 });
  },
});
assert.equal(refusedPlace.body.status, "error");
assert.equal(refusedPlace.body.detail, FLOW_NOT_ON_BOARD);
assert.equal(refusedPlace.body.tiles, undefined);
assert.equal(boundCalls, 0);
const afterRefusalPlaces = JSON.parse(await fsp.readFile(ledgerPath(boundDir), "utf8"));
assert.deepEqual(Object.keys(afterRefusalPlaces.places), [pennKey]);
assert.equal(afterRefusalPlaces.requests.length, 1);

const allowedCall = await loadTrafficFlow({
  lat: penn.lat + 0.0004,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: boundDir,
  env: { CC_TOMTOM_KEY: apiKey },
  allowedPlaces: [pennKey],
  now: () => Date.parse("2026-06-02T16:00:00Z"),
  fetchImpl: async () => {
    boundCalls += 1;
    return new Response(sampleTile(), { status: 200 });
  },
});
assert.equal(allowedCall.body.status, "live");
assert.equal(boundCalls, 1);
assert.equal(JSON.parse(await fsp.readFile(ledgerPath(boundDir), "utf8")).requests.length, 2);

const savedWithoutKey = await loadTrafficFlow({
  lat: penn.lat,
  lon: penn.lon,
  radiusMi: 80,
  dataDir: boundDir,
  env: { CC_TOMTOM_KEY: "" },
  allowedPlaces: [pennKey],
  fetchImpl: async () => {
    boundCalls += 1;
    return new Response(sampleTile(), { status: 200 });
  },
});
assert.equal(savedWithoutKey.body.status, "needs-key");
assert.equal(savedWithoutKey.body.detail, FLOW_NEEDS_KEY);
assert.equal(boundCalls, 1);
