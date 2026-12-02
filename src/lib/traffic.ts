import type {
  TrafficBounds,
  TrafficCamera,
  TrafficCameraView,
  TrafficEvent,
  TrafficFeedReport,
  TrafficKind,
  TrafficPayload,
  TrafficSeverity,
} from "../types.ts";

/** Default distance from the confirmed place. The map frames this circle, and monitoring uses it. */
export const REGION_MILES = 80;
export const MIN_RADIUS_MILES = 5;
export const MAX_RADIUS_MILES = 200;
export const MAX_TRAFFIC_EVENTS = 120;
export const MAX_LISTED_CAMERAS = 80;

/** Radius for one request. Parsers read it so a custom distance applies without a second filter. */
let activeRadius = REGION_MILES;

export function trafficRadius(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  const raw = Number.isFinite(n) ? n : REGION_MILES;
  return Math.min(MAX_RADIUS_MILES, Math.max(MIN_RADIUS_MILES, Math.round(raw)));
}

const MILES_PER_DEG_LAT = 69.172;

export type TrafficFeedId = "penndot" | "ohgo" | "chart" | "iowa" | "open511" | "compass";

export type TrafficSecrets = {
  penndotUser?: string;
  penndotPassword?: string;
  ohgoKey?: string;
};

export type FeedBody = {
  json?: unknown;
  text?: string;
  error?: string;
};

export type TrafficBodies = {
  penndotEvents?: FeedBody;
  penndotPlanned?: FeedBody;
  penndotWinter?: FeedBody;
  ohgoIncidents?: FeedBody;
  ohgoDelays?: FeedBody;
  chartEvents?: FeedBody;
  chartClosures?: FeedBody;
  iowaEvents?: FeedBody;
  iowaConditions?: FeedBody;
  open511?: FeedBody;
  compass?: FeedBody;
  penndotCameras?: FeedBody;
};

type Box = TrafficBounds;

const PENNDOT: Box = { south: 39.7, west: -80.58, north: 42.32, east: -74.65 };
const OHIO: Box = { south: 38.35, west: -84.85, north: 42.05, east: -80.45 };
const MARYLAND: Box = { south: 37.88, west: -79.52, north: 39.75, east: -74.98 };
const IOWA: Box = { south: 40.32, west: -96.7, north: 43.55, east: -90.05 };
const BRITISH_COLUMBIA: Box = { south: 48.2, west: -139.15, north: 60.1, east: -114 };
const MAINE: Box = { south: 42.97, west: -71.15, north: 47.5, east: -66.85 };
const NEW_HAMPSHIRE: Box = { south: 42.67, west: -72.6, north: 45.35, east: -70.55 };
const VERMONT: Box = { south: 42.7, west: -73.48, north: 45.05, east: -71.4 };

const FEED_NAME: Record<TrafficFeedId, string> = {
  penndot: "PennDOT 511",
  ohgo: "OHGO",
  chart: "Maryland CHART",
  iowa: "Iowa 511",
  open511: "DriveBC Open511",
  compass: "New England Compass",
};

const PENNDOT_NOTE =
  "Pennsylvania's event feed needs the PennDOT username and password on this source before incidents, construction, road closures, and winter road conditions can load.";

type ParseResult = {
  events: TrafficEvent[];
  routineOmitted: number;
  unreadable: boolean;
};

