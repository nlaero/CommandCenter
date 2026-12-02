declare module "*cctv-still.mjs" {
  export function isCctvStillRequest(requestUrl: string): boolean;
  export function cctvStillHeaders(contentType?: string | null): Record<string, string>;
}
