import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { penndotAccountConfigured, penndotEventUrl } from "./penndot-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "server.mjs");

const allowed = [
  ["/proxy/penndot/liveEvents", "https://eventsdata.dot.pa.gov/liveEvents"],
  ["/proxy/penndot/plannedEvents", "https://eventsdata.dot.pa.gov/plannedEvents"],
  ["/proxy/penndot/winterConditions", "https://eventsdata.dot.pa.gov/winterConditions"],
];
for (const [requestUrl, expected] of allowed) {
  const upstream = penndotEventUrl(requestUrl);
  assert.equal(upstream?.href, expected);
  assert.equal(upstream?.username, "");
  assert.equal(upstream?.password, "");
}

const rejected = [
  "/proxy/penndot@attacker.example/x",
  "/proxy/penndot.attacker.example/x",
  "/proxy/penndot/liveEvents/extra",
  "/proxy/penndot/liveEvents?next=https://attacker.example",
  "/proxy/penndot/liveEvents#frag",
  "/proxy/penndot\\@attacker.example/x",
  "https://attacker.example/liveEvents",
  "//attacker.example/proxy/penndot/liveEvents",
  "/proxy/penndot/liveEvents%2F..%2Fsecret",
  "/proxy/penndot/secret",
  "/proxy/511pa/map/Cctv/1",
  "/proxy/penndot/liveEvents/",
];
const rejectedOnServer = rejected.filter(
  (requestUrl) => requestUrl.startsWith("/proxy/penndot") && !requestUrl.includes("#") && !requestUrl.includes("\\"),
);
for (const requestUrl of rejected) {
  assert.equal(penndotEventUrl(requestUrl), null, requestUrl);
}

assert.equal(penndotAccountConfigured({ CC_PENNDOT_USERNAME: "road", CC_PENNDOT_PASSWORD: "secret" }), true);
assert.equal(penndotAccountConfigured({ CC_PENNDOT_USERNAME: "road", CC_PENNDOT_PASSWORD: "  " }), false);
assert.equal(penndotAccountConfigured({}), false);

const dir = await mkdtemp(path.join(tmpdir(), "penndot-proxy-"));
const logPath = path.join(dir, "hits.jsonl");
const preloadPath = path.join(dir, "preload.mjs");
await writeFile(path.join(dir, "index.html"), "<!doctype html><title>test</title>");
await writeFile(
  preloadPath,
  `import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(logPath)};
globalThis.fetch = async (url, init) => {
  const target = String(url);
  const headers = init && init.headers ? init.headers : {};
  const authorization = typeof headers.authorization === "string" ? headers.authorization : "";
  appendFileSync(logPath, JSON.stringify({
    url: target,
    hasAuth: authorization.length > 0,
    basic: authorization.startsWith("Basic "),
  }) + "\\n");
  if (target === "https://eventsdata.dot.pa.gov/liveEvents") {
    return new Response(null, { status: 302, headers: { location: "https://attacker.example/steal" } });
  }
  return new Response(JSON.stringify({ values: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
`,
);

