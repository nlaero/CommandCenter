import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { fetchSourcePayload } from "../lib/api";
import {
  cameraCount,
  cameraGridColumns,
  cameraRotateSec,
  camerasRotate,
  visibleCameras,
} from "../lib/penndotCameras";
import { TRAFFIC_STILL_REFRESH_MS } from "../lib/traffic";
import type { SourceConfig, SourcePayload, TrafficCamera } from "../types";
import { TrafficStill } from "./TrafficStill";

type Props = {
  sourceId: string;
  source: SourceConfig;
  configRevision?: number;
};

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

export function PenndotCameraPanel({ sourceId, source, configRevision = 0 }: Props) {
  const [payload, setPayload] = useState<SourcePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [pausedCameraId, setPausedCameraId] = useState<string | null>(null);
  const [stamp, setStamp] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    async function load(isPoll: boolean) {
      try {
        if (!isPoll) setLoading(true);
        const next = await fetchSourcePayload(sourceId, source);
        if (cancelled) return;
        setPayload(next);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load(false);
    const timer = window.setInterval(() => void load(true), parseRefreshMs(source.refresh));
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // Settings save remounts the panel and bumps configRevision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId, source.refresh, source.type, JSON.stringify(source.params), configRevision]);

  const cameras = payload?.traffic?.cameras ?? [];
  const count = cameraCount(source.params.cameraCount);
  const rotate = camerasRotate(source.params.rotateCameras) && cameras.length > count;
  const seconds = cameraRotateSec(source.params.cameraRotateSec);
  const placeKey = cameras.map((camera) => camera.id).join("|");

  useEffect(() => {
    setIndex(0);
  }, [placeKey, count]);

  useEffect(() => {
    if (rotate) return;
    setPaused(false);
    setPausedCameraId(null);
  }, [rotate]);

  useEffect(() => {
    // Pausing clears this timer and leaves the current cameras up.
    // Unpause starts the same interval again from those cameras.
    if (!rotate || paused) return;
    const timer = window.setInterval(() => setIndex((current) => current + 1), seconds * 1000);
    return () => window.clearInterval(timer);
  }, [rotate, paused, seconds, placeKey, count]);

  useEffect(() => {
    const timer = window.setInterval(() => setStamp(Date.now()), TRAFFIC_STILL_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  const visible = visibleCameras(cameras, count, index, rotate);
  const columns = cameraGridColumns(visible.length);
  const rows = Math.max(1, Math.ceil(visible.length / columns));
  const radius = payload?.traffic?.radiusMi;
  const rotationPaused = paused && rotate;
  const popupCameraId =
    rotationPaused && pausedCameraId && visible.some((camera) => camera.id === pausedCameraId)
      ? pausedCameraId
      : rotationPaused
        ? (visible[0]?.id ?? null)
        : null;

  function pauseOn(cameraId: string) {
    if (!rotate) return;
    setPaused(true);
    setPausedCameraId(cameraId);
  }

  return (
    <div className="penndot-panel">
      <div className="incident-toolbar">
        <span className="incident-live">
          <span className={`live-dot${rotationPaused ? " is-paused" : ""}`} aria-hidden />
          PennDOT
        </span>
        <span className="incident-meta">
          {loading && !payload ? "Loading…" : null}
          {payload?.traffic?.label ? `${payload.traffic.label} · ` : null}
          {radius ? `${radius} mi · ` : null}
          {cameras.length
            ? rotationPaused
              ? `Rotation paused · ${visible.length} of ${cameras.length}`
              : rotate
                ? `Rotating ${visible.length} of ${cameras.length} every ${seconds}s`
                : `${visible.length} of ${cameras.length} on screen`
            : null}
        </span>
      </div>
      {error ? <div className="alert error">{error}</div> : null}
      {visible.length ? (
        <div
          className="penndot-grid"
          data-count={visible.length}
          style={{
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
          }}
        >
          {visible.map((camera) => (
            <CameraCell
              key={camera.id}
              camera={camera}
              stamp={stamp}
              pausable={rotate}
              pausedHere={popupCameraId === camera.id}
              onPause={() => pauseOn(camera.id)}
              onResume={() => {
                setPaused(false);
                setPausedCameraId(null);
              }}
            />
          ))}
        </div>
      ) : (
        <p className="incident-empty">
          {loading ? "Looking for cameras…" : "No PennDOT cameras are inside this distance."}
        </p>
      )}
      {payload?.note ? <footer className="traffic-foot">{payload.note}</footer> : null}
    </div>
  );
}

function CameraCell({
  camera,
  stamp,
  pausable,
  pausedHere,
  onPause,
  onResume,
}: {
  camera: TrafficCamera;
  stamp: number;
  pausable: boolean;
  pausedHere: boolean;
  onPause: () => void;
  onResume: () => void;
}) {
  const [viewIndex, setViewIndex] = useState(0);
  const [broken, setBroken] = useState(false);
  const resumeRef = useRef<HTMLButtonElement>(null);
  const pauseLabelId = useId();
  const view = camera.views[viewIndex] ?? camera.views[0];
  const place = [camera.road, camera.county].filter(Boolean).join(" · ");

  useEffect(() => {
    if (pausedHere) resumeRef.current?.focus();
  }, [pausedHere]);

  function onCellClick(event: MouseEvent<HTMLElement>) {
    if (!pausable) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("button, a, .penndot-pause")) return;
    onPause();
  }

  return (
    <figure
      className={`penndot-cell${pausable ? " is-pausable" : ""}${pausedHere ? " is-paused" : ""}`}
      onClick={onCellClick}
    >
      <div className={`penndot-picture${pausedHere ? " is-paused" : ""}`}>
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
        {pausable && !pausedHere ? (
          <button
            type="button"
            className="penndot-pause-hit"
            aria-label={`Pause rotation on ${camera.name}`}
            onClick={onPause}
          />
        ) : null}
        {pausedHere ? (
          <div className="penndot-pause" role="dialog" aria-labelledby={pauseLabelId}>
            <p id={pauseLabelId}>Rotation is paused</p>
            <button
              ref={resumeRef}
              type="button"
              className="btn penndot-pause-btn"
              onClick={(event) => {
                event.stopPropagation();
                onResume();
              }}
            >
              Unpause
            </button>
          </div>
        ) : null}
      </div>
      <figcaption>
        <span className="penndot-name">{camera.name}</span>
        {place ? <span className="penndot-place">{place}</span> : null}
        {camera.views.length > 1 ? (
          <span className="penndot-views" role="group" aria-label={`${camera.name} views`}>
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
        ) : view ? (
          <span className="penndot-place">{view.label}</span>
        ) : null}
      </figcaption>
    </figure>
  );
}