export function regionBounds(lat: number, lon: number, miles = REGION_MILES): TrafficBounds {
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

export function boxesIntersect(a: Box, b: Box): boolean {
  return a.south <= b.north && a.north >= b.south && a.west <= b.east && a.east >= b.west;
}

export function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 3958.7613;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** How often an open still asks for a new frame. 511PA keeps one for about a minute. */
export const TRAFFIC_STILL_REFRESH_MS = 60_000;

/** A new travel alert opens a camera within this distance. */
export const CAMERA_ALERT_MILES = 2;

const CCTV_STILL_URL = /^https:\/\/www\.511pa\.com\/map\/Cctv\/(\d+)$/;

/**
 * Address for one still refresh.
 * The Pi loads 511PA snapshots from this server. The public CDN ignores a query
 * and the browser will keep the first picture if that response is cacheable.
 */
export function trafficStillSrc(imageUrl: string, stamp: number, proxy = false): string {
  const minute = Math.floor(stamp / TRAFFIC_STILL_REFRESH_MS);
  const match = proxy ? CCTV_STILL_URL.exec(imageUrl) : null;
  if (match) return `/proxy/511pa/map/Cctv/${match[1]}?t=${minute}`;
  const joiner = imageUrl.includes("?") ? "&" : "?";
  return `${imageUrl}${joiner}t=${minute}`;
}

/** Alerts already on screen when the panel started watching. Later ones can open a camera. */
export type CameraAlertWatch = {
  primed: boolean;
  seen: Set<string>;
};

/** A travel alert that showed up after the panel was already watching, with a camera close by. */
export function arrivingCameraAlert(
  watch: CameraAlertWatch,
  events: TrafficEvent[],
  cameras: TrafficCamera[],
): { event: TrafficEvent; camera: TrafficCamera } | null {
  const alerts = events.filter(
    (event) => event.affectsTravel && (event.severity === "warn" || event.severity === "alert"),
  );
  if (!watch.primed) {
    for (const event of alerts) watch.seen.add(event.id);
    watch.primed = true;
    return null;
  }
  const fresh: TrafficEvent[] = [];
  for (const event of alerts) {
    if (!watch.seen.has(event.id)) fresh.push(event);
    watch.seen.add(event.id);
  }
  let chosen: { event: TrafficEvent; camera: TrafficCamera; miles: number } | null = null;
  for (const event of fresh) {
    const near = nearestCamera(event, cameras);
    if (!near) continue;
    if (
      !chosen ||
      severityRank(event.severity) < severityRank(chosen.event.severity) ||
      (severityRank(event.severity) === severityRank(chosen.event.severity) &&
        (near.miles < chosen.miles || (near.miles === chosen.miles && event.id < chosen.event.id)))
    ) {
      chosen = { event, camera: near.camera, miles: near.miles };
    }
  }
  return chosen ? { event: chosen.event, camera: chosen.camera } : null;
}

function nearestCamera(
  event: TrafficEvent,
  cameras: TrafficCamera[],
): { camera: TrafficCamera; miles: number } | null {
  let best: { camera: TrafficCamera; miles: number } | null = null;
  for (const camera of cameras) {
    if (camera.views.length === 0) continue;
    const miles = milesBetween(event.lat, event.lon, camera.lat, camera.lon);
    if (miles > CAMERA_ALERT_MILES) continue;
    if (!best || miles < best.miles || (miles === best.miles && camera.id < best.camera.id)) {
      best = { camera, miles };
    }
  }
  return best;
}

export function feedsFor(bounds: TrafficBounds): TrafficFeedId[] {
  const ids: TrafficFeedId[] = [];
  if (boxesIntersect(bounds, PENNDOT)) ids.push("penndot");
  if (boxesIntersect(bounds, OHIO)) ids.push("ohgo");
  if (boxesIntersect(bounds, MARYLAND)) ids.push("chart");
  if (boxesIntersect(bounds, IOWA)) ids.push("iowa");
  if (boxesIntersect(bounds, BRITISH_COLUMBIA)) ids.push("open511");
  if (
    boxesIntersect(bounds, MAINE) ||
    boxesIntersect(bounds, NEW_HAMPSHIRE) ||
    boxesIntersect(bounds, VERMONT)
  ) {
    ids.push("compass");
  }
  return ids;
}

export function compassNetworks(bounds: TrafficBounds): string[] {
  const networks: string[] = [];
  if (boxesIntersect(bounds, MAINE)) networks.push("Maine");
  if (boxesIntersect(bounds, NEW_HAMPSHIRE)) networks.push("NewHampshire");
  if (boxesIntersect(bounds, VERMONT)) networks.push("Vermont");
  return networks;
}

const TILE = 256;
const MAX_LAT = 85.05112878;

export function project(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const clamped = clamp(lat, -MAX_LAT, MAX_LAT);
  const sin = Math.sin((clamped * Math.PI) / 180);
  const scale = TILE * 2 ** zoom;
  return {
    x: ((lon + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
}

export function unproject(x: number, y: number, zoom: number): { lat: number; lon: number } {
  const scale = TILE * 2 ** zoom;
  let lon = (x / scale) * 360 - 180;
  lon = ((lon + 180) % 360 + 360) % 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(Math.sinh(n));
  return { lat: clamp(lat, -MAX_LAT, MAX_LAT), lon };
}

/** Zoom that keeps the whole region box inside the map viewport. */
export function zoomToFit(
  bounds: TrafficBounds,
  width: number,
  height: number,
): { lat: number; lon: number; zoom: number } {
  const lat = (bounds.south + bounds.north) / 2;
  const lon = (bounds.west + bounds.east) / 2;
  const pad = 28;
  for (let zoom = 11; zoom >= 3; zoom -= 1) {
    const nw = project(bounds.north, bounds.west, zoom);
    const se = project(bounds.south, bounds.east, zoom);
    if (Math.abs(se.x - nw.x) <= width - pad * 2 && Math.abs(se.y - nw.y) <= height - pad * 2) {
      return { lat, lon, zoom };
    }
  }
  return { lat, lon, zoom: 3 };
}

export function collectTraffic(input: {
  lat: number;
  lon: number;
  label?: string;
  radiusMi?: number;
  secrets?: TrafficSecrets;
  bodies?: TrafficBodies;
  /** Limit this pass to one feed. The PennDOT events source uses this. */
  only?: TrafficFeedId;
  /** Traffic includes public 511PA stills. The events source does not. */
  cameras?: boolean;
  /** True when the Pi web server holds the PennDOT account and the browser does not. */
  penndotReady?: boolean;
}): { traffic: TrafficPayload; attribution: string; note: string } {
  const radiusMi = trafficRadius(input.radiusMi);
  const previousRadius = activeRadius;
  activeRadius = radiusMi;
  try {
    return collectTrafficAt(input, radiusMi);
  } finally {
    activeRadius = previousRadius;
  }
}

function collectTrafficAt(
  input: {
    lat: number;
    lon: number;
    label?: string;
    secrets?: TrafficSecrets;
    bodies?: TrafficBodies;
    only?: TrafficFeedId;
    cameras?: boolean;
    penndotReady?: boolean;
  },
  radiusMi: number,
): { traffic: TrafficPayload; attribution: string; note: string } {
  const bounds = regionBounds(input.lat, input.lon, radiusMi);
  const secrets = input.secrets ?? {};
  const bodies = input.bodies ?? {};
  const needed = feedsFor(bounds).filter((id) => !input.only || id === input.only);
  const reports: TrafficFeedReport[] = [];
  const events: TrafficEvent[] = [];
  let routineOmitted = 0;
  const liveNames: string[] = [];
  const penndotReady = input.penndotReady ?? hasSecret(secrets.penndotUser, secrets.penndotPassword);

  for (const id of needed) {
    const name = FEED_NAME[id];
    if (id === "penndot" && !penndotReady) {
      reports.push({ id, name, status: "needs-credentials", detail: PENNDOT_NOTE });
      continue;
    }
    if (id === "ohgo" && !hasSecret(secrets.ohgoKey)) {
      continue;
    }
    const parts = bodiesFor(id, bodies);
    const parsed = parts
      .filter((part) => part.json !== undefined || part.text !== undefined)
      .map((part) => parseFeed(id, part, input.lat, input.lon));
    const merged = mergeFeed(name, parts, parsed);
    reports.push({ id, name, status: merged.status, detail: merged.detail });
    if (merged.status === "live") liveNames.push(name);
    events.push(...merged.events);
    routineOmitted += merged.routineOmitted;
  }

  const limited = limitEvents(events);
  const cameraList =
    input.cameras !== false && needed.includes("penndot")
      ? readCameras(bodies.penndotCameras, input.lat, input.lon, radiusMi)
      : emptyCameras();
  if (cameraList.cameras.length > 0) liveNames.push("511PA cameras");
  const traffic: TrafficPayload = {
    lat: input.lat,
    lon: input.lon,
    label: input.label?.trim() || undefined,
    radiusMi,
    bounds,
    feeds: reports,
    events: limited,
    routineOmitted,
    cameras: cameraList.cameras,
    camerasOmitted: cameraList.omitted,
  };
  const attribution = [...liveNames, "Esri basemap"].join(" · ");
  return { traffic, attribution, note: trafficNote(traffic, cameraList.note) };
}

export async function fetchTrafficPayload(
  place: { lat: number; lon: number; label?: string },
  secrets: Record<string, string>,
  get: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  radiusInput?: unknown,
  serverAuth = false,
  includeCameras = true,
): Promise<{ traffic: TrafficPayload; attribution: string; note: string }> {
  const radiusMi = trafficRadius(radiusInput);
  const bounds = regionBounds(place.lat, place.lon, radiusMi);
  const needed = new Set(feedsFor(bounds));
  const penndotUser = secrets["penndot.username"]?.trim() ?? "";
  const penndotPassword = secrets["penndot.password"]?.trim() ?? "";
  const localPenndot = Boolean(penndotUser && penndotPassword);
  const bodies: TrafficBodies = {};
  let penndotReady = localPenndot;

  const jobs: Array<Promise<void>> = [];
  if (needed.has("penndot") && (localPenndot || serverAuth)) {
    jobs.push(
      loadPenndotEvents(get, penndotUser, penndotPassword, serverAuth).then((loaded) => {
        penndotReady = storePenndotEvents(bodies, loaded);
      }),
    );
  }
  if (needed.has("chart")) {
    jobs.push(
      readJson(get, "/proxy/chart/CHARTExportClientService/getEventMapDataJSON.do").then((body) => {
        bodies.chartEvents = body;
      }),
    );
    jobs.push(
      readJson(get, "/proxy/chart/CHARTExportClientService/getActiveClosureMapDataJSON.do").then((body) => {
        bodies.chartClosures = body;
      }),
    );
  }
  if (needed.has("iowa")) {
    const query = iowaQuery(bounds);
    jobs.push(
      readJson(
        get,
        `/proxy/arcgis/8lRhdTsQyJpO52F1/arcgis/rest/services/CARS511_Iowa_View/FeatureServer/0/query?${query}`,
      ).then((body) => {
        bodies.iowaEvents = body;
      }),
    );
    jobs.push(
      readJson(
        get,
        `/proxy/arcgis/8lRhdTsQyJpO52F1/ArcGIS/rest/services/511_IA_Road_Conditions_View/FeatureServer/0/query?${query}`,
      ).then((body) => {
        bodies.iowaConditions = body;
      }),
    );
  }
  if (needed.has("open511")) {
    const bbox = `${bounds.west},${bounds.south},${bounds.east},${bounds.north}`;
    jobs.push(
      readJson(get, `/proxy/open511/events?status=ACTIVE&limit=500&bbox=${bbox}`).then((body) => {
        bodies.open511 = body;
      }),
    );
  }
  if (needed.has("compass")) {
    jobs.push(
      (async () => {
        const chunks: string[] = [];
        let error: string | undefined;
        for (const network of compassNetworks(bounds)) {
          const part = await readText(
            get,
            `/proxy/compass/NEC.XmlDataPortal/api/c2c?networks=${network}&dataTypes=incidentData`,
          );
          if (part.text) chunks.push(part.text);
          if (part.error) error = part.error;
        }
        bodies.compass = chunks.length ? { text: chunks.join("\n"), error } : { error: error ?? "did not respond." };
      })(),
    );
  }
  if (includeCameras && needed.has("penndot")) {
    jobs.push(
      loadPenndotCameraRecords(get).then((body) => {
        bodies.penndotCameras = body;
      }),
    );
  }
  await Promise.all(jobs);
  return collectTraffic({
    lat: place.lat,
    lon: place.lon,
    label: place.label,
    radiusMi,
    secrets: { penndotUser, penndotPassword },
    bodies,
    penndotReady,
  });
}

/** PennDOT events only. Cameras stay on the traffic source and the public stills source. */
export async function fetchPenndotEventPayload(
  place: { lat: number; lon: number; label?: string },
  secrets: Record<string, string>,
  radiusInput: unknown,
  get: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  serverAuth = false,
): Promise<{ traffic: TrafficPayload; attribution: string; note: string }> {
  const radiusMi = trafficRadius(radiusInput);
  const bounds = regionBounds(place.lat, place.lon, radiusMi);
  const label = place.label?.trim() || undefined;
  if (!feedsFor(bounds).includes("penndot")) {
    return {
      traffic: {
        lat: place.lat,
        lon: place.lon,
        label,
        radiusMi,
        bounds,
        feeds: [],
        events: [],
        routineOmitted: 0,
        cameras: [],
        camerasOmitted: 0,
      },
      attribution: "PennDOT 511",
      note: "This distance does not reach Pennsylvania, so there are no PennDOT events to show.",
    };
  }
  const penndotUser = secrets["penndot.username"]?.trim() ?? "";
  const penndotPassword = secrets["penndot.password"]?.trim() ?? "";
  const localPenndot = Boolean(penndotUser && penndotPassword);
  const bodies: TrafficBodies = {};
  let penndotReady = localPenndot;
  if (localPenndot || serverAuth) {
    const loaded = await loadPenndotEvents(get, penndotUser, penndotPassword, serverAuth);
    penndotReady = storePenndotEvents(bodies, loaded);
  }
  return collectTraffic({
    lat: place.lat,
    lon: place.lon,
    label,
    radiusMi,
    secrets: { penndotUser, penndotPassword },
    bodies,
    only: "penndot",
    cameras: false,
    penndotReady,
  });
}

/** Camera stills only. Incidents stay on the traffic source, and this path does not ask for a key. */
export async function fetchPenndotCameraPayload(
  place: { lat: number; lon: number; label?: string },
  radiusInput: unknown,
  get: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
): Promise<{ traffic: TrafficPayload; attribution: string; note: string }> {
  const radiusMi = trafficRadius(radiusInput);
  const bounds = regionBounds(place.lat, place.lon, radiusMi);
  const reaches = feedsFor(bounds).includes("penndot");
  const bodies: TrafficBodies = {};
  if (reaches) bodies.penndotCameras = await loadPenndotCameraRecords(get);
  const listed = readCameras(bodies.penndotCameras, place.lat, place.lon, radiusMi);
  const traffic: TrafficPayload = {
    lat: place.lat,
    lon: place.lon,
    label: place.label?.trim() || undefined,
    radiusMi,
    bounds,
    feeds: [],
    events: [],
    routineOmitted: 0,
    cameras: listed.cameras,
    camerasOmitted: listed.omitted,
  };
  const note = reaches
    ? listed.note ??
      (listed.cameras.length
        ? `${listed.cameras.length} PennDOT cameras inside ${radiusMi} miles. The view can show up to 8 at once.`
        : "No PennDOT cameras are inside this radius.")
    : "This radius does not reach Pennsylvania, so there are no PennDOT cameras to open.";
  return {
    traffic,
    attribution: listed.cameras.length ? "511PA cameras · Esri basemap" : "511PA cameras",
    note,
  };
}

function trafficNote(traffic: TrafficPayload, cameraNote?: string): string {
  const parts = [
    `Map and monitoring use the ${traffic.radiusMi}-mile radius around the confirmed place.`,
  ];
  if (cameraNote) parts.push(cameraNote);
  else if (traffic.cameras.length > 0) {
    parts.push("PennDOT cameras inside this radius can be opened from the list.");
  }
  for (const feed of traffic.feeds) {
    if (feed.detail && (feed.status === "needs-credentials" || feed.status === "error")) {
      parts.push(feed.detail);
    }
  }
  if (!traffic.feeds.some((feed) => feed.status === "live" || feed.status === "needs-credentials")) {
    parts.push("No free real-time incident feed covers this region.");
  }
  if (traffic.routineOmitted > 0) {
    parts.push("Clear and wet road reports are left off the list.");
  }
  return parts.join(" ");
}

type CameraList = { cameras: TrafficCamera[]; omitted: number; note?: string };

function emptyCameras(): CameraList {
  return { cameras: [], omitted: 0 };
}

function readCameras(body: FeedBody | undefined, lat: number, lon: number, radiusMi: number): CameraList {
  if (!body) return emptyCameras();
  if (body.error && body.json === undefined) {
    return { cameras: [], omitted: 0, note: `PennDOT cameras ${body.error}` };
  }
  const parsed = parsePenndotCameras(body.json, lat, lon, radiusMi);
  if (parsed.unreadable && parsed.cameras.length === 0) {
    return { cameras: [], omitted: 0, note: "PennDOT cameras returned data this app could not read." };
  }
  let note: string | undefined;
  if (parsed.cameras.length === 0) note = "No PennDOT cameras are inside this radius.";
  else if (parsed.omitted > 0) {
    note = `Showing the nearest ${parsed.cameras.length} of ${parsed.cameras.length + parsed.omitted} PennDOT cameras inside this radius.`;
  }
  return { cameras: parsed.cameras, omitted: parsed.omitted, note };
}

const SNAPSHOT_PATH = /^\/map\/Cctv\/(\d+)$/;

export function parsePenndotCameras(
  body: unknown,
  lat: number,
  lon: number,
  radiusMi: number,
): { cameras: TrafficCamera[]; omitted: number; unreadable: boolean } {
  const root = record(body);
  const rows = Array.isArray(body) ? body : root && Array.isArray(root.data) ? root.data : null;
  if (!rows) return { cameras: [], omitted: 0, unreadable: true };
  const found: TrafficCamera[] = [];
  for (const item of rows) {
    const row = record(item);
    if (!row || row.visible === false) continue;
    const point = wktPoint(nestedText(row, ["latLng", "geography", "wellKnownText"]));
    if (!point) continue;
    const miles = milesBetween(lat, lon, point.lat, point.lon);
    if (miles > radiusMi) continue;
    const views = cameraViews(row.images);
    if (!views.length) continue;
    const id = text(row.id) ?? views[0].id;
    found.push({
      id: `penndot-cam:${id}`,
      name: text(row.location) || text(row.cameraName) || `PennDOT camera ${id}`,
      road: text(row.roadway),
      county: text(row.county),
      lat: point.lat,
      lon: point.lon,
      miles: Math.round(miles * 10) / 10,
      views,
    });
  }
  found.sort((a, b) => a.miles - b.miles || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return {
    cameras: found.slice(0, MAX_LISTED_CAMERAS),
    omitted: Math.max(0, found.length - MAX_LISTED_CAMERAS),
    unreadable: false,
  };
}

function cameraViews(value: unknown): TrafficCameraView[] {
  if (!Array.isArray(value)) return [];
  const views: TrafficCameraView[] = [];
  for (const item of value) {
    const row = record(item);
    if (!row || row.blocked === true || row.disabled === true) continue;
    const path = text(row.imageUrl);
    const match = path?.match(SNAPSHOT_PATH);
    if (!match) continue;
    views.push({
      id: match[1],
      label: text(row.description) || `View ${views.length + 1}`,
      imageUrl: `https://www.511pa.com/map/Cctv/${match[1]}`,
    });
  }
  return views;
}

function nestedText(row: Record<string, unknown>, keys: string[]): string | undefined {
  let current: unknown = row;
  for (const key of keys) {
    const next = record(current);
    if (!next) return undefined;
    current = next[key];
  }
  return text(current);
}

function wktPoint(value: string | undefined): { lat: number; lon: number } | null {
  if (!value) return null;
  const match = value.match(/POINT\s*\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/i);
  if (!match) return null;
  const lon = Number(match[1]);
  const lat = Number(match[2]);
  if (!inWorld(lat, lon)) return null;
  return { lat, lon };
}

function limitEvents(events: TrafficEvent[]): TrafficEvent[] {
  const ranked = [...events].sort(compareEvents);
  if (ranked.length <= MAX_TRAFFIC_EVENTS) return ranked;
  const important = ranked.filter((event) => event.affectsTravel);
  const rest = ranked.filter((event) => !event.affectsTravel);
  return [...important, ...rest].slice(0, MAX_TRAFFIC_EVENTS).sort(compareEvents);
}

function compareEvents(a: TrafficEvent, b: TrafficEvent): number {
  const rank = severityRank(a.severity) - severityRank(b.severity);
  if (rank) return rank;
  const title = a.title.localeCompare(b.title);
  if (title) return title;
  return a.id.localeCompare(b.id);
}

function severityRank(severity: TrafficSeverity): number {
  if (severity === "alert") return 0;
  if (severity === "warn") return 1;
  return 2;
}

function bodiesFor(id: TrafficFeedId, bodies: TrafficBodies): FeedBody[] {
  if (id === "penndot") return [bodies.penndotEvents, bodies.penndotPlanned, bodies.penndotWinter].filter(isBody);
  if (id === "ohgo") return [bodies.ohgoIncidents, bodies.ohgoDelays].filter(isBody);
  if (id === "chart") return [bodies.chartEvents, bodies.chartClosures].filter(isBody);
  if (id === "iowa") return [bodies.iowaEvents, bodies.iowaConditions].filter(isBody);
  if (id === "open511") return [bodies.open511].filter(isBody);
  return [bodies.compass].filter(isBody);
}

function isBody(value: FeedBody | undefined): value is FeedBody {
  return value !== undefined;
}

function mergeFeed(name: string, parts: FeedBody[], parsed: ParseResult[]): {
  status: TrafficFeedReport["status"];
  detail?: string;
  events: TrafficEvent[];
  routineOmitted: number;
} {
  const events = parsed.flatMap((part) => part.events);
  const routineOmitted = parsed.reduce((sum, part) => sum + part.routineOmitted, 0);
  const okBody = parts.some((part) => part.json !== undefined || part.text !== undefined);
  const httpError = parts.map((part) => part.error).find((item) => item);
  if (!okBody) {
    return {
      status: "error",
      detail: httpError ? `${name} ${httpError}` : `${name} did not respond.`,
      events: [],
      routineOmitted: 0,
    };
  }
  if (parsed.length > 0 && parsed.every((part) => part.unreadable) && events.length === 0) {
    return {
      status: "error",
      detail: `${name} returned data this app could not read.`,
      events: [],
      routineOmitted: 0,
    };
  }
  return {
    status: "live",
    detail: httpError ? `${name} ${httpError}` : undefined,
    events: dedupeEvents(events),
    routineOmitted,
  };
}

function dedupeEvents(events: TrafficEvent[]): TrafficEvent[] {
  const seen = new Set<string>();
  const out: TrafficEvent[] = [];
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    out.push(event);
  }
  return out;
}

function parseFeed(id: TrafficFeedId, part: FeedBody, lat: number, lon: number): ParseResult {
  if (id === "penndot") return parsePenndot(part.json, lat, lon);
  if (id === "ohgo") return parseOhgo(part.json, lat, lon);
  if (id === "chart") return parseChart(part.json, lat, lon);
  if (id === "iowa") return parseIowa(part.json, lat, lon);
  if (id === "open511") return parseOpen511(part.json, lat, lon);
  return parseCompass(part.text ?? "", lat, lon);
}

function parsePenndot(body: unknown, lat: number, lon: number): ParseResult {
  const values = namedRows(body, ["Values", "values"]);
  if (!values) return unreadable();
  const events: TrafficEvent[] = [];
  let routineOmitted = 0;
  for (const row of values) {
    if (text(pd(row, "Condition")) || text(pd(row, "ConditionID"))) {
      const winter = winterEvent(row, lat, lon);
      if (winter === "routine") routineOmitted += 1;
      else if (winter) events.push(winter);
      continue;
    }
    const live = penndotEvent(row, lat, lon);
    if (live) events.push(live);
  }
  return { events, routineOmitted, unreadable: false };
}

const PENNDOT_EVENT_MS = 24 * 60 * 60 * 1000;

/**
 * Alerts and incidents stay when they were touched in the last day.
 * A row with no usable time is not treated as active.
 * A future stamp counts only when it falls inside that same day.
 */
function penndotCurrent(row: Record<string, unknown>, now = Date.now()): boolean {
  const touched = newestPenndotTime(row, ["LastUpdate", "DateTimeVerified", "CreateTime"]);
  const when = touched ?? newestPenndotTime(row, ["DateTimeEventOccurs", "DateTimeNotified"]);
  if (when == null) return false;
  const delta = when - now;
  if (delta > 0) return delta <= PENNDOT_EVENT_MS;
  return -delta <= PENNDOT_EVENT_MS;
}

function newestPenndotTime(row: Record<string, unknown>, names: string[]): number | null {
  let newest: number | null = null;
  for (const name of names) {
    const ms = parsePenndotTime(text(pd(row, name)) ?? "");
    if (ms == null) continue;
    if (newest == null || ms > newest) newest = ms;
  }
  return newest;
}

function penndotActiveClosure(lane: string, kindName: string): boolean {
  return lane === "closed" || lane === "ramp closure" || lane === "no entry access" || kindName === "bridge outage";
}

/** The live feed includes these keys. A planned row does not, even when its lane is closed. */
function penndotLiveRow(row: Record<string, unknown>): boolean {
  return pd(row, "ActualDateTimeOpened") !== undefined || pd(row, "DateTimeVerified") !== undefined;
}

function repetitionDetails(row: Record<string, unknown>): Record<string, unknown> | null {
  return record(pd(row, "EventRepetitionDetails"));
}

function scheduleEnded(row: Record<string, unknown>, now: number): boolean {
  const rep = repetitionDetails(row);
  if (!rep) return false;
  const raw = text(pd(rep, "EndDate"));
  const end = raw ? parsePenndotTime(raw) : null;
  if (end == null || !raw) return false;
  const until = dateOnly(raw) ? end + PENNDOT_EVENT_MS - 1 : end;
  return until < now;
}

/** A planned closure whose dates include now is still reported as closed. */
function scheduleIncludesNow(row: Record<string, unknown>, now: number): boolean {
  const rep = repetitionDetails(row);
  if (!rep) return false;
  const startRaw = text(pd(rep, "StartDate"));
  const endRaw = text(pd(rep, "EndDate"));
  const start = startRaw ? parsePenndotTime(startRaw) : null;
  const end = endRaw ? parsePenndotTime(endRaw) : null;
  if (start == null || end == null || !endRaw) return false;
  const until = dateOnly(endRaw) ? end + PENNDOT_EVENT_MS - 1 : end;
  if (now < start || now > until) return false;
  const occurs = text(pd(rep, "Occurs"));
  if (occurs && !occursToday(occurs, now)) return false;
  const startMin = clockMinutes(text(pd(rep, "DailyStartTime")) ?? "");
  const endMin = clockMinutes(text(pd(rep, "DailyEndTime")) ?? "");
  if (startMin == null || endMin == null) return true;
  const minute = minutesOfDay(now);
  if (endMin >= startMin) return minute >= startMin && minute <= endMin;
  return minute >= startMin || minute <= endMin;
}

function occursToday(occurs: string, now: number): boolean {
  const value = occurs.trim().toLowerCase();
  if (!value || value === "n/a" || value === "daily") return true;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" })
    .format(new Date(now))
    .toLowerCase();
  if (value === "weekdays") return weekday !== "saturday" && weekday !== "sunday";
  if (value === "weekends") return weekday === "saturday" || weekday === "sunday";
  return value.includes(weekday);
}

function minutesOfDay(now: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return hour * 60 + Number(parts.minute);
}

function clockMinutes(raw: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?$/.exec(raw.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  if (match[3]) {
    const pm = match[3].toLowerCase() === "pm";
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function dateOnly(raw: string): boolean {
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(trimmed);
}

/**
 * Keep an alert or incident that is still active, or a road the feed still reports closed.
 * Ended plans, cleared rows, and anything without a usable recent time leave.
 */
function penndotListed(row: Record<string, unknown>, lane: string, kindName: string, now = Date.now()): boolean {
  if (penndotCleared(row, lane, kindName) || scheduleEnded(row, now)) return false;
  if (penndotActiveClosure(lane, kindName) && (penndotLiveRow(row) || scheduleIncludesNow(row, now))) return true;
  return penndotCurrent(row, now);
}

/** The feed marks a cleared alert or incident. A closed road is not this. */
function penndotCleared(row: Record<string, unknown>, lane: string, kindName: string): boolean {
  if (text(pd(row, "ActualDateTimeOpened")) || lane === "open" || kindName === "incident cleared") return true;
  const status = ["EventStatus", "Status", "EventState"]
    .map((name) => text(pd(row, name)))
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return /cleared|cancel|expired|resolved|inactive|completed|ended|archived|lifted/.test(status);
}

/** Pennsylvania civil time when the feed omits a zone. Winter rows use M/D/YYYY h:mm AM. */
function parsePenndotTime(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed || /^n\/?a$/i.test(trimmed)) return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const ampm = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm]))?$/.exec(trimmed);
  if (ampm) {
    let hour = ampm[4] == null ? 0 : Number(ampm[4]);
    const minute = ampm[5] == null ? 0 : Number(ampm[5]);
    const second = ampm[6] == null ? 0 : Number(ampm[6]);
    if (ampm[7]) {
      const pm = ampm[7].toLowerCase() === "pm";
      if (hour === 12) hour = pm ? 12 : 0;
      else if (pm) hour += 12;
    }
    return civilMillis(Number(ampm[3]), Number(ampm[1]), Number(ampm[2]), hour, minute, second);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(trimmed);
  if (!iso) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return civilMillis(
    Number(iso[1]),
    Number(iso[2]),
    Number(iso[3]),
    iso[4] == null ? 0 : Number(iso[4]),
    iso[5] == null ? 0 : Number(iso[5]),
    iso[6] == null ? 0 : Number(iso[6]),
  );
}

function civilMillis(year: number, month: number, day: number, hour: number, minute: number, second: number): number | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(utcGuess)) return null;
  const corrected = utcGuess - timeZoneOffsetMinutes("America/New_York", utcGuess) * 60_000;
  return utcGuess - timeZoneOffsetMinutes("America/New_York", corrected) * 60_000;
}

/**
 * Events already on screen while a refresh is still running.
 * PennDOT alerts and winter conditions need a time inside the last day.
 * A closure stays, because the last response still reported that road closed.
 * Other feeds are unchanged.
 */
export function activeTrafficEvents(events: TrafficEvent[], now = Date.now()): TrafficEvent[] {
  return events.filter((event) => {
    if (!event.id.startsWith("penndot")) return true;
    if (event.kind === "closure") return true;
    const when = event.updatedAt ? parsePenndotTime(event.updatedAt) : null;
    if (when == null) return false;
    const delta = when - now;
    if (delta > 0) return delta <= PENNDOT_EVENT_MS;
    return -delta <= PENNDOT_EVENT_MS;
  });
}

function timeZoneOffsetMinutes(timeZone: string, utcMs: number): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map((part) => [part.type, part.value]));
  let hour = Number(parts.hour);
  let day = Number(parts.day);
  if (hour === 24) hour = 0;
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, day, hour, Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - utcMs) / 60_000);
}

