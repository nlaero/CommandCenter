import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cctvStillHeaders, isCctvStillRequest } from "./cctv-still.mjs";

assert.equal(isCctvStillRequest("/proxy/511pa/map/Cctv/55"), true);
assert.equal(isCctvStillRequest("/proxy/511pa/map/Cctv/55?t=2"), true);
assert.equal(isCctvStillRequest("/proxy/511pa/map/Cctv/55/extra"), false);
assert.equal(isCctvStillRequest("/proxy/511pa/List/GetData/Cameras?start=1"), false);
assert.equal(isCctvStillRequest("https://www.511pa.com/map/Cctv/55"), false);
assert.equal(isCctvStillRequest(""), false);
assert.deepEqual(cctvStillHeaders("image/jpeg"), {
  "cache-control": "no-store",
  "cdn-cache-control": "no-store",
  pragma: "no-cache",
  "content-type": "image/jpeg",
});
assert.equal("etag" in cctvStillHeaders("image/jpeg"), false);

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "server.mjs");
const dir = await mkdtemp(path.join(tmpdir(), "cctv-still-"));
const logPath = path.join(dir, "hits.jsonl");
const preloadPath = path.join(dir, "preload.mjs");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
await writeFile(path.join(dir, "index.html"), "<!doctype html><title>test</title>");
await writeFile(
  preloadPath,
  `import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logPath)};
const jpeg = Uint8Array.from(${JSON.stringify([...jpeg])});
globalThis.fetch = async (url, init) => {
  const target = String(url);
  const headers = init && init.headers ? init.headers : {};
  appendFileSync(logPath, JSON.stringify({
    url: target,
    cacheControl: headers["cache-control"] || "",
    ifNoneMatch: headers["if-none-match"] || "",
  }) + "\\n");
  let parsed;
  try { parsed = new URL(target); } catch { parsed = null; }
  const parts = parsed ? parsed.pathname.split("/") : [];
  const stillTarget = Boolean(
    parsed &&
    parsed.origin === "https://www.511pa.com" &&
    parts.length === 4 &&
    parts[1] === "map" &&
    parts[2] === "Cctv" &&
    /^[0-9]+$/.test(parts[3])
  );
  if (stillTarget && parsed.searchParams.get("t") === "304") {
    return new Response(null, { status: 304, headers: { etag: "\\"frozen\\"" } });
  }
  if (stillTarget) {
    return new Response(jpeg, {
      status: 200,
      headers: {
        "content-type": "image/jpeg",
        "cache-control": "max-age=60",
        etag: "\\"frame-1\\"",
        age: "19",
        expires: "Wed, 21 Oct 2099 07:28:00 GMT",
      },
    });
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "max-age=30", etag: "\\"list\\"" },
  });
};
`,
);

const port = 5875;
const child = spawn(process.execPath, ["--import", preloadPath, serverPath], {
  env: {
    ...process.env,
    CC_WEB_UNLOCK_PASSWORD: "test-unlock",
    CC_WEB_ROOT: dir,
    CC_WEB_DATA_DIR: path.join(dir, "data"),
    CC_WEB_HOST: "127.0.0.1",
    CC_WEB_PORT: String(port),
    CC_PENNDOT_USERNAME: "",
    CC_PENNDOT_PASSWORD: "",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
});

try {
  await waitFor(`http://127.0.0.1:${port}/api/health`, child, () => stderr);
  const still = await fetch(`http://127.0.0.1:${port}/proxy/511pa/map/Cctv/55?t=9`, {
    headers: { "if-none-match": "\"frame-1\"", "if-modified-since": "Wed, 01 Jan 2020 00:00:00 GMT" },
  });
  const bytes = Buffer.from(await still.arrayBuffer());
  assert.equal(still.status, 200);
  assert.equal(still.headers.get("cache-control"), "no-store");
  assert.equal(still.headers.get("cdn-cache-control"), "no-store");
  assert.equal(still.headers.get("pragma"), "no-cache");
  assert.equal(still.headers.get("content-type"), "image/jpeg");
  assert.equal(still.headers.get("etag"), null);
  assert.equal(still.headers.get("age"), null);
  assert.equal(still.headers.get("expires"), null);
  assert.deepEqual(bytes, jpeg);

  const next = await fetch(`http://127.0.0.1:${port}/proxy/511pa/map/Cctv/55?t=10`);
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("cache-control"), "no-store");
  await next.arrayBuffer();

  const stale = await fetch(`http://127.0.0.1:${port}/proxy/511pa/map/Cctv/55?t=304`);
  const staleText = await stale.text();
  assert.equal(stale.status, 502);
  assert.equal(stale.headers.get("cache-control"), "no-store");
  assert.equal(staleText.includes("not modified"), true);
  assert.equal(stale.headers.get("etag"), null);

  const list = await fetch(`http://127.0.0.1:${port}/proxy/511pa/List/GetData/Cameras?start=1`);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "max-age=30");
  assert.equal(list.headers.get("etag"), "\"list\"");
  await list.arrayBuffer();

  const extra = await fetch(`http://127.0.0.1:${port}/proxy/511pa/map/Cctv/55/extra`);
  assert.equal(extra.headers.get("cache-control"), "max-age=30");
  await extra.arrayBuffer();

  const { readFile } = await import("node:fs/promises");
  const hits = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    hits.map((hit) => hit.url),
    [
      "https://www.511pa.com/map/Cctv/55?t=9",
      "https://www.511pa.com/map/Cctv/55?t=10",
      "https://www.511pa.com/map/Cctv/55?t=304",
      "https://www.511pa.com/List/GetData/Cameras?start=1",
      "https://www.511pa.com/map/Cctv/55/extra",
    ],
  );
  assert.equal(hits[0].ifNoneMatch, "");
  assert.equal(hits[0].cacheControl, "no-cache");
  assert.equal(hits[1].cacheControl, "no-cache");
  assert.equal(hits[3].cacheControl, "");
} catch (err) {
  if (stderr) console.error(stderr);
  throw err;
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    if (child.exitCode != null) resolve(undefined);
    else child.once("exit", () => resolve(undefined));
  });
  await rm(dir, { recursive: true, force: true });
}

console.log("cctv-still.test.mjs ok");

async function waitFor(url, proc, readErr) {
  const started = Date.now();
  let last = "";
  while (Date.now() - started < 8000) {
    if (proc.exitCode != null) throw new Error(`server exited ${proc.exitCode}: ${readErr()}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
      last = String(response.status);
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start: ${last} ${readErr()}`);
}
