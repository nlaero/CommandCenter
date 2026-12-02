#!/usr/bin/env node
/**
 * Pi-hosted Command Center web server.
 * Serves the Vite build, browser data proxies, unlock API, and shared board.
 *
 * Env:
 *   CC_WEB_ROOT          static files (default: ../../dist relative to this file)
 *   CC_WEB_HOST          bind host (default 127.0.0.1)
 *   CC_WEB_PORT          bind port (default 5850)
 *   CC_WEB_UNLOCK_PASSWORD  admin password for Settings / layout (required)
 *   CC_WEB_DATA_DIR      board JSON dir (default: ./data next to this file)
 *   CC_PENNDOT_USERNAME  PennDOT event-feed username (optional; value stays out of git)
 *   CC_PENNDOT_PASSWORD  PennDOT event-feed password (optional; value stays out of git)
 *   CC_TOMTOM_KEY        TomTom traffic-flow key (optional; value stays out of git)
 */
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cctvStillHeaders, isCctvStillRequest } from "./cctv-still.mjs";
import { penndotAccountConfigured, penndotEventUrl } from "./penndot-proxy.mjs";
import { savedFlowPlaceKeys } from "./tomtom-flow.mjs";
import { loadTrafficFlow } from "./tomtom-flow-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.CC_WEB_ROOT || path.join(__dirname, "../../dist"));
const DATA_DIR = path.resolve(process.env.CC_WEB_DATA_DIR || path.join(__dirname, "data"));
const BOARD_FILE = path.join(DATA_DIR, "board.json");
const HOST = process.env.CC_WEB_HOST || "127.0.0.1";
const PORT = Number(process.env.CC_WEB_PORT || 5850);
const UNLOCK_PASSWORD = process.env.CC_WEB_UNLOCK_PASSWORD || "";
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** @type {Map<string, number>} */
const tokens = new Map();

const PROXY_ROUTES = {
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

const MEDIA_MAX_BYTES = 32 * 1024 * 1024;
const MEDIA_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 CommandCenter/0.1";

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req, limit = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function purgeTokens() {
  const now = Date.now();
  for (const [token, exp] of tokens) {
    if (exp <= now) tokens.delete(token);
  }
}

function issueToken() {
  purgeTokens();
  const token = crypto.randomBytes(24).toString("hex");
  tokens.set(token, Date.now() + TOKEN_TTL_MS);
  return token;
}

function tokenOk(req) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  purgeTokens();
  const exp = tokens.get(match[1].trim());
  return Boolean(exp && exp > Date.now());
}

function basicOk(req) {
  const header = req.headers.authorization || "";
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match || !UNLOCK_PASSWORD) return false;
  try {
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    const user = idx >= 0 ? decoded.slice(0, idx) : "";
    const pass = idx >= 0 ? decoded.slice(idx + 1) : "";
    return user === "nlaero" && pass === UNLOCK_PASSWORD;
  } catch {
    return false;
  }
}

function canWrite(req) {
  return tokenOk(req) || basicOk(req);
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".woff2":
      return "font/woff2";
    case ".map":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

async function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split("?")[0]);
  if (rel === "/") rel = "/index.html";
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT)) {
    json(res, 403, { message: "forbidden" });
    return;
  }
  try {
    const st = await fsp.stat(filePath);
    if (st.isDirectory()) {
      await serveStatic(req, res, path.posix.join(rel, "index.html"));
      return;
    }
    const data = await fsp.readFile(filePath);
    res.writeHead(200, {
      "content-type": contentType(filePath),
      "content-length": data.length,
      "cache-control": rel === "/index.html" ? "no-store" : "public, max-age=3600",
    });
    res.end(data);
  } catch {
    if (!path.extname(rel)) {
      const index = path.join(ROOT, "index.html");
      try {
        const data = await fsp.readFile(index);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-length": data.length,
        });
        res.end(data);
        return;
      } catch {
        /* fall through */
      }
    }
    json(res, 404, { message: "not found" });
  }
}

function penndotProxyAuthorization(clientAuthorization) {
  const user = (process.env.CC_PENNDOT_USERNAME || "").trim();
  const pass = process.env.CC_PENNDOT_PASSWORD || "";
  if (user && pass.trim()) {
    return "Basic " + Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
  }
  if (typeof clientAuthorization === "string" && clientAuthorization.trim()) return clientAuthorization;
  return "";
}