function penndotEvent(row: Record<string, unknown>, lat: number, lon: number): TrafficEvent | null {
  const lane = (text(pd(row, "LaneStatus")) ?? "").toLowerCase();
  const kindName = (text(pd(row, "EventType")) ?? "").toLowerCase();
  if (!penndotListed(row, lane, kindName)) return null;
  const from = latLonPair(pd(row, "FromLocLatLong"));
  const to = latLonPair(pd(row, "ToLocLatLong"));
  const point = inCircle(lat, lon, [latLonPair(pd(row, "IncidentLocLatLong")), from, to, midpoint(from, to)]);
  if (!point) return null;
  const facility = text(pd(row, "Facility"));
  const description = text(pd(row, "Description"));
  const travelLane =
    lane === "closed" ||
    lane === "lane restriction" ||
    lane === "ramp closure" ||
    lane === "ramp restriction" ||
    lane === "traffic disruption" ||
    lane === "speed restriction" ||
    lane === "vehicle restriction" ||
    lane === "hauler restriction" ||
    lane === "no entry access";
  const crash = /crash|debris|flood|bridge outage|disabled|vehicle fire|downed|winter weather|damaged roadway/.test(
    kindName,
  );
  const affectsTravel = travelLane || crash;
  if (lane === "shoulder closed") {
    return makeEvent({
      id: `penndot:${text(pd(row, "EventID")) ?? description ?? facility ?? "event"}`,
      title: description || joinWords([kindName, "on", facility]) || "Road event",
      kind: "incident",
      severity: "info",
      affectsTravel: false,
      summary: text(pd(row, "LaneStatus")),
      road: facility,
      direction: text(pd(row, "Direction")),
      lat: point.lat,
      lon: point.lon,
      updatedAt: text(pd(row, "LastUpdate")) ?? text(pd(row, "DateTimeVerified")),
      detailUrl: "https://www.511pa.com/",
      feedName: FEED_NAME.penndot,
    });
  }
  let severity: TrafficSeverity = "info";
  if (lane === "closed" || lane === "no entry access" || kindName === "bridge outage") severity = "alert";
  else if (affectsTravel) severity = "warn";
  const kind: TrafficKind =
    lane === "closed" || lane === "ramp closure" || kindName === "bridge outage"
      ? "closure"
      : kindName.includes("roadwork") || kindName.includes("utility work")
        ? "roadwork"
        : "incident";
  return makeEvent({
    id: `penndot:${text(pd(row, "EventID")) ?? `${point.lat},${point.lon}`}`,
    title: description || joinWords([text(pd(row, "EventType")), "on", facility]) || "Road event",
    kind,
    severity,
    affectsTravel,
    summary: [text(pd(row, "LaneStatus")), text(pd(row, "AffectedLanes"))].filter(Boolean).join(" · ") || undefined,
    road: facility,
    direction: text(pd(row, "Direction")),
    lat: point.lat,
    lon: point.lon,
    updatedAt: text(pd(row, "LastUpdate")) ?? text(pd(row, "CreateTime")),
    detailUrl: "https://www.511pa.com/",
    feedName: FEED_NAME.penndot,
  });
}

