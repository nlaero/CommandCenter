/**
 * PennDOT camera stills.
 * www.511pa.com answers /map/Cctv/<id> from CloudFront. That cache ignores the
 * query string and sends max-age, so a browser that keeps the first response
 * never shows a later frame. These requests are answered with no-store.
 */

/**
 * @param {string} requestUrl path and query from the incoming request
 * @returns {boolean}
 */
export function isCctvStillRequest(requestUrl) {
  if (typeof requestUrl !== "string" || requestUrl.length === 0 || requestUrl.length > 512) return false;
  if (requestUrl.includes("\\") || requestUrl.includes("\0")) return false;
  let parsed;
  try {
    parsed = new URL(requestUrl, "http://127.0.0.1");
  } catch {
    return false;
  }
  return /^\/proxy\/511pa\/map\/Cctv\/\d+$/.test(parsed.pathname);
}

/**
 * Headers for a camera still. Content-Type is the only upstream header kept.
 * @param {string | null | undefined} contentType
 * @returns {Record<string, string>}
 */
export function cctvStillHeaders(contentType) {
  /** @type {Record<string, string>} */
  const headers = {
    "cache-control": "no-store",
    "cdn-cache-control": "no-store",
    pragma: "no-cache",
  };
  if (typeof contentType === "string" && contentType.trim()) headers["content-type"] = contentType;
  return headers;
}
