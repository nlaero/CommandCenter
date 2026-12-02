import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useAlerts } from "../lib/alerts";
import { trafficEventsToBoardAlerts } from "../lib/boardAlerts";
import { fetchSourcePayload } from "../lib/api";
import { readCoords } from "../lib/location";
import {
  activeTrafficEvents,
  arrivingCameraAlert,
  project,
  TRAFFIC_STILL_REFRESH_MS,
  trafficRadius,
  unproject,
  zoomToFit,
  type CameraAlertWatch,
} from "../lib/traffic";
import {
  FLOW_COLORS,
  FLOW_REFRESH_MS,
  fetchTrafficFlow,
  flowSpeedColor,
  flowStrokeWidth,
  roadsFromFlow,
  type FlowSegment,
  type FlowStatus,
} from "../lib/tomtomFlow";
import type { SourceConfig, SourcePayload, TrafficBounds, TrafficCamera, TrafficEvent, TrafficKind } from "../types";
import { TrafficStill } from "./TrafficStill";

type Props = {
  sourceId: string;
  source: SourceConfig;
  /** Bumped when Settings saves this source — forces an immediate refetch. */
  configRevision?: number;
};

type View = { lat: number; lon: number; zoom: number };

const TILE = 256;

const ESRI_BASE =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile";
const ESRI_LABELS =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile";

function esriTile(layer: string, z: number, x: number, y: number): string {
  return `${layer}/${z}/${y}/${x}`;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function parseRefreshMs(refresh?: string): number {
  if (!refresh) return 2 * 60_000;
  const match = refresh.trim().match(/^(\d+)\s*([smh])$/i);
  if (!match) return 2 * 60_000;
  const n = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "s") return Math.max(30_000, n * 1000);
  if (unit === "m") return Math.max(60_000, n * 60_000);
  return Math.max(60_000, n * 60 * 60_000);
}