function winterEvent(
  row: Record<string, unknown>,
  lat: number,
  lon: number,
): TrafficEvent | "routine" | null {
  const condition = text(pd(row, "Condition")) ?? "";
  const rank = winterRank(condition);
  const from = latLonPair(pd(row, "FromLocLatLong"));
  const to = latLonPair(pd(row, "ToLocLatLong"));
  const point = inCircle(lat, lon, [midpoint(from, to), from, to]);
  if (!point) return null;
  if (rank === "routine") return "routine";
  if (!penndotCurrent(row)) return null;
  return makeEvent({
    id: `penndot-winter:${text(pd(row, "RoadSectionID")) ?? `${point.lat},${point.lon}`}`,
    title: `${condition} · ${text(pd(row, "Facility")) ?? "road"}`,
    kind: "condition",
    severity: rank === "alert" ? "alert" : "warn",
    affectsTravel: true,
    summary: [text(pd(row, "CountyName")), text(pd(row, "FromLoc")), text(pd(row, "ToLoc"))].filter(Boolean).join(" · "),
    road: text(pd(row, "Facility")),
    lat: point.lat,
    lon: point.lon,
    updatedAt: text(pd(row, "LastUpdate")),
    detailUrl: "https://www.511pa.com/",
    feedName: FEED_NAME.penndot,
  });
}

