declare module "*penndot-proxy.mjs" {
  export function penndotEventUrl(requestUrl: string): URL | null;
  export function penndotAccountConfigured(env?: {
    CC_PENNDOT_USERNAME?: string;
    CC_PENNDOT_PASSWORD?: string;
  }): boolean;
}
