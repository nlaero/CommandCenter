import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { captionFailureText, transcribeClip } from "./scripts/local-captions.mjs";
import { cctvStillHeaders, isCctvStillRequest } from "./deploy/pi-web/cctv-still.mjs";
import { penndotAccountConfigured, penndotEventUrl } from "./deploy/pi-web/penndot-proxy.mjs";
import { loadTrafficFlow } from "./deploy/pi-web/tomtom-flow-server.mjs";
import { isAllowedNewsUrl, NEWS_USER_AGENT } from "./src/lib/news.ts";

const host = process.env.TAURI_DEV_HOST;

/** Pi web reads the event-feed account from the environment. A browser preview can still send its own header. */
function penndotProxyAuthorization(clientAuthorization: string | undefined): string {
  const user = (process.env.CC_PENNDOT_USERNAME || "").trim();
  const pass = process.env.CC_PENNDOT_PASSWORD || "";
  if (user && pass.trim()) {
    return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
  }
  if (clientAuthorization?.trim()) return clientAuthorization;
  return "";
}

/** Browser UI mock only: fetch free providers server-side (avoids browser CORS on cache headers). */
function browserProxy(): Plugin {
  const routes: Record<string, string> = {
    "/proxy/open-meteo": "https://api.open-meteo.com",
    "/proxy/rainviewer-api": "https://api.rainviewer.com",
    "/proxy/rainviewer-tiles": "https://tilecache.rainviewer.com",
    "/proxy/goes": "https://cdn.star.nesdis.noaa.gov",
    "/proxy/nws": "https://api.weather.gov",
    "/proxy/usgs": "https://earthquake.usgs.gov",
    "/proxy/swpc": "https://services.swpc.noaa.gov",
    "/proxy/photon": "https://photon.komoot.io",
    "/proxy/nominatim": "https://nominatim.openstreetmap.org",
    "/proxy/geocode": "https://geocoding-api.open-meteo.com",
    "/proxy/ipwho": "https://ipwho.is",
    "/proxy/penndot": "https://eventsdata.dot.pa.gov",
    "/proxy/511pa": "https://www.511pa.com",
    "/proxy/ohgo": "https://publicapi.ohgo.com",
    "/proxy/chart": "https://chartexp1.sha.maryland.gov",
    "/proxy/arcgis": "https://services.arcgis.com",
    "/proxy/open511": "https://api.open511.gov.bc.ca",
    "/proxy/compass": "https://nec-por.ne-compass.com",
  };

  return {
    name: "browser-data-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "";
        if (url.startsWith("/api/penndot")) {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(JSON.stringify({ configured: penndotAccountConfigured() }));
          return;
        }
        if (url.startsWith("/api/traffic-flow")) {
          const parsed = new URL(url, "http://127.0.0.1");
          const tomtomKey = (process.env.CC_TOMTOM_KEY || "").trim();
          const flow = await loadTrafficFlow({
            lat: parsed.searchParams.get("lat"),
            lon: parsed.searchParams.get("lon"),
            radiusMi: parsed.searchParams.get("radiusMi"),
            dataDir: path.join(os.tmpdir(), "command-center-tomtom-flow"),
            // Browser dev keeps the board in localStorage. With a key set, allow no
            // places here so this process cannot spend it for arbitrary coordinates.
            ...(tomtomKey ? { allowedPlaces: [] } : {}),
          });
          res.statusCode = flow.statusCode;
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(JSON.stringify(flow.body));
          return;
        }
        const match = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
        if (!match) {
          next();
          return;
        }
        const [prefix, target] = match;
        let upstream = target + url.slice(prefix.length);
        let penndotAuthorization = "";
        if (prefix === "/proxy/penndot") {
          const penndotTarget = penndotEventUrl(url);
          if (!penndotTarget) {
            res.statusCode = 404;
            res.setHeader("content-type", "application/json");
            res.setHeader("cache-control", "no-store");
            res.end(JSON.stringify({ message: "not found" }));
            return;
          }
          upstream = penndotTarget.href;
          penndotAuthorization = penndotProxyAuthorization(
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          );
          if (!penndotAuthorization) {
            res.statusCode = 401;
            res.setHeader("x-cc-auth", "missing");
            res.setHeader("cache-control", "no-store");
            res.end();
            return;
          }
        }
        const still = prefix === "/proxy/511pa" && isCctvStillRequest(url);
        try {
          const headers: Record<string, string> = {
            "user-agent":
              prefix === "/proxy/usgs"
                ? "CommandCenter/0.1 (personal USGS earthquake feed; +https://github.com/nlaero/CommandCenter)"
                : prefix === "/proxy/swpc"
                  ? "CommandCenter/0.1 (personal space weather; +https://github.com/nlaero/CommandCenter)"
                : prefix === "/proxy/nominatim" || prefix === "/proxy/photon"
                  ? "CommandCenter/0.1 (personal location lookup; +https://github.com/nlaero/CommandCenter)"
                  : "CommandCenter-browser-mock/0.1",
            accept: req.headers.accept ?? "*/*",
          };
          const ifNoneMatch = req.headers["if-none-match"];
          const ifModifiedSince = req.headers["if-modified-since"];
          if (!still && typeof ifNoneMatch === "string") headers["if-none-match"] = ifNoneMatch;
          if (!still && typeof ifModifiedSince === "string") headers["if-modified-since"] = ifModifiedSince;
          if (still) {
            headers["cache-control"] = "no-cache";
            headers.pragma = "no-cache";
          }
          if (prefix === "/proxy/511pa") {
            headers["x-requested-with"] = "XMLHttpRequest";
          }
          if (penndotAuthorization) headers.authorization = penndotAuthorization;
          if (prefix === "/proxy/ohgo") {
            const authorization = req.headers.authorization;
            if (typeof authorization === "string" && authorization.trim()) {
              headers.authorization = authorization;
            }
          }
          const method = req.method === "HEAD" ? "HEAD" : "GET";
          const upstreamRes = await fetch(upstream, {
            method,
            headers,
            redirect: prefix === "/proxy/penndot" ? "manual" : "follow",
          });
          if (prefix === "/proxy/penndot" && upstreamRes.status >= 300 && upstreamRes.status < 400) {
            await upstreamRes.body?.cancel();
            res.statusCode = 502;
            res.setHeader("content-type", "application/json");
            res.setHeader("cache-control", "no-store");
            res.end(JSON.stringify({ message: "PennDOT event feed redirected." }));
            return;
          }
          if (still) {
            if (upstreamRes.status === 304) {
              await upstreamRes.body?.cancel();
              res.statusCode = 502;
              res.setHeader("content-type", "application/json");
              res.setHeader("cache-control", "no-store");
              res.end(JSON.stringify({ message: "PennDOT camera still was not modified." }));
              return;
            }
            res.statusCode = upstreamRes.status;
            for (const [name, value] of Object.entries(cctvStillHeaders(upstreamRes.headers.get("content-type")))) {
              res.setHeader(name, value);
            }
            res.end(Buffer.from(await upstreamRes.arrayBuffer()));
            return;
          }
          res.statusCode = upstreamRes.status;
          for (const name of [
            "content-type",
            "cache-control",
            "etag",
            "expires",
            "last-modified",
            "retry-after",
            "age",
          ]) {
            const value = upstreamRes.headers.get(name);
            if (value) res.setHeader(name, value);
          }
          if (method === "HEAD" || upstreamRes.status === 304) {
            await upstreamRes.body?.cancel();
            res.end();
            return;
          }
          const buf = Buffer.from(await upstreamRes.arrayBuffer());
          res.end(buf);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: "proxy fetch failed",
              message: err instanceof Error ? err.message : String(err),
              upstream,
            }),
          );
        }
      });
    },
  };
}