function winterRank(condition: string): "routine" | "warn" | "alert" {
  const value = condition.toLowerCase();
  if (!value || value === "clear") return "routine";
  if (value.includes("impassable") || value.includes("icy") || value.includes("packed")) return "alert";
  if (
    value.includes("freezing") ||
    value.includes("ice") ||
    value.includes("snow") ||
    value.includes("slush")
  ) {
    return "warn";
  }
  if (value.includes("wet")) return "routine";
  return "warn";
}

function parseOhgo(body: unknown, lat: number, lon: number): ParseResult {
  const rows = namedRows(body, ["Results", "results", "data"]);
  if (!rows) return unreadable();
  const events: TrafficEvent[] = [];
  for (const row of rows) {
    const event = text(row.DelayTime) !== undefined || text(row.TravelTime) !== undefined
      ? ohgoDelay(row, lat, lon)
      : ohgoIncident(row, lat, lon);
    if (event) events.push(event);
  }
  return { events, routineOmitted: 0, unreadable: false };
}

function ohgoIncident(row: Record<string, unknown>, lat: number, lon: number): TrafficEvent | null {
  const point = inCircle(lat, lon, [latLonFields(row), ...pathPoints(row.RoadClosureDetails)]);
  if (!point) return null;
  const roadStatus = (text(row.RoadStatus) ?? "").toLowerCase();
  const category = (text(row.Category) ?? "").toLowerCase();
  const description = text(row.Description);
  const closed = roadStatus.includes("closed") && !roadStatus.includes("partial");
  const partial = roadStatus.includes("partial") || roadStatus.includes("restrict");
  const hazard = /accident|crash|closure|snow|ice|flood|debris|disabled|fire/.test(
    `${category} ${description ?? ""}`.toLowerCase(),
  );
  const affectsTravel = closed || partial || hazard;
  const severity: TrafficSeverity = closed ? "alert" : affectsTravel ? "warn" : "info";
  const route = text(row.RouteName) ?? text(row.Location);
  return makeEvent({
    id: `ohgo:${text(row.Id) ?? text(row.ID) ?? `${point.lat},${point.lon}`}`,
    title: description || joinWords([text(row.Category), "on", route]) || "Ohio road incident",
    kind: closed ? "closure" : "incident",
    severity,
    affectsTravel,
    summary: [text(row.Category), text(row.RoadStatus)].filter(Boolean).join(" · ") || undefined,
    road: route,
    direction: text(row.Direction),
    lat: point.lat,
    lon: point.lon,
    detailUrl: "https://ohgo.com/",
    feedName: FEED_NAME.ohgo,
  });
}