function formatWhen(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function stripInactiveTraffic(payload: SourcePayload | null): SourcePayload | null {
  if (!payload?.traffic) return payload;
  const events = activeTrafficEvents(payload.traffic.events);
  if (events.length === payload.traffic.events.length) return payload;
  return { ...payload, traffic: { ...payload.traffic, events } };
}

function mergeTrafficPayload(prev: SourcePayload | null, next: SourcePayload, preserveCameras: boolean): SourcePayload {
  if (!next.traffic) return next;
  const events = activeTrafficEvents(next.traffic.events);
  let traffic = { ...next.traffic, events };
  if (preserveCameras && traffic.cameras.length === 0 && prev?.traffic && prev.traffic.cameras.length > 0) {
    traffic = {
      ...traffic,
      cameras: prev.traffic.cameras,
      camerasOmitted: prev.traffic.camerasOmitted,
    };
  }
  return { ...next, traffic };
}

function severityClass(severity: TrafficEvent["severity"]): string {
  if (severity === "alert") return "sev-alert";
  if (severity === "warn") return "sev-warn";
  return "sev-info";
}

type FlowView = {
  place: string;
  status: FlowStatus;
  detail?: string;
  segments: FlowSegment[];
};

function kindLabel(kind: TrafficKind): string {
  if (kind === "closure") return "closed";
  if (kind === "roadwork") return "work";
  if (kind === "condition") return "road";
  if (kind === "delay") return "delay";
  return "incident";
}

export function TrafficPanel({ sourceId, source, configRevision = 0 }: Props) {
  const showCameras = source.type !== "traffic.penndot";
  const [payload, setPayload] = useState<SourcePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [camera, setCamera] = useState<View | null>(null);
  const [listMode, setListMode] = useState<"roads" | "cameras">("roads");
  const [openCameraId, setOpenCameraId] = useState<string | null>(null);
  const [pictureStamp, setPictureStamp] = useState(() => Date.now());
  const alertWatch = useRef<CameraAlertWatch>({ primed: false, seen: new Set() });
  const listRef = useRef<HTMLDivElement>(null);
  const loadGen = useRef(0);
  const [asOf, setAsOf] = useState(() => Date.now());
  const { publishSourceAlerts, clearSourceAlerts } = useAlerts();
  const place = readCoords(source.params);
  const radiusMi = trafficRadius(source.params.radiusMi);
  const flowPlace = place ? `${place.lat.toFixed(3)},${place.lon.toFixed(3)},${radiusMi}` : "";
  const [flow, setFlow] = useState<FlowView>({ place: "", status: "live", segments: [] });

  const traffic = payload?.traffic;
  const events = useMemo(() => activeTrafficEvents(traffic?.events ?? [], asOf), [traffic, asOf]);
  const cameras = traffic?.cameras ?? [];
  const selected = events.find((event) => event.id === selectedId) ?? null;
  const openCamera = cameras.find((item) => item.id === openCameraId) ?? null;
  const placeKey = traffic ? `${traffic.lat.toFixed(4)},${traffic.lon.toFixed(4)},${traffic.radiusMi}` : "";

  useEffect(() => {
    setCamera(null);
    setSelectedId(null);
    setOpenCameraId(null);
    alertWatch.current = { primed: false, seen: new Set() };
  }, [placeKey]);

  useEffect(() => {
    if (!openCameraId) return;
    const timer = window.setInterval(() => setPictureStamp(Date.now()), TRAFFIC_STILL_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [openCameraId]);

  useEffect(() => {
    if (!showCameras || !traffic) return;
    const hit = arrivingCameraAlert(alertWatch.current, traffic.events, traffic.cameras);
    if (!hit) return;
    setListMode("roads");
    setSelectedId(hit.event.id);
    setOpenCameraId(hit.camera.id);
  }, [showCameras, traffic]);

  useEffect(() => {
    if (!selectedId || listMode !== "roads") return;
    listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [selectedId, listMode]);

  useEffect(() => {
    const timer = window.setInterval(() => setAsOf(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!payload?.traffic) return;
    publishSourceAlerts(
      sourceId,
      trafficEventsToBoardAlerts({
        sourceId,
        sourceType: source.type,
        sourceLabel: payload.traffic.label || (source.type === "traffic.penndot" ? "PennDOT events" : "Traffic"),
        events,
      }),
    );
    // The filtered event list is the alerts source. A slow refresh must not keep the previous set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId, source.type, payload, events]);

  useEffect(() => {
    let cancelled = false;

    async function load(isPoll: boolean) {
      const gen = ++loadGen.current;
      try {
        if (!isPoll) setLoading(true);
        setAsOf(Date.now());
        setPayload((prev) => stripInactiveTraffic(prev));
        const eventsFirst = await fetchSourcePayload(sourceId, source, { trafficPart: "events" });
        if (cancelled || gen !== loadGen.current) return;
        setPayload((prev) => mergeTrafficPayload(prev, eventsFirst, true));
        setError(null);
        if (source.type === "traffic.penndot") return;
        const full = await fetchSourcePayload(sourceId, source, { trafficPart: "all" });
        if (cancelled || gen !== loadGen.current) return;
        setPayload((prev) => mergeTrafficPayload(prev, full, false));
        setError(null);
      } catch (err) {
        if (!cancelled && gen === loadGen.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled && gen === loadGen.current) setLoading(false);
      }
    }

    void load(false);
    const timer = window.setInterval(() => void load(true), parseRefreshMs(source.refresh));
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      clearSourceAlerts(sourceId);
    };
    // Settings save remounts the panel and bumps configRevision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId, source.refresh, source.type, JSON.stringify(source.params), configRevision]);

  useEffect(() => {
    if (!place) {
      setFlow({
        place: "",
        status: "error",
        detail: "Confirm a location before traffic flow can load.",
        segments: [],
      });
      return;
    }
    const here = flowPlace;
    const lat = place.lat;
    const lon = place.lon;
    let cancelled = false;
    setFlow((prev) => (prev.place === here ? prev : { place: here, status: "live", segments: [] }));

    async function loadFlow() {
      const body = await fetchTrafficFlow({ lat, lon, radiusMi });
      if (cancelled) return;
      const decoded = roadsFromFlow(body, lat, lon, radiusMi);
      setFlow((prev) => {
        const samePlace = prev.place === here;
        const keep = body.status !== "needs-key" && samePlace ? prev.segments : [];
        return {
          place: here,
          status: body.status,
          detail: body.detail,
          segments: decoded.length ? decoded : keep,
        };
      });
    }

    void loadFlow();
    const timer = window.setInterval(() => void loadFlow(), FLOW_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // The place key is the confirmed point and the saved distance. Pan and zoom do not refresh flow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowPlace, radiusMi, configRevision]);

  const travelCount = events.filter((event) => event.affectsTravel).length;
  const partials = (traffic?.feeds ?? []).filter((feed) => feed.status === "live" && feed.detail);

  return (
    <div className="traffic-panel">
      <div className="incident-toolbar">
        <span className="incident-live">
          <span className="live-dot" aria-hidden />
          Region
        </span>
        <span className="incident-meta">
          {loading && !payload ? "Loading…" : null}
          {traffic
            ? `${traffic.label ? `${traffic.label} · ` : ""}${traffic.radiusMi} mi · ${
                showCameras
                  ? `${events.length} roads · ${cameras.length} cameras`
                  : `${events.length} events`
              } · ${travelCount} affecting travel`
            : null}
          {payload ? ` · ${formatWhen(payload.fetchedAt)}` : null}
        </span>
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      <div className="traffic-layout">
        <div
          ref={listRef}
          className="incident-feed"
          role="list"
          aria-label={listMode === "cameras" ? "PennDOT cameras" : "Road incidents and conditions"}
        >
          {showCameras ? (
            <div className="traffic-switch" role="group" aria-label="Traffic list">
              <button
                type="button"
                className={`btn btn-ghost${listMode === "roads" ? " active" : ""}`}
                onClick={() => setListMode("roads")}
              >
                Roads
              </button>
              <button
                type="button"
                className={`btn btn-ghost${listMode === "cameras" ? " active" : ""}`}
                onClick={() => setListMode("cameras")}
              >
                Cameras{cameras.length ? ` ${cameras.length}` : ""}
              </button>
            </div>
          ) : null}
          {listMode === "cameras"
            ? cameras.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  className={`incident-alert traffic-row${openCameraId === item.id ? " is-active" : ""}`}
                  onClick={() => {
                    setOpenCameraId(item.id);
                    setSelectedId(null);
                  }}
                >
                  <span className="traffic-kind">cam</span>
                  <span className="quake-row-copy">
                    <span className="incident-alert-title">{item.name}</span>
                    <span className="traffic-road">
                      {[item.road, item.county, `${item.miles} mi`].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </button>
              ))
            : null}
          {listMode === "cameras" && !loading && cameras.length === 0 ? (
            <p className="incident-empty">No PennDOT cameras are inside this distance.</p>
          ) : null}
          {listMode === "roads"
            ? events.map((event) => {
            const active = selectedId === event.id;
            return (
              <button
                key={event.id}
                type="button"
                role="listitem"
                className={`incident-alert traffic-row ${severityClass(event.severity)}${active ? " is-active" : ""}`}
                onClick={() => {
                  setSelectedId(event.id);
                  setOpenCameraId(null);
                }}
              >
                <span className={`traffic-kind ${severityClass(event.severity)}`}>{kindLabel(event.kind)}</span>
                <span className="quake-row-copy">
                  <span className="incident-alert-top">
                    <span className="incident-sev">
                      {event.feedName}
                      {event.affectsTravel ? " · travel" : ""}
                    </span>
                    <span className="incident-when">{formatWhen(event.updatedAt)}</span>
                  </span>
                  <span className="incident-alert-title">{event.title}</span>
                  {event.road || event.direction ? (
                    <span className="traffic-road">
                      {[event.road, event.direction].filter(Boolean).join(" · ")}
                    </span>
                  ) : null}
                  {active && event.summary ? <span className="traffic-summary">{event.summary}</span> : null}
                  {active && event.detailUrl ? (
                    <a
                      className="incident-link"
                      href={event.detailUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(click) => click.stopPropagation()}
                    >
                      Open source
                    </a>
                  ) : null}
                </span>
              </button>
            );
          })
            : null}
          {listMode === "roads" && !loading && traffic && events.length === 0 ? (
            <p className="incident-empty">
              {traffic.feeds.some((feed) => feed.status === "live")
                ? "Nothing in this region is slowing travel right now."
                : traffic.feeds.some((feed) => feed.status === "needs-credentials")
                  ? "Incidents appear here once the free feed credentials are saved."
                  : "No live incidents for this region."}
            </p>
          ) : null}
        </div>

        <div className="quake-map-wrap traffic-map-wrap">
          {traffic ? (
            <TrafficMap
              bounds={traffic.bounds}
              radiusMi={traffic.radiusMi}
              flow={flow}
              home={{ lat: traffic.lat, lon: traffic.lon, label: traffic.label }}
              events={listMode === "roads" ? events : []}
              cameras={showCameras ? cameras : []}
              selectedId={selected?.id ?? null}
              openCamera={openCamera}
              pictureStamp={pictureStamp}
              camera={camera}
              onCamera={setCamera}
              onSelect={(id) => {
                setSelectedId(id);
                setOpenCameraId(null);
                setListMode("roads");
              }}
              onOpenCamera={(id) => {
                setOpenCameraId(id);
                setSelectedId(null);
                setListMode("cameras");
              }}
              onCloseCamera={() => setOpenCameraId(null)}
            />
          ) : (
            <div className="quake-map" aria-label="Traffic map">
              <FlowFoot flow={flow} />
            </div>
          )}
        </div>
      </div>

      {partials.map((feed) => (
        <p key={feed.id} className="traffic-partial">
          {feed.detail}
        </p>
      ))}

      {payload ? (
        <footer className="traffic-foot">
          {payload.attribution}
          {payload.note ? ` · ${payload.note}` : null}
        </footer>
      ) : null}
    </div>
  );
}

function TrafficMap({
  bounds,
  radiusMi,
  flow,
  home,
  events,
  cameras,
  selectedId,
  openCamera,
  pictureStamp,
  camera,
  onCamera,
  onSelect,
  onOpenCamera,
  onCloseCamera,
}: {
  bounds: TrafficBounds;
  radiusMi: number;
  flow: FlowView;
  home: { lat: number; lon: number; label?: string };
  events: TrafficEvent[];
  cameras: TrafficCamera[];
  selectedId: string | null;
  openCamera: TrafficCamera | null;
  pictureStamp: number;
  camera: View | null;
  onCamera: (view: View | null) => void;
  onSelect: (id: string) => void;
  onOpenCamera: (id: string) => void;
  onCloseCamera: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 360, h: 280 });
  const drag = useRef<{ x: number; y: number; lat: number; lon: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) setSize({ w: rect.width, h: rect.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const fitted = zoomToFit(bounds, size.w, size.h);
  const view = camera ?? fitted;
  const zoom = view.zoom;
  const centerPx = project(view.lat, view.lon, zoom);
  const left = centerPx.x - size.w / 2;
  const top = centerPx.y - size.h / 2;
  const n = 2 ** zoom;
  const x0 = Math.floor(left / TILE) - 1;
  const x1 = Math.floor((left + size.w) / TILE) + 1;
  const y0 = Math.floor(top / TILE) - 1;
  const y1 = Math.floor((top + size.h) / TILE) + 1;
  const tiles: { key: string; x: number; y: number; left: number; top: number }[] = [];
  for (let y = y0; y <= y1; y += 1) {
    if (y < 0 || y >= n) continue;
    for (let x = x0; x <= x1; x += 1) {
      const wrapped = ((x % n) + n) % n;
      tiles.push({
        key: `${zoom}/${x}/${y}`,
        x: wrapped,
        y,
        left: x * TILE - left,
        top: y * TILE - top,
      });
    }
  }

  const homePx = project(home.lat, home.lon, zoom);
  const northPx = project(bounds.north, home.lon, zoom);
  const eastPx = project(home.lat, bounds.east, zoom);
  const ring = {
    cx: homePx.x - left,
    cy: homePx.y - top,
    rx: Math.abs(eastPx.x - homePx.x),
    ry: Math.abs(northPx.y - homePx.y),
  };

  function zoomBy(delta: number) {
    onCamera({ ...view, zoom: clamp(zoom + delta, 3, 12) });
  }

  return (
    <div
      ref={ref}
      className={`quake-map${dragging ? " is-dragging" : ""}`}
      aria-label={`Traffic map for the ${radiusMi}-mile radius`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, y: event.clientY, lat: view.lat, lon: view.lon };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (!start) return;
        const origin = project(start.lat, start.lon, zoom);
        const next = unproject(origin.x - (event.clientX - start.x), origin.y - (event.clientY - start.y), zoom);
        onCamera({ lat: next.lat, lon: next.lon, zoom });
      }}
      onPointerUp={() => {
        drag.current = null;
        setDragging(false);
      }}
      onPointerCancel={() => {
        drag.current = null;
        setDragging(false);
      }}
    >
      {tiles.map((tile) => (
        <Fragment key={tile.key}>
          <img
            className="quake-tile"
            alt=""
            draggable={false}
            src={esriTile(ESRI_BASE, zoom, tile.x, tile.y)}
            style={{ left: tile.left, top: tile.top }}
          />
          <img
            className="quake-tile quake-tile-labels"
            alt=""
            draggable={false}
            src={esriTile(ESRI_LABELS, zoom, tile.x, tile.y)}
            style={{ left: tile.left, top: tile.top }}
          />
        </Fragment>
      ))}
      <svg className="traffic-flow" aria-hidden>
        {flow.segments.map((segment, index) => {
          const d = segment.points
            .map((point, pointIndex) => {
              const px = project(point.lat, point.lon, zoom);
              return `${pointIndex === 0 ? "M" : "L"}${px.x - left} ${px.y - top}`;
            })
            .join(" ");
          return (
            <path
              key={`${index}-${segment.points.length}`}
              d={d}
              fill="none"
              stroke={flowSpeedColor(segment.level, segment.closed)}
              strokeWidth={flowStrokeWidth(segment.roadType)}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          );
        })}
      </svg>
      <svg className="traffic-ring" aria-hidden>
        <ellipse cx={ring.cx} cy={ring.cy} rx={ring.rx} ry={ring.ry} />
      </svg>
      <span
        className="traffic-home"
        style={{ left: ring.cx, top: ring.cy }}
        title={home.label || "Confirmed place"}
      />
      {events.map((event) => {
        const px = project(event.lat, event.lon, zoom);
        const x = px.x - left;
        const y = px.y - top;
        if (x < -24 || y < -24 || x > size.w + 24 || y > size.h + 24) return null;
        const focused = event.id === selectedId;
        return (
          <button
            key={event.id}
            type="button"
            className={`quake-marker ${severityClass(event.severity)}${focused ? " is-focus" : ""}`}
            style={{ left: x, top: y }}
            title={event.title}
            aria-label={event.title}
            onPointerDown={(pointer) => pointer.stopPropagation()}
            onClick={() => onSelect(event.id)}
          />
        );
      })}
      {cameras.map((item) => {
        const px = project(item.lat, item.lon, zoom);
        const x = px.x - left;
        const y = px.y - top;
        if (x < -24 || y < -24 || x > size.w + 24 || y > size.h + 24) return null;
        const focused = item.id === openCamera?.id;
        return (
          <button
            key={item.id}
            type="button"
            className={`traffic-cam${focused ? " is-open" : ""}`}
            style={{ left: x, top: y }}
            title={item.name}
            aria-label={`Open ${item.name}`}
            onPointerDown={(pointer) => pointer.stopPropagation()}
            onClick={() => onOpenCamera(item.id)}
          />
        );
      })}
      {openCamera ? (
        <CameraFrame key={openCamera.id} camera={openCamera} stamp={pictureStamp} onClose={onCloseCamera} />
      ) : null}
      <div className="quake-zoom" role="group" aria-label="Map zoom">
        <button
          type="button"
          className="btn btn-ghost"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => zoomBy(1)}
        >
          +
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => zoomBy(-1)}
        >
          −
        </button>
        <button
          type="button"
          className="btn btn-ghost traffic-region-btn"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => onCamera(null)}
        >
          Region
        </button>
      </div>
      <FlowFoot flow={flow} />
      <div className="quake-map-attrib">
        Esri, TomTom, Garmin, FAO, NOAA, USGS, © OpenStreetMap
        {flow.segments.length ? " · TomTom traffic flow" : ""} · z{zoom}
      </div>
    </div>
  );
}

function FlowFoot({ flow }: { flow: FlowView }) {
  if (!flow.detail && flow.segments.length === 0) return null;
  return (
    <div className="traffic-flow-foot">
      {flow.detail ? <p className="traffic-flow-note">{flow.detail}</p> : null}
      {flow.segments.length ? (
        <div className="traffic-flow-legend" aria-label="Road speed">
          <span><i style={{ background: FLOW_COLORS.free }} /> Free</span>
          <span><i style={{ background: FLOW_COLORS.slow }} /> Slow</span>
          <span><i style={{ background: FLOW_COLORS.heavy }} /> Heavy</span>
          <span><i style={{ background: FLOW_COLORS.jammed }} /> Jammed</span>
          <span><i style={{ background: FLOW_COLORS.stopped }} /> Stopped</span>
        </div>
      ) : null}
    </div>
  );
}

function CameraFrame({
  camera,
  stamp,
  onClose,
}: {
  camera: TrafficCamera;
  stamp: number;
  onClose: () => void;
}) {
  const [viewIndex, setViewIndex] = useState(0);
  const [broken, setBroken] = useState(false);
  const view = camera.views[viewIndex] ?? camera.views[0];
  return (
    <div className="traffic-camera-frame" onPointerDown={(event) => event.stopPropagation()}>
      {view && !broken ? (
        <TrafficStill
          key={view.id}
          imageUrl={view.imageUrl}
          stamp={stamp}
          onError={() => setBroken(true)}
        />
      ) : (
        <div className="traffic-video-fit">
          <div className="penndot-missing">This camera did not return a picture.</div>
        </div>
      )}
      <div className="traffic-camera-copy">
        <strong>{camera.name}</strong>
        <span>{[camera.road, camera.county, view?.label].filter(Boolean).join(" · ")}</span>
        {camera.views.length > 1 ? (
          <span className="penndot-views">
            {camera.views.map((item, index) => (
              <button
                key={item.id}
                type="button"
                className={`btn btn-ghost${index === viewIndex ? " active" : ""}`}
                onClick={() => {
                  setBroken(false);
                  setViewIndex(index);
                }}
              >
                {item.label}
              </button>
            ))}
          </span>
        ) : null}
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