/**
 * Browser mock only. Forwards /proxy/auth/* to the URL in `x-cc-auth-base`
 * so the sign-in screen can talk to auth-server without CORS.
 * Optional `CC_AUTH_BASE` seeds an empty localStorage at the default URL
 * (used for local UI runs; tests never call the tailnet host).
 */
function authDevProxy(): Plugin {
  return {
    name: "auth-dev-proxy",
    transformIndexHtml() {
      const base = process.env.CC_AUTH_BASE?.trim();
      if (!base) return;
      const state = {
        version: 1,
        activeBoardId: "home",
        layout: { cols: 48, rowHeight: 12, margin: [4, 4] },
        boards: [{ id: "home", title: "Home", panels: [] }],
        sources: {},
        editMode: false,
        auth: {
          enabled: true,
          baseUrl: base,
          allowInsecureHttp: true,
          caFile: null,
          tlsPinSha256: null,
        },
      };
      return [
        {
          tag: "script",
          injectTo: "head-prepend",
          children: `try{if(!localStorage.getItem("command-center.app-state.v1")){localStorage.removeItem("command-center.auth-tokens.v1");localStorage.setItem("command-center.app-state.v1",${JSON.stringify(JSON.stringify(state))});}}catch(e){}`,
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use("/proxy/auth", (req, res) => {
        void proxyAuth(req, res).catch((err) => {
          if (res.writableEnded) return;
          res.statusCode = 502;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: "bad_request",
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        });
      });
    },
  };
}

async function proxyAuth(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers["x-cc-auth-base"];
  const base = Array.isArray(header) ? header[0] : header;
  if (!base) {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "bad_request" }));
    return;
  }
  let target: URL;
  try {
    target = new URL(base);
  } catch {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "bad_request" }));
    return;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "bad_request" }));
    return;
  }
  const path = req.url ?? "/";
  const upstream = new URL(path, target.origin);
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks);
  const headers: Record<string, string> = { accept: "application/json" };
  const contentType = req.headers["content-type"];
  if (typeof contentType === "string") headers["content-type"] = contentType;
  const authorization = req.headers.authorization;
  if (typeof authorization === "string") headers.authorization = authorization;
  const upstreamRes = await fetch(upstream, {
    method: req.method,
    headers,
    body: body.length ? body : undefined,
  });
  res.statusCode = upstreamRes.status;
  const responseType = upstreamRes.headers.get("content-type");
  if (responseType) res.setHeader("content-type", responseType);
  const buf = Buffer.from(await upstreamRes.arrayBuffer());
  res.end(buf);
}