function ohgoDelay(row: Record<string, unknown>, lat: number, lon: number): TrafficEvent | null {
  const point = inCircle(lat, lon, [latLonFields(row)]);
  if (!point) return null;
  const delay = finite(row.DelayTime) ?? 0;
  const current = finite(row.CurrentAvgSpeed);
  const normal = finite(row.NormalAvgSpeed);
  const ratio = current != null && normal != null && normal > 0 ? current / normal : 1;
  const affectsTravel = delay >= 3 || ratio <= 0.75;
  const severity: TrafficSeverity = delay >= 10 || ratio <= 0.5 ? "alert" : affectsTravel ? "warn" : "info";
  const route = text(row.RouteName) ?? text(row.Location);
  const summary = [
    delay ? `${Math.round(delay)} min delay` : "",
    current != null ? `${Math.round(current)} mph` : "",
    normal != null ? `usually ${Math.round(normal)} mph` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return makeEvent({
    id: `ohgo-delay:${text(row.Id) ?? text(row.ID) ?? `${point.lat},${point.lon}`}`,
    title: text(row.Description) || joinWords(["Delay on", route]) || "Travel delay",
    kind: "delay",
    severity,
    affectsTravel,
    summary: summary || undefined,
    road: route,
    direction: text(row.Direction),
    lat: point.lat,
    lon: point.lon,
    detailUrl: "https://ohgo.com/",
    feedName: FEED_NAME.ohgo,
  });
}

function parseChart(body: unknown, lat: number, lon: number): ParseResult {
  const rows = namedRows(body, ["data", "Data"]);
  if (!rows) return unreadable();
  const events: TrafficEvent[] = [];
  for (const row of rows) {
    if (row.closed === true) continue;
    const closureFeed = text(row.closureStartDate) !== undefined || text(row.lanesClosed) !== undefined || text(row.planned) !== undefined;
    const event = closureFeed ? chartClosure(row, lat, lon) : chartEvent(row, lat, lon);
    if (event) events.push(event);
  }
  return { events, routineOmitted: 0, unreadable: false };
}

function chartEvent(row: Record<string, unknown>, lat: number, lon: number): TrafficEvent | null {
  const point = inCircle(lat, lon, [latLonFields(row)]);
  if (!point) return null;
  const type = finite(row.type);
  const impact = laneImpact(row.lanes, text(row.lanesStatus) ?? "");
  const trafficAlert = row.trafficAlert === true;
  const incidentType = (text(row.incidentType) ?? "").toLowerCase();
  if ((type === 249 || type === 254) && !trafficAlert && impact === "none") return null;
  if (incidentType.includes("off-road") && impact === "none" && !trafficAlert) return null;
  const hazard = /closure|crash|debris|disabled|weather|congestion|collision|injury/.test(incidentType);
  const affectsTravel =
    trafficAlert || impact !== "none" || type === 2 || type === 250 || type === 253 || type === 255 || hazard;
  const severity: TrafficSeverity =
    impact === "all" || incidentType.includes("weather closure") ? "alert" : affectsTravel ? "warn" : "info";
  const kind: TrafficKind =
    type === 250 ? "delay" : impact === "all" || incidentType.includes("closure") ? "closure" : type === 4 ? "roadwork" : "incident";
  return makeEvent({
    id: `chart:${text(row.id) ?? `${point.lat},${point.lon}`}`,
    title: text(row.description) || text(row.name) || "Maryland road event",
    kind,
    severity,
    affectsTravel,
    summary: [text(row.incidentType), text(row.lanesStatus), text(row.trafficAlertTextMsg)].filter(Boolean).join(" · ") || undefined,
    road: text(row.county),
    direction: text(row.direction),
    lat: point.lat,
    lon: point.lon,
    updatedAt: epoch(row.lastCachedDataUpdateTime) ?? epoch(row.startDateTime),
    detailUrl: "https://chart.maryland.gov/",
    feedName: FEED_NAME.chart,
  });
}

function chartClosure(row: Record<string, unknown>, lat: number, lon: number): TrafficEvent | null {
  const point = inCircle(lat, lon, [latLonFields(row)]);
  if (!point) return null;
  const impact = laneImpact(row.lanes, text(row.lanesClosed) ?? text(row.lanesStatus) ?? "");
  if (impact === "none") return null;
  return makeEvent({
    id: `chart-closure:${text(row.id) ?? `${point.lat},${point.lon}`}`,
    title: text(row.description) || text(row.name) || "Road closure",
    kind: "closure",
    severity: impact === "all" ? "alert" : "warn",
    affectsTravel: true,
    summary: text(row.lanesClosed) || text(row.lanesStatus) || text(row.reason),
    road: text(row.county),
    direction: text(row.direction),
    lat: point.lat,
    lon: point.lon,
    updatedAt: epoch(row.lastCachedDataUpdateTime) ?? epoch(row.startDateTime),
    detailUrl: "https://chart.maryland.gov/",
    feedName: FEED_NAME.chart,
  });
}

function laneImpact(lanes: unknown, statusText: string): "none" | "ramp" | "lane" | "all" {
  const list = Array.isArray(lanes) ? lanes : [];
  let traffic = 0;
  let trafficClosed = 0;
  let rampClosed = false;
  for (const lane of list) {
    const row = record(lane);
    if (!row) continue;
    const status = (text(row.laneStatus) ?? "").toLowerCase();
    const description = (text(row.laneDescription) ?? "").toLowerCase();
    const type = `${text(row.laneType) ?? ""} ${description}`.toLowerCase();
    const closed = status === "closed";
    if (type.includes("ramp") && closed) rampClosed = true;
    const trafficLane =
      (type.includes("traffic") || /^l\d+/.test(description)) &&
      !type.includes("shoulder") &&
      !type.includes("ramp");
    if (trafficLane) {
      traffic += 1;
      if (closed) trafficClosed += 1;
    }
  }
  if (traffic > 0 && trafficClosed === traffic) return "all";
  if (trafficClosed > 0) return "lane";
  if (rampClosed) return "ramp";
  const prose = statusText.toLowerCase();
  if (prose.includes("all") && prose.includes("closed") && prose.includes("traffic")) return "all";
  if (prose.includes("closed") && prose.includes("traffic") && !prose.includes("shoulder only")) return "lane";
  if (prose.includes("ramp") && prose.includes("closed")) return "ramp";
  return "none";
}

function parseIowa(body: unknown, lat: number, lon: number): ParseResult {
  const features = featuresOf(body);
  if (!features) return unreadable();
  const events: TrafficEvent[] = [];
  let routineOmitted = 0;
  for (const feature of features) {
    const props = record(feature.properties) ?? {};
    if (text(props.ROAD_CONDITION) || text(props.HL_PAVEMENT_CONDITION)) {
      const condition = iowaCondition(feature, props, lat, lon);
      if (condition === "routine") routineOmitted += 1;
      else if (condition) events.push(condition);
      continue;
    }
    const event = iowaEvent(feature, props, lat, lon);
    if (event) events.push(event);
  }
  return { events, routineOmitted, unreadable: false };
}

function iowaEvent(
  feature: { geometry?: unknown },
  props: Record<string, unknown>,
  lat: number,
  lon: number,
): TrafficEvent | null {
  const style = (text(props.STYLE) ?? "").toLowerCase();
  if (style === "future_event") return null;
  const point = inCircle(lat, lon, geoPoints(feature.geometry));
  if (!point) return null;
  const route = text(props.Route) ?? text(props.ROUTE_NAME);
  const phrase = text(props.phrase) ?? text(props.headline);
  const affectsTravel = style === "closure" || style === "lane_closure" || style === "restriction" || style === "warning" || style === "roadwork";
  const severity: TrafficSeverity = style === "closure" ? "alert" : affectsTravel ? "warn" : "info";
  const kind: TrafficKind =
    style === "closure" || style === "lane_closure" ? "closure" : style === "roadwork" ? "roadwork" : "incident";
  const link = text(props.linktxt);
  return makeEvent({
    id: `iowa:${text(props.ID) ?? text(props.OBJECTID) ?? `${point.lat},${point.lon}`}`,
    title: text(props.headline) || joinWords([phrase, route]) || "Iowa road event",
    kind,
    severity,
    affectsTravel,
    summary: [phrase, text(props.msg0)].filter(Boolean).join(" · ") || undefined,
    road: route,
    lat: point.lat,
    lon: point.lon,
    updatedAt: [text(props.UpdateDate), text(props.UpdateTime)].filter(Boolean).join(" ") || text(props.gisupdated),
    detailUrl: link && /^https?:\/\//i.test(link) ? link : "https://511ia.org/",
    feedName: FEED_NAME.iowa,
  });
}

function iowaCondition(
  feature: { geometry?: unknown },
  props: Record<string, unknown>,
  lat: number,
  lon: number,
): TrafficEvent | "routine" | null {
  const condition = text(props.ROAD_CONDITION) ?? text(props.HL_PAVEMENT_CONDITION) ?? "";
  const rank = surfaceRank(condition);
  const primary = latLonFields({
    lat: props.PRIMARY_LATITUDE,
    lon: props.PRIMARY_LONGITUDE,
  });
  const point = inCircle(lat, lon, [primary, ...geoPoints(feature.geometry)]);
  if (!point) return null;
  if (rank === "routine") return "routine";
  return makeEvent({
    id: `iowa-road:${text(props.SEGMENT_ID) ?? text(props.OBJECTID) ?? `${point.lat},${point.lon}`}`,
    title: `${condition} · ${text(props.ROUTE_NAME) ?? text(props.NAMEID) ?? "road"}`,
    kind: "condition",
    severity: rank,
    affectsTravel: true,
    summary: text(props.LONG_NAME),
    road: text(props.ROUTE_NAME) ?? text(props.NAMEID),
    lat: point.lat,
    lon: point.lon,
    updatedAt: epoch(props.CARS_MSG_UPDATE_DATE),
    detailUrl: "https://511ia.org/",
    feedName: FEED_NAME.iowa,
  });
}

function surfaceRank(condition: string): "routine" | TrafficSeverity {
  const value = condition.toLowerCase();
  if (!value || /seasonal|normal|clear|dry|bare|wet|damp/.test(value)) return "routine";
  if (/impassable|closed/.test(value)) return "alert";
  return "warn";
}

function parseOpen511(body: unknown, lat: number, lon: number): ParseResult {
  const root = record(body);
  const events = root && Array.isArray(root.events) ? root.events : null;
  if (!events) return unreadable();
  const out: TrafficEvent[] = [];
  for (const item of events) {
    const row = record(item);
    if (!row) continue;
    const event = open511Event(row, lat, lon);
    if (event) out.push(event);
  }
  return { events: out, routineOmitted: 0, unreadable: false };
}

function open511Event(row: Record<string, unknown>, lat: number, lon: number): TrafficEvent | null {
  const geography = record(row.geography);
  const point = inCircle(lat, lon, geoPoints(geography));
  if (!point) return null;
  const eventType = (text(row.event_type) ?? "").toUpperCase();
  const severityName = (text(row.severity) ?? "").toUpperCase();
  const roads = Array.isArray(row.roads) ? row.roads : [];
  let impact: "none" | "partial" | "closed" = "none";
  const roadNames: string[] = [];
  let direction: string | undefined;
  for (const road of roads) {
    const item = record(road);
    if (!item) continue;
    if (!roadNames.length) direction = text(item.direction);
    const name = text(item.name);
    if (name) roadNames.push(name);
    impact = worseImpact(impact, roadStateImpact(text(item.state) ?? ""));
  }
  const description = text(row.description);
  const headline = text(row.headline);
  const weather = eventType === "WEATHER_CONDITION" || eventType === "ROAD_CONDITION";
  const incident = eventType === "INCIDENT" || eventType.includes("CLOSURE");
  const affectsTravel =
    impact !== "none" ||
    severityName === "MAJOR" ||
    severityName === "MODERATE" ||
    incident ||
    (weather && severityName !== "MINOR");
  const severity: TrafficSeverity =
    impact === "closed" || (severityName === "MAJOR" && (incident || impact !== "none"))
      ? "alert"
      : affectsTravel
        ? "warn"
        : "info";
  const kind: TrafficKind =
    impact === "closed" || eventType.includes("CLOSURE")
      ? "closure"
      : weather
        ? "condition"
        : eventType === "CONSTRUCTION"
          ? "roadwork"
          : "incident";
  return makeEvent({
    id: `open511:${text(row.id) ?? `${point.lat},${point.lon}`}`,
    title: headline && description ? `${headline}: ${clip(description, 140)}` : description || headline || "Road event",
    kind,
    severity,
    affectsTravel,
    summary: clip(description, 500),
    road: roadNames.join(", ") || undefined,
    direction,
    lat: point.lat,
    lon: point.lon,
    updatedAt: text(row.updated) ?? text(row.created),
    detailUrl: text(row.url),
    feedName: FEED_NAME.open511,
  });
}

function roadStateImpact(state: string): "none" | "partial" | "closed" {
  const value = state.toUpperCase();
  if (!value || value === "ALL_LANES_OPEN" || value === "UNKNOWN") return "none";
  if (value.includes("SHOULDER") && !value.includes("LANE")) return "none";
  if (value === "CLOSED" || value.includes("ALL_LANES_CLOSED")) return "closed";
  if (value.includes("CLOSED") || value.includes("ALTERNATING")) return "partial";
  return "none";
}

function worseImpact(
  current: "none" | "partial" | "closed",
  next: "none" | "partial" | "closed",
): "none" | "partial" | "closed" {
  const rank = { none: 0, partial: 1, closed: 2 };
  return rank[next] > rank[current] ? next : current;
}

function parseCompass(xml: string, lat: number, lon: number): ParseResult {
  if (!xml.includes("<incidentData") && !xml.includes("<status")) return unreadable();
  const events: TrafficEvent[] = [];
  const chunks = xml.split(/<incident\b/i).slice(1);
  for (const chunk of chunks) {
    const event = compassEvent(chunk, lat, lon);
    if (event) events.push(event);
  }
  return { events, routineOmitted: 0, unreadable: false };
}

function compassEvent(chunk: string, lat: number, lon: number): TrafficEvent | null {
  const body = chunk.split(/<\/incident>/i)[0] ?? chunk;
  const status = (xmlText(body, "status") ?? "").toLowerCase();
  if (/cleared|cancel|expired/.test(status)) return null;
  const point = inCircle(lat, lon, [compassPoint(xmlText(body, "lat"), xmlText(body, "lon"))]);
  if (!point) return null;
  const description = xmlText(body, "desc") ?? "Road incident";
  const severityName = (xmlText(body, "severity") ?? "").toLowerCase();
  const lanes = /<isBlocked>\s*true\s*<\/isBlocked>/i.test(body) || /closed/i.test(xmlText(body, "affectedLanesDescription") ?? "");
  const closedRoad = /bridge closed|road closed|all lanes|closed due/i.test(description);
  const affectsTravel = lanes || closedRoad || /delay/i.test(description) || severityName === "high" || severityName === "medium";
  const severity: TrafficSeverity =
    closedRoad || severityName === "high" || severityName === "major" ? "alert" : affectsTravel ? "warn" : "info";
  const idMatch = body.match(/\bid="([^"]+)"/i);
  const roadway = xmlText(body, "roadway");
  return makeEvent({
    id: `compass:${idMatch?.[1] ?? `${point.lat},${point.lon}`}`,
    title: description,
    kind: closedRoad ? "closure" : "incident",
    severity,
    affectsTravel,
    summary: xmlText(body, "affectedLanesDescription"),
    road: roadway,
    direction: xmlText(body, "direction"),
    lat: point.lat,
    lon: point.lon,
    updatedAt: xmlText(body, "lastUpdatedTimestamp") ?? xmlText(body, "createdTimestamp"),
    detailUrl: "https://newengland511.org/",
    feedName: FEED_NAME.compass,
  });
}

