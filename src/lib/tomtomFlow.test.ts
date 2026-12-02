import assert from "node:assert/strict";
import {
  FLOW_COLORS,
  decodeFlowTileBase64,
  flowSpeedColor,
  flowStrokeWidth,
  roadsFromFlow,
} from "./tomtomFlow.ts";

const SAMPLE =
  "GqMBCgxUcmFmZmljIGZsb3cSEhIGAAABAQICGAIiBgkUKAo8UBIaEgYAAwEEAgUYAiIOCcgBoAEKKBMJCgoKEAwaDXRyYWZmaWNfbGV2ZWwaDHJvYWRfY2xvc3VyZRoJcm9hZF90eXBlIgkZ4XoUrkfh2j8iAjgBIgoKCE1vdG9yd2F5IgkZAAAAAAAA8D8iAjgAIgwKCkxvY2FsIHJvYWQogCB4Ag==";

assert.equal(flowSpeedColor(0.9, false), FLOW_COLORS.free);
assert.equal(flowSpeedColor(0.6, false), FLOW_COLORS.slow);
assert.equal(flowSpeedColor(0.4, false), FLOW_COLORS.heavy);
assert.equal(flowSpeedColor(0.2, false), FLOW_COLORS.jammed);
assert.equal(flowSpeedColor(0.1, false), FLOW_COLORS.stopped);
assert.equal(flowSpeedColor(0.95, true), FLOW_COLORS.stopped);
assert.equal(flowStrokeWidth("Motorway"), 3.6);
assert.equal(flowStrokeWidth("Major road"), 3);
assert.equal(flowStrokeWidth("Local road"), 2.2);

const decoded = decodeFlowTileBase64(SAMPLE, 7, 35, 48);
assert.equal(decoded.length, 3);
assert.equal(decoded[0].closed, true);
assert.equal(decoded[0].roadType, "Motorway");
assert.ok(Math.abs(decoded[0].level - 0.42) < 1e-9);

const tile = { status: "live" as const, tiles: [{ z: 7, x: 35, y: 48, pbf: SAMPLE }] };
const roads = roadsFromFlow(tile, decoded[0].points[0].lat, decoded[0].points[0].lon, 20);
assert.equal(roads.length, 3);
assert.ok(roads[0].level >= roads[roads.length - 1].level);
assert.equal(roads[roads.length - 1].closed, true);
assert.equal(roadsFromFlow(tile, 0, 0, 5).length, 0);
assert.equal(roadsFromFlow({ status: "needs-key", tiles: [] }, 40.475, -79.835, 80).length, 0);