/** Browser dev stand-in for the desktop transcribe_media_local command. */
function captionProxy(): Plugin {
  return {
    name: "local-caption-proxy",
    configureServer(server) {
      server.middlewares.use("/proxy/transcribe", (req, res) => {
        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end();
          return;
        }
        const chunks: Buffer[] = [];
        let tooBig = false;
        req.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk));
          if (chunks.reduce((sum, part) => sum + part.length, 0) > 65_536) tooBig = true;
        });
        req.on("end", () => {
          void (async () => {
            if (tooBig) {
              res.statusCode = 413;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify({ message: "That caption request was too large." }));
              return;
            }
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                sourceUrl?: string;
                clipId?: string;
                timelineStart?: number;
                seekSec?: number;
                durationSec?: number;
              };
              const result = await transcribeClip(body);
              res.statusCode = 200;
              res.setHeader("content-type", "application/json");
              res.setHeader("cache-control", "no-store");
              res.end(JSON.stringify(result));
            } catch (err) {
              if (res.writableEnded) return;
              res.statusCode = 400;
              res.setHeader("content-type", "application/json");
              res.setHeader("cache-control", "no-store");
              res.end(
                JSON.stringify({
                  message: captionFailureText(err),
                }),
              );
            }
          })();
        });
      });
    },
  };
}

const MEDIA_MAX_BYTES = 32 * 1024 * 1024;
const MEDIA_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 CommandCenter/0.1";

/** Same-origin fetch for HLS playlists and segments. Camera hosts often omit CORS. */
function mediaProxy(): Plugin {
  return {
    name: "camera-media-proxy",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const raw = req.url ?? "";
        if (!raw.startsWith("/proxy/media")) {
          next();
          return;
        }
        void proxyMedia(req, res).catch((err) => {
          if (res.writableEnded) return;
          res.statusCode = 502;
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(
            JSON.stringify({
              message: err instanceof Error ? err.message : "Couldn't reach that stream.",
            }),
          );
        });
      });
    },
  };
}