async function proxyData(req, res, prefix, targetBase, url) {
  let upstream = targetBase + url.slice(prefix.length);
  /** @type {string} */
  let penndotAuthorization = "";
  if (prefix === "/proxy/penndot") {
    const target = penndotEventUrl(url);
    if (!target) {
      json(res, 404, { message: "not found" });
      return;
    }
    upstream = target.href;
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
  const headers = {
    "user-agent":
      prefix === "/proxy/usgs"
        ? "CommandCenter/0.1 (personal USGS earthquake feed; +https://github.com/nlaero/CommandCenter)"
        : prefix === "/proxy/swpc"
          ? "CommandCenter/0.1 (personal space weather; +https://github.com/nlaero/CommandCenter)"
          : prefix === "/proxy/nominatim" || prefix === "/proxy/photon"
            ? "CommandCenter/0.1 (personal location lookup; +https://github.com/nlaero/CommandCenter)"
            : "CommandCenter-pi-web/0.1",
    accept: req.headers.accept || "*/*",
  };
  if (!still && typeof req.headers["if-none-match"] === "string") {
    headers["if-none-match"] = req.headers["if-none-match"];
  }
  if (!still && typeof req.headers["if-modified-since"] === "string") {
    headers["if-modified-since"] = req.headers["if-modified-since"];
  }
  if (still) {
    headers["cache-control"] = "no-cache";
    headers.pragma = "no-cache";
  }
  if (prefix === "/proxy/511pa") headers["x-requested-with"] = "XMLHttpRequest";
  if (penndotAuthorization) headers.authorization = penndotAuthorization;
  if (prefix === "/proxy/ohgo" && typeof req.headers.authorization === "string") {
    headers.authorization = req.headers.authorization;
  }
  const method = req.method === "HEAD" ? "HEAD" : "GET";
  const upstreamRes = await fetch(upstream, {
    method,
    headers,
    redirect: prefix === "/proxy/penndot" ? "manual" : "follow",
  });
  if (prefix === "/proxy/penndot" && upstreamRes.status >= 300 && upstreamRes.status < 400) {
    await upstreamRes.body?.cancel();
    json(res, 502, { message: "PennDOT event feed redirected." });
    return;
  }
  if (still) {
    if (upstreamRes.status === 304) {
      await upstreamRes.body?.cancel();
      json(res, 502, { message: "PennDOT camera still was not modified." });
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
  res.end(Buffer.from(await upstreamRes.arrayBuffer()));
}

async function proxyMedia(req, res, url) {
  const parsed = new URL(url, "http://127.0.0.1");
  const target = parsed.searchParams.get("u")?.trim() || "";
  let upstreamUrl;
  try {
    upstreamUrl = new URL(target);
  } catch {
    json(res, 400, { message: "Enter an http or https link." });
    return;
  }
  if (upstreamUrl.protocol !== "http:" && upstreamUrl.protocol !== "https:") {
    json(res, 400, { message: "Enter an http or https link." });
    return;
  }
  const headers = { accept: "*/*", "user-agent": MEDIA_UA };
  if (typeof req.headers.range === "string" && req.headers.range.startsWith("bytes=")) {
    headers.range = req.headers.range;
  }
  const upstream = await fetch(upstreamUrl, { headers, redirect: "follow" });
  if (!upstream.ok) {
    json(res, upstream.status, { message: `The stream replied HTTP ${upstream.status}.` });
    return;
  }
  const advertised = Number(upstream.headers.get("content-length") || "0");
  if (Number.isFinite(advertised) && advertised > MEDIA_MAX_BYTES) {
    json(res, 413, { message: "That response is too large to play." });
    return;
  }
  const reader = upstream.body?.getReader();
  if (!reader) {
    json(res, 502, { message: "Couldn't reach that stream." });
    return;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MEDIA_MAX_BYTES) {
      await reader.cancel();
      json(res, 413, { message: "That response is too large to play." });
      return;
    }
    chunks.push(Buffer.from(value));
  }
  res.statusCode = upstream.status;
  const contentTypeHeader = upstream.headers.get("content-type");
  if (contentTypeHeader) res.setHeader("content-type", contentTypeHeader);
  res.setHeader("x-cc-final-url", upstream.url);
  res.setHeader("cache-control", "no-store");
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) res.setHeader("content-range", contentRange);
  res.end(Buffer.concat(chunks));
}

/** Traffic places on the saved board. Unreadable board allows nothing, so a bad file cannot spend the key. */
async function boardFlowPlaces() {
  try {
    const raw = await fsp.readFile(BOARD_FILE, "utf8");
    const parsed = JSON.parse(raw);
    const state = parsed?.state && typeof parsed.state === "object" ? parsed.state : parsed;
    return savedFlowPlaceKeys(state);
  } catch {
    return [];
  }
}

async function ensureDataDir() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  if (!fs.existsSync(BOARD_FILE)) {
    const empty = {
      state: {
        version: 1,
        activeBoardId: "home",
        layout: { cols: 48, rowHeight: 12, margin: [4, 4] },
        boards: [{ id: "home", title: "Home", panels: [] }],
        sources: {},
        editMode: false,
        auth: {
          enabled: false,
          baseUrl: "",
          allowInsecureHttp: false,
          caFile: null,
          tlsPinSha256: null,
        },
      },
      updatedAt: new Date().toISOString(),
    };
    await fsp.writeFile(BOARD_FILE, JSON.stringify(empty, null, 2));
  }
}