function compassPoint(latRaw: string | undefined, lonRaw: string | undefined): { lat: number; lon: number } | null {
  let lat = finite(latRaw);
  let lon = finite(lonRaw);
  if (lat == null || lon == null) return null;
  if (Math.abs(lat) > 90) lat /= 1_000_000;
  if (Math.abs(lon) > 180) lon /= 1_000_000;
  if (!inWorld(lat, lon)) return null;
  return { lat, lon };
}

function xmlText(block: string, tag: string): string | undefined {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  const value = match?.[1]?.replace(/<[^>]+>/g, "").trim();
  return value || undefined;
}

function inCircle(
  lat: number,
  lon: number,
  points: Array<{ lat: number; lon: number } | null | undefined>,
): { lat: number; lon: number } | null {
  let best: { lat: number; lon: number } | null = null;
  let bestMiles = Infinity;
  for (const point of points) {
    if (!point || !inWorld(point.lat, point.lon)) continue;
    const miles = milesBetween(lat, lon, point.lat, point.lon);
    if (miles <= activeRadius && miles < bestMiles) {
      best = point;
      bestMiles = miles;
    }
  }
  return best;
}

function makeEvent(event: TrafficEvent): TrafficEvent {
  return {
    ...event,
    title: clip(event.title, 220) || "Road event",
    summary: clip(event.summary, 500),
  };
}

function pathPoints(value: unknown): Array<{ lat: number; lon: number } | null> {
  const row = record(value);
  if (!row) return [];
  const points: Array<{ lat: number; lon: number } | null> = [];
  for (const key of ["ClosureStartLocation", "ClosureEndLocation"]) {
    points.push(lonLatArray(row[key]));
  }
  if (Array.isArray(row.Polyline)) {
    for (const pair of row.Polyline) points.push(lonLatArray(pair));
  }
  return points;
}

function lonLatArray(value: unknown): { lat: number; lon: number } | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const lon = finite(value[0]);
  const lat = finite(value[1]);
  if (lat == null || lon == null || !inWorld(lat, lon)) return null;
  return { lat, lon };
}

function geoPoints(geometry: unknown): Array<{ lat: number; lon: number }> {
  const row = record(geometry);
  if (!row || !Array.isArray(row.coordinates)) return [];
  const type = text(row.type);
  if (type === "Point") {
    const point = lonLatArray(row.coordinates);
    return point ? [point] : [];
  }
  if (type === "LineString" || type === "MultiPoint") {
    return row.coordinates.map(lonLatArray).filter((point): point is { lat: number; lon: number } => point != null);
  }
  if (type === "MultiLineString" || type === "Polygon") {
    const out: Array<{ lat: number; lon: number }> = [];
    for (const line of row.coordinates) {
      if (!Array.isArray(line)) continue;
      for (const pair of line) {
        const point = lonLatArray(pair);
        if (point) out.push(point);
      }
    }
    return out;
  }
  return [];
}

function featuresOf(body: unknown): Array<{ geometry?: unknown; properties?: unknown }> | null {
  const root = record(body);
  if (!root) return null;
  if (root.error) return null;
  if (!Array.isArray(root.features)) return null;
  return root.features.filter((item) => record(item) != null) as Array<{ geometry?: unknown; properties?: unknown }>;
}

function namedRows(body: unknown, keys: string[]): Array<Record<string, unknown>> | null {
  if (Array.isArray(body)) return body.map(record).filter((row): row is Record<string, unknown> => row != null);
  const root = record(body);
  if (!root) return null;
  if (root.error || root.Error) return null;
  for (const key of keys) {
    if (Array.isArray(root[key])) {
      return root[key].map(record).filter((row): row is Record<string, unknown> => row != null);
    }
  }
  return null;
}