async function proxyMedia(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
  const target = parsed.searchParams.get("u")?.trim() ?? "";
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(target);
  } catch {
    throw new Error("Enter an http or https link.");
  }
  if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
    throw new Error("Enter an http or https link.");
  }
  const headers: Record<string, string> = { accept: "*/*", "user-agent": MEDIA_UA };
  const range = req.headers.range;
  if (typeof range === "string" && range.startsWith("bytes=")) headers.range = range;
  const upstream = await fetch(upstreamUrl, { headers, redirect: "follow" });
  if (!upstream.ok) {
    res.statusCode = upstream.status;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({ message: `The stream replied HTTP ${upstream.status}.` }));
    return;
  }
  const advertised = Number(upstream.headers.get("content-length") ?? "0");
  if (Number.isFinite(advertised) && advertised > MEDIA_MAX_BYTES) {
    res.statusCode = 413;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({ message: "That response is too large to play." }));
    return;
  }
  const reader = upstream.body?.getReader();
  if (!reader) throw new Error("Couldn't reach that stream.");
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MEDIA_MAX_BYTES) {
      await reader.cancel();
      res.statusCode = 413;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify({ message: "That response is too large to play." }));
      return;
    }
    chunks.push(Buffer.from(value));
  }
  res.statusCode = upstream.status;
  const contentType = upstream.headers.get("content-type");
  if (contentType) res.setHeader("content-type", contentType);
  res.setHeader("x-cc-final-url", upstream.url);
  res.setHeader("cache-control", "no-store");
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) res.setHeader("content-range", contentRange);
  res.end(Buffer.concat(chunks));
}

const RSS_MAX_BYTES = 2_000_000;

/** Browser UI mock only. Catalog feeds and a Google News place search. Not an open proxy. */
function rssProxy(): Plugin {
  return {
    name: "news-rss-proxy",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "";
        if (!url.startsWith("/proxy/rss")) {
          next();
          return;
        }
        const target = new URL(url, "http://127.0.0.1").searchParams.get("u") ?? "";
        if (!isAllowedNewsUrl(target)) {
          res.statusCode = 403;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: "that feed is not polled" }));
          return;
        }
        try {
          const upstream = await fetchAllowedFeed(target, req);
          res.statusCode = upstream.status;
          for (const name of [
            "content-type",
            "cache-control",
            "etag",
            "expires",
            "last-modified",
            "retry-after",
            "age",
          ]) {
            const value = upstream.headers.get(name);
            if (value) res.setHeader(name, value);
          }
          if (upstream.status === 304) {
            res.end();
            return;
          }
          const body = await readCapped(upstream, RSS_MAX_BYTES);
          res.end(body);
        } catch (err) {
          res.statusCode = 502;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: "proxy fetch failed",
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      });
    },
  };
}

async function fetchAllowedFeed(start: string, req: IncomingMessage): Promise<Response> {
  let current = start;
  const headers: Record<string, string> = {
    "user-agent": NEWS_USER_AGENT,
    accept:
      typeof req.headers.accept === "string"
        ? req.headers.accept
        : "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.1",
    "accept-encoding": "identity",
  };
  const ifNoneMatch = req.headers["if-none-match"];
  const ifModifiedSince = req.headers["if-modified-since"];
  if (typeof ifNoneMatch === "string") headers["if-none-match"] = ifNoneMatch;
  if (typeof ifModifiedSince === "string") headers["if-modified-since"] = ifModifiedSince;

  for (let hop = 0; hop <= 5; hop += 1) {
    const upstream = await fetch(current, { headers, redirect: "manual" });
    const location = upstream.headers.get("location");
    const redirected = [301, 302, 303, 307, 308].includes(upstream.status) && Boolean(location);
    if (!redirected || !location) return upstream;
    const nextUrl = new URL(location, current);
    if (nextUrl.protocol !== "https:") return upstream;
    if (hop === 5) throw new Error("too many redirects");
    current = nextUrl.toString();
    delete headers["if-none-match"];
    delete headers["if-modified-since"];
  }
  throw new Error("too many redirects");
}

async function readCapped(upstream: Response, maxBytes: number): Promise<Buffer> {
  const reader = upstream.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const next = Buffer.from(value);
    if (total + next.length > maxBytes) {
      chunks.push(next.subarray(0, maxBytes - total));
      await reader.cancel();
      break;
    }
    chunks.push(next);
    total += next.length;
  }
  return Buffer.concat(chunks);
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), browserProxy(), rssProxy(), authDevProxy(), mediaProxy(), captionProxy()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
