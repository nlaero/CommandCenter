import assert from "node:assert/strict";
import {
  WEATHER_IMAGE_REFRESH_MS,
  formatImageTime,
  httpDateToUnix,
  versionedImageUrl,
  weatherImageStamps,
} from "./weatherImage.ts";

assert.equal(WEATHER_IMAGE_REFRESH_MS, 60_000);

assert.equal(httpDateToUnix("Wed, 02 Dec 2026 03:41:08 GMT"), 1_796_182_868);
assert.equal(httpDateToUnix(""), undefined);
assert.equal(httpDateToUnix("not a date"), undefined);

assert.equal(
  versionedImageUrl("https://cdn.example/latest.jpg", 1_796_182_868),
  "https://cdn.example/latest.jpg?v=1796182868",
);
assert.equal(versionedImageUrl("https://cdn.example/latest.jpg", undefined), "https://cdn.example/latest.jpg");

// 2026-12-02 03:40:00 UTC is 10:40 PM on Dec 1 in New York.
assert.equal(formatImageTime(1_796_182_800, "en-US", "America/New_York"), "Dec 1, 10:40 PM");
assert.equal(formatImageTime(undefined, "en-US", "America/New_York"), null);

const both = weatherImageStamps({
  overlay: "both",
  radarTime: 1_796_182_800,
  satelliteTime: 1_796_182_868,
  locale: "en-US",
  timeZone: "America/New_York",
});
assert.deepEqual(
  both.map((stamp) => `${stamp.label} ${stamp.text}`),
  ["Radar Dec 1, 10:40 PM", "Satellite Dec 1, 10:41 PM"],
);
assert.deepEqual(
  weatherImageStamps({ overlay: "radar", radarTime: 1_796_182_800, satelliteTime: 1_796_182_868, locale: "en-US", timeZone: "UTC" }).map(
    (stamp) => stamp.kind,
  ),
  ["radar"],
);
assert.deepEqual(
  weatherImageStamps({ overlay: "satellite", satelliteTime: 1_796_182_868, locale: "en-US", timeZone: "UTC" }).map(
    (stamp) => stamp.kind,
  ),
  ["satellite"],
);
assert.deepEqual(weatherImageStamps({ overlay: "none", radarTime: 1_796_182_800, satelliteTime: 1_796_182_868 }), []);
assert.deepEqual(weatherImageStamps({ overlay: "both", radarTime: 1_796_182_800 }), [
  { kind: "radar", label: "Radar", text: formatImageTime(1_796_182_800)! },
]);
