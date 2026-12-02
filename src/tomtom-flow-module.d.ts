declare module "*tomtom-flow.mjs" {
  export const FLOW_REFRESH_MS: number;
  export const FLOW_NEEDS_KEY: string;
  export const FLOW_LIMIT_REACHED: string;
  export const FLOW_UNAVAILABLE: string;
  export const FLOW_COLORS: {
    free: string;
    slow: string;
    heavy: string;
    jammed: string;
    stopped: string;
  };
  export function flowSpeedColor(level: number, closed: boolean): string;
  export function flowStrokeWidth(roadType: string | undefined): number;
  export function tileBounds(
    z: number,
    x: number,
    y: number,
  ): { north: number; west: number; south: number; east: number };
  export function paintOrder<T extends { level: number }>(segments: T[]): T[];
  export function segmentsInRadius<T extends { points: { lat: number; lon: number }[] }>(
    segments: T[],
    lat: number,
    lon: number,
    radiusMi: number,
  ): T[];
  export function decodeFlowTile(
    bytes: Uint8Array,
    z: number,
    x: number,
    y: number,
  ): {
    level: number;
    closed: boolean;
    roadType?: string;
    points: { lat: number; lon: number }[];
  }[];
}
