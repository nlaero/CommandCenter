/**
 * PennDOT event-feed proxy allowlist.
 * The server account is attached only to these three paths on eventsdata.dot.pa.gov.
 * The upstream URL is taken from this map. It is never built by concatenating the request.
 */

const PENNDOT_ORIGIN = "https://eventsdata.dot.pa.gov";

const PENNDOT_EVENT_URLS = Object.freeze({
  "/proxy/penndot/liveEvents": `${PENNDOT_ORIGIN}/liveEvents`,
  "/proxy/penndot/plannedEvents": `${PENNDOT_ORIGIN}/plannedEvents`,
  "/proxy/penndot/winterConditions": `${PENNDOT_ORIGIN}/winterConditions`,
});

/**
 * @param {string} requestUrl path and query from the incoming request
 * @returns {URL | null}
 */
export function penndotEventUrl(requestUrl) {
  if (typeof requestUrl !== "string" || requestUrl.length === 0 || requestUrl.length > 512) return null;
  if (requestUrl.includes("\\") || requestUrl.includes("@") || requestUrl.includes("\0")) return null;
  if (requestUrl.startsWith("//") || /^[a-zA-Z][a-zA-Z+\-.]*:/.test(requestUrl)) return null;
  let parsed;
  try {
    parsed = new URL(requestUrl, "http://127.0.0.1");
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.hostname !== "127.0.0.1") return null;
  if (parsed.search || parsed.hash) return null;
  const allowed = PENNDOT_EVENT_URLS[parsed.pathname];
  if (!allowed) return null;
  let upstream;
  try {
    upstream = new URL(allowed);
  } catch {
    return null;
  }
  const suffix = parsed.pathname.slice("/proxy/penndot".length);
  if (upstream.origin !== PENNDOT_ORIGIN) return null;
  if (upstream.username || upstream.password || upstream.search || upstream.hash) return null;
  if (upstream.pathname !== suffix) return null;
  return upstream;
}

/** True when both server env names are non-empty. Never returns the values. */
export function penndotAccountConfigured(env = process.env) {
  const user = String(env.CC_PENNDOT_USERNAME ?? "").trim();
  const pass = String(env.CC_PENNDOT_PASSWORD ?? "").trim();
  return Boolean(user && pass);
}