async function handleUnlock(req, res) {
  if (req.method !== "POST") {
    json(res, 405, { message: "POST only" });
    return;
  }
  if (!UNLOCK_PASSWORD) {
    json(res, 500, { message: "CC_WEB_UNLOCK_PASSWORD is not set on the server." });
    return;
  }
  const raw = await readBody(req, 4096);
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    json(res, 400, { message: "Invalid JSON." });
    return;
  }
  if (String(body.password || "") !== UNLOCK_PASSWORD) {
    json(res, 401, { message: "Password is incorrect." });
    return;
  }
  json(res, 200, { token: issueToken(), expiresInSec: Math.floor(TOKEN_TTL_MS / 1000) });
}

async function handleBoard(req, res) {
  if (req.method === "GET") {
    const raw = await fsp.readFile(BOARD_FILE, "utf8");
    res.writeHead(200, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(raw);
    return;
  }
  if (req.method === "PUT") {
    if (!canWrite(req)) {
      json(res, 401, { message: "Unlock required to change the board." });
      return;
    }
    const raw = await readBody(req, 5_000_000);
    let body;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      json(res, 400, { message: "Invalid JSON." });
      return;
    }
    if (!body?.state || typeof body.state !== "object") {
      json(res, 400, { message: "Expected { state: AppState }." });
      return;
    }
    const next = {
      state: { ...body.state, editMode: false },
      updatedAt: new Date().toISOString(),
    };
    await fsp.writeFile(BOARD_FILE, JSON.stringify(next, null, 2));
    json(res, 200, { ok: true, updatedAt: next.updatedAt });
    return;
  }
  json(res, 405, { message: "GET or PUT only" });
}

async function handler(req, res) {
  try {
    const url = req.url || "/";
    if (url.startsWith("/api/unlock")) {
      await handleUnlock(req, res);
      return;
    }
    if (url.startsWith("/api/board")) {
      await handleBoard(req, res);
      return;
    }
    if (url.startsWith("/api/health")) {
      json(res, 200, { ok: true, service: "command-center-web", root: ROOT });
      return;
    }
    if (url.startsWith("/api/penndot")) {
      json(res, 200, { configured: penndotAccountConfigured() });
      return;
    }
    if (url.startsWith("/api/traffic-flow")) {
      const parsed = new URL(url, "http://127.0.0.1");
      const flow = await loadTrafficFlow({
        lat: parsed.searchParams.get("lat"),
        lon: parsed.searchParams.get("lon"),
        radiusMi: parsed.searchParams.get("radiusMi"),
        dataDir: DATA_DIR,
        allowedPlaces: await boardFlowPlaces(),
      });
      json(res, flow.statusCode, flow.body);
      return;
    }
    if (url.startsWith("/proxy/media")) {
      await proxyMedia(req, res, url);
      return;
    }
    const match = Object.entries(PROXY_ROUTES).find(([prefix]) => url.startsWith(prefix));
    if (match) {
      const [prefix, target] = match;
      await proxyData(req, res, prefix, target, url);
      return;
    }
    await serveStatic(req, res, url);
  } catch (err) {
    if (res.headersSent) return;
    json(res, 502, {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function runningAsServer() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (runningAsServer()) {
  if (!UNLOCK_PASSWORD) {
    console.error("CC_WEB_UNLOCK_PASSWORD is required");
    process.exit(1);
  }
  if (!fs.existsSync(ROOT)) {
    console.error(`Static root missing: ${ROOT} (build with VITE_PI_WEB=true first)`);
    process.exit(1);
  }

  await ensureDataDir();
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  server.listen(PORT, HOST, () => {
    console.log(`command-center-web listening on http://${HOST}:${PORT}`);
    console.log(`static root: ${ROOT}`);
    console.log(`board file: ${BOARD_FILE}`);
  });
}
