declare module "*tomtom-flow-server.mjs" {
  export function loadTrafficFlow(input: {
    lat?: unknown;
    lon?: unknown;
    radiusMi?: unknown;
    dataDir: string;
    allowedPlaces?: string[];
  }): Promise<{
    statusCode: number;
    body: {
      status: string;
      detail?: string;
      tiles?: { z: number; x: number; y: number; pbf: string; fetchedAt?: string }[];
      fetchedAt?: string;
    };
  }>;
}
