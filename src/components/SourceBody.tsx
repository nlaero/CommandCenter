import { Fragment, useMemo } from "react";
import { getAdapter } from "../adapters/catalog";
import { useSourceRevision } from "../lib/sourceRefresh";
import type { SourceConfig } from "../types";
import { BroadcastifyPanel } from "./BroadcastifyPanel";
import { LocalAudioPanel } from "./LocalAudioPanel";
import { CallsPanel } from "./CallsPanel";
import { CameraPanel } from "./CameraPanel";
import { WebScannerPanel } from "./WebScannerPanel";
import { SafetyPanel } from "./SafetyPanel";
import { IncidentPanel } from "./IncidentPanel";
import { NewsPanel } from "./NewsPanel";
import { QuakePanel } from "./QuakePanel";
import { SpacePanel } from "./SpacePanel";
import { PenndotCameraPanel } from "./PenndotCameraPanel";
import { TrafficPanel } from "./TrafficPanel";
import { WeatherPanel } from "./WeatherPanel";
import { WatchPanel } from "./WatchPanel";
import { XPanel } from "./XPanel";
import { isWatchType } from "../lib/watchTypes";

type Props = {
  sourceId: string;
  source: SourceConfig;
  sources?: Record<string, SourceConfig>;
};

/** Renders the active source inside a panel (including rotating slots). */
export function SourceBody({ sourceId, source, sources = {} }: Props) {
  const adapter = getAdapter(source.type);
  const revision = useSourceRevision(sourceId);
  const syncedAt = useMemo(() => new Date(), [revision]);

  if (source.type === "incident.opendata") {
    return (
      <IncidentPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "broadcastify.owner") {
    return (
      <BroadcastifyPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "broadcastify.calls") {
    return (
      <CallsPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "safety.nearby") {
    return (
      <SafetyPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "audio.local") {
    return <LocalAudioPanel sourceId={sourceId} source={source} />;
  }

  if (source.type === "weather.openmeteo") {
    return (
      <WeatherPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "usgs.earthquake") {
    return (
      <QuakePanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "noaa.space") {
    return (
      <SpacePanel
        sourceId={sourceId}
        source={source}
        sources={sources}
        configRevision={revision}
      />
    );
  }

  if (source.type === "x.follow") {
    return <XPanel sourceId={sourceId} source={source} configRevision={revision} />;
  }

  if (source.type === "traffic.roads" || source.type === "traffic.penndot") {
    return (
      <TrafficPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "camera.penndot") {
    return (
      <PenndotCameraPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (source.type === "news.rss") {
    return (
      <NewsPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (isWatchType(source.type)) {
    return (
      <WatchPanel sourceId={sourceId} source={source} configRevision={revision} />
    );
  }

  if (
    source.type === "camera.http_image" ||
    source.type === "camera.public" ||
    source.type === "camera.private" ||
    source.type === "video.youtube"
  ) {
    return <CameraPanel source={source} />;
  }

  if (source.type === "scanner.web") {
    return <WebScannerPanel sourceId={sourceId} source={source} />;
  }

  return (
    <div className="source-stub">
      <div className="source-stub-toolbar">
        <span className="incident-meta">Not available</span>
        <span className="incident-meta">
          {source.type}
          {source.refresh ? ` · ${source.refresh}` : null}
          {revision > 0
            ? ` · refreshed ${syncedAt.toLocaleTimeString(undefined, {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}`
            : null}
        </span>
      </div>
      <div className="source-stub-body">
        <div className="source-stub-kicker">{adapter?.name ?? source.type}</div>
        <p>
          Bound to <strong>{sourceId}</strong>
        </p>
        <p className="source-stub-note">
          {adapter?.stubNote ??
            "This source is in the catalog and does not load live data yet."}
        </p>
        {Object.keys(source.params).length > 0 ? (
          <dl className="incident-dl source-stub-params">
            {Object.entries(source.params).slice(0, 6).map(([key, value]) => (
              <Fragment key={key}>
                <dt>{key}</dt>
                <dd className="mono">{formatParam(value)}</dd>
              </Fragment>
            ))}
          </dl>
        ) : null}
      </div>
    </div>
  );
}

function formatParam(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return "—";
  }
}
