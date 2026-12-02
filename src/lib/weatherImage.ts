/** Radar tiles and satellite stills are checked on this interval. */
export const WEATHER_IMAGE_REFRESH_MS = 60_000;

export type WeatherOverlay = "radar" | "satellite" | "both" | "none";

export type WeatherImageStamp = {
  kind: "radar" | "satellite";
  label: string;
  text: string;
};

/** HTTP `Last-Modified` (or any Date.parse date) as unix seconds. */
export function httpDateToUnix(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  return Math.floor(ms / 1000);
}

/** New query when the image time changes, so the browser loads that still. */
export function versionedImageUrl(url: string, unix: number | undefined): string {
  if (unix == null || !Number.isFinite(unix)) return url;
  const join = url.includes("?") ? "&" : "?";
  return `${url}${join}v=${Math.floor(unix)}`;
}

/** Readable local time for a radar frame or satellite still. */
export function formatImageTime(
  unixSeconds: number | undefined,
  locale?: Intl.LocalesArgument,
  timeZone?: string,
): string | null {
  if (unixSeconds == null || !Number.isFinite(unixSeconds)) return null;
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(date);
}

/** Times for the radar and satellite images currently drawn on a map. */
export function weatherImageStamps(args: {
  overlay: WeatherOverlay;
  radarTime?: number;
  satelliteTime?: number;
  locale?: Intl.LocalesArgument;
  timeZone?: string;
}): WeatherImageStamp[] {
  const showRadar = args.overlay === "radar" || args.overlay === "both";
  const showSatellite = args.overlay === "satellite" || args.overlay === "both";
  const stamps: WeatherImageStamp[] = [];
  if (showRadar) {
    const text = formatImageTime(args.radarTime, args.locale, args.timeZone);
    if (text) stamps.push({ kind: "radar", label: "Radar", text });
  }
  if (showSatellite) {
    const text = formatImageTime(args.satelliteTime, args.locale, args.timeZone);
    if (text) stamps.push({ kind: "satellite", label: "Satellite", text });
  }
  return stamps;
}
