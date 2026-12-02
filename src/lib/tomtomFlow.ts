/**
 * Road speed for the traffic map.
 * Desktop reads the key from the OS keyring. The browser asks /api/traffic-flow
 * and never sends a key. Decoding stays in deploy/pi-web/tomtom-flow.mjs.
 */
import {
  FLOW_COLORS,
  FLOW_NEEDS_KEY,
  FLOW_REFRESH_MS,
  FLOW_UNAVAILABLE,
  decodeFlowTile,
  flowSpeedColor,
  flowStrokeWidth,
  paintOrder,
  segmentsInRadius,
} from "../../deploy/pi-web/tomtom-flow.mjs";

export {
  FLOW_COLORS,
  FLOW_NEEDS_KEY,
  FLOW_REFRESH_MS,
  FLOW_UNAVAILABLE,
  flowSpeedColor,
  flowStrokeWidth,
};

export type FlowStatus = "live" | "needs-key" | "limit" | "error";

export type FlowPoint = { lat: number; lon: number };

export type FlowSegment = {
  level: number;
  closed: boolean;
  roadType?: string;
  points: FlowPoint[];
};

export type FlowTileBody = {
  z: number;
  x: number;
  y: number;
  pbf: string;
  fetchedAt?: string;
};

export type TrafficFlowBody = {
  status: FlowStatus;
  detail?: string;
  tiles?: FlowTileBody[];
  fetchedAt?: string;
};

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function decodeFlowTileBase64(pbf: string, z: number, x: number, y: number): FlowSegment[] {
  const binary = atob(pbf);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return decodeFlowTile(bytes, z, x, y);
}

/** Roads inside the panel distance, slower ones last so they draw on top. */
export function roadsFromFlow(body: TrafficFlowBody, lat: number, lon: number, radiusMi: number): FlowSegment[] {
  const segments: FlowSegment[] = [];
  for (const tile of body.tiles ?? []) {
    if (!tile?.pbf) continue;
    try {
      segments.push(...decodeFlowTileBase64(tile.pbf, tile.z, tile.x, tile.y));
    } catch {
      /* one unreadable response does not drop the others */
    }
  }
  return paintOrder(segmentsInRadius(segments, lat, lon, radiusMi));
}

/**
 * One flow refresh for this place. The key stays on the desktop or the Pi.
 * A browser secret is not attached to this request.
 */
export async function fetchTrafficFlow(place: {
  lat: number;
  lon: number;
  radiusMi: number;
}): Promise<TrafficFlowBody> {
  try {
    if (isTauri()) {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<TrafficFlowBody>("traffic_flow", { args: place });
    }
    const params = new URLSearchParams({
      lat: String(place.lat),
      lon: String(place.lon),
      radiusMi: String(place.radiusMi),
    });
    const response = await fetch(`/api/traffic-flow?${params}`, { cache: "no-store" });
    const body = (await response.json()) as TrafficFlowBody;
    if (!body || typeof body.status !== "string") {
      return { status: "error", detail: FLOW_UNAVAILABLE, tiles: [] };
    }
    return body;
  } catch {
    return { status: "error", detail: FLOW_UNAVAILABLE, tiles: [] };
  }
}