const port = 5871;
const fakeUser = "server-account";
const fakePass = "server-secret";
const child = spawn(process.execPath, ["--import", preloadPath, serverPath], {
  env: {
    ...process.env,
    CC_WEB_UNLOCK_PASSWORD: "test-unlock",
    CC_WEB_ROOT: dir,
    CC_WEB_DATA_DIR: path.join(dir, "data"),
    CC_WEB_HOST: "127.0.0.1",
    CC_WEB_PORT: String(port),
    CC_PENNDOT_USERNAME: fakeUser,
    CC_PENNDOT_PASSWORD: fakePass,
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let stderr = "";
child.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
});

try {
  await waitFor(`http://127.0.0.1:${port}/api/health`, child, () => stderr);
  const status = await fetch(`http://127.0.0.1:${port}/api/penndot`);
  const statusText = await status.text();
  assert.equal(status.status, 200);
  assert.equal(statusText, JSON.stringify({ configured: true }));
  assert.equal(statusText.includes(fakeUser), false);
  assert.equal(statusText.includes(fakePass), false);

  for (const requestUrl of rejectedOnServer) {
    const response = await fetch(`http://127.0.0.1:${port}${requestUrl}`);
    assert.equal(response.status, 404, requestUrl);
    await response.arrayBuffer();
  }

  const planned = await fetch(`http://127.0.0.1:${port}/proxy/penndot/plannedEvents`);
  assert.equal(planned.status, 200);
  const winter = await fetch(`http://127.0.0.1:${port}/proxy/penndot/winterConditions`);
  assert.equal(winter.status, 200);
  const live = await fetch(`http://127.0.0.1:${port}/proxy/penndot/liveEvents`);
  assert.equal(live.status, 502);
  const liveBody = await live.text();
  assert.equal(liveBody.includes("attacker.example"), false);
  assert.equal(liveBody.includes(fakePass), false);

  const hits = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    hits.map((hit) => hit.url),
    [
      "https://eventsdata.dot.pa.gov/plannedEvents",
      "https://eventsdata.dot.pa.gov/winterConditions",
      "https://eventsdata.dot.pa.gov/liveEvents",
    ],
  );
  assert.ok(hits.every((hit) => hit.hasAuth && hit.basic));
  assert.equal(JSON.stringify(hits).includes(fakePass), false);
  assert.equal(JSON.stringify(hits).includes(fakeUser), false);
} catch (err) {
  if (stderr) console.error(stderr);
  throw err;
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    if (child.exitCode != null) resolve(undefined);
    else child.once("exit", () => resolve(undefined));
  });
}

const savedLog = path.join(dir, "saved-hits.jsonl");
const savedPreload = path.join(dir, "saved-preload.mjs");
await writeFile(
  savedPreload,
  `import { appendFileSync } from "node:fs";
const logPath = ${JSON.stringify(savedLog)};
globalThis.fetch = async (url, init) => {
  const target = String(url);
  const headers = init && init.headers ? init.headers : {};
  const authorization = typeof headers.authorization === "string" ? headers.authorization : "";
  appendFileSync(logPath, JSON.stringify({ url: target, authorization }) + "\\n");
  return new Response(JSON.stringify({ values: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
`,
);
const savedPort = 5872;
const savedChild = spawn(process.execPath, ["--import", savedPreload, serverPath], {
  env: {
    ...process.env,
    CC_WEB_UNLOCK_PASSWORD: "test-unlock",
    CC_WEB_ROOT: dir,
    CC_WEB_DATA_DIR: path.join(dir, "data-saved"),
    CC_WEB_HOST: "127.0.0.1",
    CC_WEB_PORT: String(savedPort),
    CC_PENNDOT_USERNAME: "",
    CC_PENNDOT_PASSWORD: "",
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let savedErr = "";
savedChild.stderr.on("data", (chunk) => {
  savedErr += chunk.toString();
});
try {
  await waitFor(`http://127.0.0.1:${savedPort}/api/health`, savedChild, () => savedErr);
  const bare = await fetch(`http://127.0.0.1:${savedPort}/api/penndot`);
  assert.equal(await bare.text(), JSON.stringify({ configured: false }));
  const missing = await fetch(`http://127.0.0.1:${savedPort}/proxy/penndot/liveEvents`);
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get("x-cc-auth"), "missing");
  const attacked = await fetch(`http://127.0.0.1:${savedPort}/proxy/penndot@attacker.example/x`, {
    headers: { authorization: "Basic c2F2ZWQ6c2VjcmV0" },
  });
  assert.equal(attacked.status, 404);
  const saved = await fetch(`http://127.0.0.1:${savedPort}/proxy/penndot/liveEvents`, {
    headers: { authorization: "Basic c2F2ZWQ6c2VjcmV0" },
  });
  assert.equal(saved.status, 200);
  const savedHits = (await readFile(savedLog, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(savedHits, [
    {
      url: "https://eventsdata.dot.pa.gov/liveEvents",
      authorization: "Basic c2F2ZWQ6c2VjcmV0",
    },
  ]);
} catch (err) {
  if (savedErr) console.error(savedErr);
  throw err;
} finally {
  savedChild.kill("SIGTERM");
  await new Promise((resolve) => {
    if (savedChild.exitCode != null) resolve(undefined);
    else savedChild.once("exit", () => resolve(undefined));
  });
  await rm(dir, { recursive: true, force: true });
}

console.log("penndot-proxy.test.mjs ok");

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