function latLonFields(row: Record<string, unknown>): { lat: number; lon: number } | null {
  const lat = finite(row.lat ?? row.Lat ?? row.Latitude ?? row.latitude);
  const lon = finite(row.lon ?? row.Lon ?? row.Longitude ?? row.longitude);
  if (lat == null || lon == null || !inWorld(lat, lon)) return null;
  return { lat, lon };
}

function latLonPair(value: unknown): { lat: number; lon: number } | null {
  const raw = text(value);
  if (!raw) return null;
  const [latText, lonText] = raw.split(",");
  const lat = finite(latText);
  const lon = finite(lonText);
  if (lat == null || lon == null || !inWorld(lat, lon)) return null;
  return { lat, lon };
}

function midpoint(
  a: { lat: number; lon: number } | null,
  b: { lat: number; lon: number } | null,
): { lat: number; lon: number } | null {
  if (!a || !b) return null;
  return { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
}

function epoch(value: unknown): string | undefined {
  const n = finite(value);
  if (n == null) return undefined;
  const ms = n > 10_000_000_000 ? n : n * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function unreadable(): ParseResult {
  return { events: [], routineOmitted: 0, unreadable: true };
}

function hasSecret(...values: Array<string | undefined>): boolean {
  return values.every((value) => Boolean(value?.trim()));
}

function joinWords(parts: Array<string | undefined>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function clip(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const textValue = value.replace(/\s+/g, " ").trim();
  if (!textValue) return undefined;
  return textValue.length > max ? `${textValue.slice(0, max - 1)}…` : textValue;
}

/** Docs use PascalCase. The live event service returns the same names in camelCase. */
function pd(row: Record<string, unknown>, name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  const target = name.toLowerCase();
  for (const key of Object.keys(row)) {
    if (key.toLowerCase() === target) return row[key];
  }
  return undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function finite(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function inWorld(lat: number, lon: number): boolean {
  return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function iowaQuery(bounds: TrafficBounds): string {
  const params = new URLSearchParams({
    where: "1=1",
    outFields: "*",
    returnGeometry: "true",
    f: "geojson",
    outSR: "4326",
    inSR: "4326",
    geometry: `${bounds.west},${bounds.south},${bounds.east},${bounds.north}`,
    geometryType: "esriGeometryEnvelope",
    spatialRel: "esriSpatialRelIntersects",
    resultRecordCount: "2000",
  });
  return params.toString();
}

async function readJson(
  get: (url: string, init?: RequestInit) => Promise<Response>,
  url: string,
  init?: RequestInit,
): Promise<FeedBody> {
  try {
    const response = await get(url, init);
    if (response.status === 401 || response.status === 403) {
      if (response.headers.get("x-cc-auth") === "missing") return { error: "needs-credentials" };
      return { error: "refused the saved credentials." };
    }
    if (!response.ok) return { error: "did not respond." };
    const raw = await response.text();
    try {
      return { json: JSON.parse(raw) as unknown };
    } catch {
      return { error: "returned data this app could not read." };
    }
  } catch {
    return { error: "did not respond." };
  }
}

async function readText(
  get: (url: string, init?: RequestInit) => Promise<Response>,
  url: string,
): Promise<FeedBody> {
  try {
    const response = await get(url);
    if (!response.ok) return { error: "did not respond." };
    return { text: await response.text() };
  } catch {
    return { error: "did not respond." };
  }
}

const CAMERA_PAGE = 100;
const CAMERA_CACHE_MS = 15 * 60 * 1000;
let cameraCache: { at: number; records: unknown[] } | null = null;

function cameraPageUrl(start: number): string {
  const query = {
    columns: [
      { data: null, name: "" },
      { name: "sortOrder", s: true },
      { name: "dotDistrict", s: true },
      { name: "county", s: true },
      { name: "roadway", s: true },
      { name: "turnpikeOnly" },
      { name: "location" },
      { name: "cameraName" },
      { name: "district" },
      { data: 9, name: "" },
    ],
    order: [{ column: 1, dir: "asc" }],
    start,
    length: CAMERA_PAGE,
    search: { value: "" },
  };
  const params = new URLSearchParams({ query: JSON.stringify(query), lang: "en-US" });
  return `/proxy/511pa/List/GetData/Cameras?${params.toString()}`;
}

export async function loadPenndotCameraRecords(
  get: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<FeedBody> {
  if (cameraCache && Date.now() - cameraCache.at < CAMERA_CACHE_MS) {
    return { json: { data: cameraCache.records } };
  }
  const headers = { "x-requested-with": "XMLHttpRequest" };
  const first = await readJson(get, cameraPageUrl(0), { headers });
  if (first.error && first.json === undefined) return first;
  const root = record(first.json);
  if (!root || !Array.isArray(root.data)) return { error: "returned data this app could not read." };
  const rows = root.data;
  const total = finite(root.recordsTotal) ?? rows.length;
  const records = [...rows];
  const starts: number[] = [];
  for (let start = CAMERA_PAGE; start < total && start < 2000; start += CAMERA_PAGE) starts.push(start);
  for (let index = 0; index < starts.length; index += 4) {
    const pages = await Promise.all(
      starts.slice(index, index + 4).map((start) => readJson(get, cameraPageUrl(start), { headers })),
    );
    for (const page of pages) {
      const data = record(page.json);
      if (data && Array.isArray(data.data)) records.push(...data.data);
    }
  }
  cameraCache = { at: Date.now(), records };
  return { json: { data: records } };
}

function savedPenndotHeaders(user: string, pass: string): Record<string, string> | undefined {
  if (user && pass) return { authorization: basicAuth(user, pass) };
  return undefined;
}

/**
 * On the Pi, try the server env account first and leave the saved password in the browser.
 * If the server has no account, retry with the username and password saved on the panel.
 */
async function loadPenndotEvents(
  get: (url: string, init?: RequestInit) => Promise<Response>,
  user: string,
  pass: string,
  serverAuth: boolean,
): Promise<Pick<TrafficBodies, "penndotEvents" | "penndotPlanned" | "penndotWinter">> {
  const saved = savedPenndotHeaders(user, pass);
  if (!serverAuth) return loadPenndotEventBodies(get, saved);
  const fromServer = await loadPenndotEventBodies(get);
  if (penndotAuthMissing(fromServer) && saved) return loadPenndotEventBodies(get, saved);
  return fromServer;
}

function storePenndotEvents(
  bodies: TrafficBodies,
  loaded: Pick<TrafficBodies, "penndotEvents" | "penndotPlanned" | "penndotWinter">,
): boolean {
  if (penndotAuthMissing(loaded)) return false;
  bodies.penndotEvents = loaded.penndotEvents;
  bodies.penndotPlanned = loaded.penndotPlanned;
  bodies.penndotWinter = loaded.penndotWinter;
  return true;
}

const PENNDOT_EVENT_CACHE_MS = 20_000;
let penndotEventCache: { at: number; key: string; bodies: Pick<TrafficBodies, "penndotEvents" | "penndotPlanned" | "penndotWinter"> } | null = null;

/** Tests start from an empty cache so one mock does not answer the next. */
export function clearPenndotEventCache(): void {
  penndotEventCache = null;
}

function penndotAuthKey(headers?: Record<string, string>): string {
  const auth = headers?.authorization ?? "";
  let hash = 2166136261;
  for (let i = 0; i < auth.length; i += 1) {
    hash ^= auth.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String(hash >>> 0);
}

async function loadPenndotEventBodies(
  get: (url: string, init?: RequestInit) => Promise<Response>,
  headers?: Record<string, string>,
): Promise<Pick<TrafficBodies, "penndotEvents" | "penndotPlanned" | "penndotWinter">> {
  const key = penndotAuthKey(headers);
  if (penndotEventCache && penndotEventCache.key === key && Date.now() - penndotEventCache.at < PENNDOT_EVENT_CACHE_MS) {
    return penndotEventCache.bodies;
  }
  const init = headers ? { headers } : undefined;
  const [penndotEvents, penndotPlanned, penndotWinter] = await Promise.all([
    readJson(get, "/proxy/penndot/liveEvents", init),
    readJson(get, "/proxy/penndot/plannedEvents", init),
    readJson(get, "/proxy/penndot/winterConditions", init),
  ]);
  const bodies = { penndotEvents, penndotPlanned, penndotWinter };
  const failed = [penndotEvents, penndotPlanned, penndotWinter].every((body) => body.json === undefined && body.text === undefined);
  if (!failed) penndotEventCache = { at: Date.now(), key, bodies };
  return bodies;
}

function penndotAuthMissing(
  loaded: Pick<TrafficBodies, "penndotEvents" | "penndotPlanned" | "penndotWinter">,
): boolean {
  return (
    loaded.penndotEvents?.error === "needs-credentials" &&
    loaded.penndotPlanned?.error === "needs-credentials" &&
    loaded.penndotWinter?.error === "needs-credentials"
  );
}

function basicAuth(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}
