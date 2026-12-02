import assert from "node:assert/strict";
import { trafficEventsToBoardAlerts } from "./boardAlerts.ts";
import { concealPenndotLogin, isPenndotLoginField, serverPenndotBlurb } from "./penndotAccount.ts";
import {
  activeTrafficEvents,
  arrivingCameraAlert,
  CAMERA_ALERT_MILES,
  clearPenndotEventCache,
  collectTraffic,
  compassNetworks,
  fetchPenndotEventPayload,
  fetchTrafficPayload,
  feedsFor,
  milesBetween,
  regionBounds,
  REGION_MILES,
  TRAFFIC_STILL_REFRESH_MS,
  trafficStillSrc,
  zoomToFit,
  type CameraAlertWatch,
} from "./traffic.ts";
import type { TrafficCamera, TrafficEvent } from "../types.ts";

function hoursAgoStamp(hours: number): string {
  const when = new Date(Date.now() - hours * 60 * 60 * 1000);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(when).map((part) => [part.type, part.value]));
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
}

const recentPenndot = hoursAgoStamp(1);

function easternDate(offsetDays: number): string {
  const when = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(when).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function recentAmPm(): string {
  const when = new Date(Date.now() - 60 * 60 * 1000);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h12",
  });
  const parts = Object.fromEntries(fmt.formatToParts(when).map((part) => [part.type, part.value]));
  const marker = (parts.dayPeriod ?? "AM").toUpperCase() === "PM" ? "PM" : "AM";
  return `${Number(parts.month)}/${Number(parts.day)}/${parts.year} ${Number(parts.hour)}:${parts.minute} ${marker}`;
}

const pennHills = { lat: 40.475, lon: -79.835 };
const pennBounds = regionBounds(pennHills.lat, pennHills.lon);
const pennFeeds = feedsFor(pennBounds);

assert.ok(pennFeeds.includes("penndot"));
assert.ok(pennFeeds.includes("ohgo"));
assert.ok(!pennFeeds.includes("iowa"));
assert.ok(!pennFeeds.includes("open511"));
assert.ok(!pennFeeds.includes("compass"));
assert.deepEqual(compassNetworks(pennBounds), []);

const baltimore = feedsFor(regionBounds(39.29, -76.61));
assert.ok(baltimore.includes("chart"));
assert.ok(baltimore.includes("penndot"));
assert.ok(!baltimore.includes("iowa"));

assert.deepEqual(feedsFor(regionBounds(41.59, -93.62)), ["iowa"]);
assert.deepEqual(feedsFor(regionBounds(49.25, -123.12)), ["open511"]);
assert.deepEqual(feedsFor(regionBounds(43.66, -70.26)), ["compass"]);
assert.deepEqual(compassNetworks(regionBounds(43.66, -70.26)), ["Maine", "NewHampshire", "Vermont"]);
assert.deepEqual(feedsFor(regionBounds(39.74, -104.99)), []);

const far = { lat: pennHills.lat - 2.2, lon: pennHills.lon };
assert.ok(milesBetween(pennHills.lat, pennHills.lon, far.lat, far.lon) > REGION_MILES);

const fitted = zoomToFit(pennBounds, 640, 420);
const nw = { x: 0, y: 0 };
void nw;
assert.ok(fitted.zoom >= 3 && fitted.zoom <= 11);
assert.ok(Math.abs(fitted.lat - pennHills.lat) < 0.2);

const penndot = collectTraffic({
  ...pennHills,
  label: "Penn Hills, Pennsylvania",
  secrets: { penndotUser: "road", penndotPassword: "secret", ohgoKey: "key" },
  bodies: {
    penndotEvents: {
      json: {
        Values: [
          {
            EventID: 581,
            EventType: "roadwork",
            Facility: "HITE RD",
            Direction: "eastbound",
            FromLocLatLong: "40.566278,-79.795637",
            ToLocLatLong: "40.570501,-79.790632",
            LaneStatus: "lane restriction",
            Description: "Roadwork on HITE RD eastbound. There is a lane restriction.",
            LastUpdate: recentPenndot,
            ActualDateTimeOpened: "",
          },
          {
            EventID: 16,
            EventType: "roadwork",
            Facility: "PA 380",
            FromLocLatLong: "40.480000,-79.840000",
            LaneStatus: "lane restriction",
            Description: "Roadwork last touched two days ago.",
            LastUpdate: "2019-08-27 14:31:55",
          },
          {
            EventID: 17,
            EventType: "crash",
            Facility: "I-376",
            FromLocLatLong: "40.470000,-79.830000",
            LaneStatus: "closed",
            Description: "Closure that is still active.",
            LastUpdate: "2019-08-27 14:31:55",
            ActualDateTimeOpened: "",
          },
          {
            EventID: 18,
            EventType: "crash",
            Facility: "US 22",
            FromLocLatLong: "40.460000,-79.820000",
            LaneStatus: "lane restriction",
            Description: "Crash the feed marked cleared.",
            LastUpdate: recentPenndot,
            EventStatus: "Cleared",
          },
          {
            EventID: 19,
            EventType: "disabled vehicle",
            Facility: "PA 8",
            FromLocLatLong: "40.490000,-79.850000",
            LaneStatus: "traffic disruption",
            Description: "Disruption with no timestamp.",
          },
          {
            EventID: 9,
            EventType: "crash",
            Facility: "I-76",
            FromLocLatLong: "41.900000,-77.000000",
            LaneStatus: "closed",
            Description: "Too far east to be in this region.",
          },
          {
            EventID: 10,
            EventType: "crash",
            Facility: "US 22",
            FromLocLatLong: "40.450000,-79.800000",
            LaneStatus: "open",
            ActualDateTimeOpened: "2019-08-27 15:00:00",
            Description: "Reopened crash.",
          },
          {
            EventID: 11,
            EventType: "disabled vehicle",
            Facility: "PA 8",
            FromLocLatLong: "40.480000,-79.840000",
            LaneStatus: "shoulder closed",
            Description: "Disabled vehicle on the shoulder.",
            LastUpdate: recentPenndot,
          },
        ],
      },
    },
    penndotWinter: {
      json: {
        Values: [
          {
            RoadSectionID: 1,
            Facility: "I-376",
            CountyName: "ALLEGHENY",
            Condition: "Clear",
            FromLocLatLong: "40.470000,-79.850000",
            ToLocLatLong: "40.490000,-79.820000",
          },
          {
            RoadSectionID: 2,
            Facility: "I-79",
            CountyName: "ALLEGHENY",
            Condition: "Icy",
            FromLocLatLong: "40.520000,-80.020000",
            ToLocLatLong: "40.560000,-80.080000",
            LastUpdate: "2026-01-15 06:00",
          },
          {
            RoadSectionID: 3,
            Facility: "US 30",
            Condition: "Wet with Freezing Conditions",
            FromLocLatLong: "40.430000,-79.900000",
            ToLocLatLong: "40.440000,-79.880000",
            LastUpdate: recentPenndot,
          },
          {
            RoadSectionID: 6,
            Facility: "PA 8",
            Condition: "Icy",
            FromLocLatLong: "40.455000,-79.810000",
            ToLocLatLong: "40.460000,-79.800000",
            LastUpdate: "04/10/2016 08:21 AM",
          },
          {
            RoadSectionID: 7,
            Facility: "PA 380",
            Condition: "Snow Covered",
            FromLocLatLong: "40.465000,-79.815000",
            ToLocLatLong: "40.468000,-79.810000",
            LastUpdate: recentAmPm(),
          },
        ],
      },
    },
    penndotPlanned: {
      json: {
        Values: [
          {
            EventID: 20,
            EventType: "roadwork",
            Facility: "PA 380",
            FromLocLatLong: "40.481000,-79.841000",
            LaneStatus: "lane restriction",
            Description: "Planned work from last year.",
            CreateTime: "2019-08-01 08:00:00",
            LastUpdate: "2019-08-27 14:31:55",
          },
          {
            EventID: 21,
            EventType: "special event",
            Facility: "PA 28",
            FromLocLatLong: "40.500000,-79.900000",
            LaneStatus: "Closed",
            Description: "Planned closure that is still listed.",
            LastUpdate: "2019-08-27 14:31:55",
          },
          {
            EventID: 22,
            EventType: "special event",
            Facility: "Butler St",
            FromLocLatLong: "40.485000,-79.845000",
            LaneStatus: "Closed",
            Description: "Closure whose plan includes today.",
            LastUpdate: "2019-08-27 14:31:55",
            EventRepetitionDetails: {
              StartDate: easternDate(-1),
              EndDate: easternDate(1),
              Occurs: "daily",
            },
          },
          {
            EventID: 23,
            EventType: "special event",
            Facility: "Frankstown Rd",
            FromLocLatLong: "40.475000,-79.850000",
            LaneStatus: "Closed",
            Description: "Plan that already ended.",
            LastUpdate: recentPenndot,
            EventRepetitionDetails: {
              StartDate: "2016-09-01",
              EndDate: "2016-09-04",
              Occurs: "daily",
            },
          },
        ],
      },
    },
    ohgoIncidents: {
      json: {
        Results: [
          {
            Id: "oh-1",
            Latitude: 40.9,
            Longitude: -80.7,
            RouteName: "I-80",
            Direction: "Westbound",
            Category: "Accident",
            RoadStatus: "Partial Closure",
            Description: "Crash on I-80 westbound.",
          },
          {
            Id: "oh-far",
            Latitude: 41.5,
            Longitude: -83.0,
            Description: "Far Ohio crash.",
            RoadStatus: "Closed",
          },
        ],
      },
    },
    ohgoDelays: {
      json: {
        Results: [
          {
            Id: "delay-1",
            Latitude: 40.85,
            Longitude: -80.55,
            RouteName: "I-76",
            DelayTime: 12,
            CurrentAvgSpeed: 25,
            NormalAvgSpeed: 65,
            Description: "Slowdown on I-76.",
          },
          {
            Id: "delay-small",
            Latitude: 40.8,
            Longitude: -80.5,
            RouteName: "I-680",
            DelayTime: 1,
            CurrentAvgSpeed: 62,
            NormalAvgSpeed: 65,
            Description: "Small slowdown.",
          },
        ],
      },
    },
  },
});

assert.equal(penndot.traffic.label, "Penn Hills, Pennsylvania");
assert.equal(penndot.traffic.radiusMi, 80);
assert.equal(penndot.traffic.routineOmitted, 1);
const byId = Object.fromEntries(penndot.traffic.events.map((event) => [event.id, event]));
assert.equal(byId["penndot:581"]?.affectsTravel, true);
assert.equal(byId["penndot:581"]?.severity, "warn");
assert.equal(byId["penndot:581"]?.kind, "roadwork");
assert.equal(byId["penndot:9"], undefined);
assert.equal(byId["penndot:10"], undefined);
assert.equal(byId["penndot:11"]?.affectsTravel, false);
assert.equal(byId["penndot:16"], undefined);
assert.equal(byId["penndot:17"]?.kind, "closure");
assert.equal(byId["penndot:18"], undefined);
assert.equal(byId["penndot:19"], undefined);
assert.equal(byId["penndot:20"], undefined);
assert.equal(byId["penndot:21"], undefined);
assert.equal(byId["penndot:22"]?.kind, "closure");
assert.equal(byId["penndot:23"], undefined);
assert.equal(byId["penndot-winter:2"], undefined);
assert.equal(byId["penndot-winter:3"]?.severity, "warn");
assert.equal(byId["penndot-winter:6"], undefined);
assert.equal(byId["penndot-winter:7"]?.severity, "warn");
assert.equal(byId["ohgo:oh-1"]?.affectsTravel, true);
assert.equal(byId["ohgo:oh-far"], undefined);
assert.equal(byId["ohgo-delay:delay-1"]?.severity, "alert");
assert.equal(byId["ohgo-delay:delay-1"]?.kind, "delay");
assert.equal(byId["ohgo-delay:delay-small"]?.affectsTravel, false);
assert.ok(penndot.attribution.includes("PennDOT 511"));
assert.ok(penndot.attribution.includes("OHGO"));
assert.ok(penndot.attribution.includes("Esri basemap"));

const alerts = trafficEventsToBoardAlerts({
  sourceId: "src",
  sourceType: "traffic.roads",
  sourceLabel: "Traffic",
  events: penndot.traffic.events,
});
assert.ok(alerts.some((alert) => alert.id === "src::penndot:581"));
assert.ok(alerts.some((alert) => alert.id === "src::penndot:17"));
assert.ok(alerts.some((alert) => alert.id === "src::penndot:22"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot:21"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot:19"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot-winter:2"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot-winter:6"));
assert.ok(alerts.some((alert) => alert.id === "src::ohgo-delay:delay-1" && alert.severity === "alert"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot:11"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot:16"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot:18"));
assert.ok(!alerts.some((alert) => alert.id === "src::penndot:20"));

const clearedNext = collectTraffic({
  ...pennHills,
  secrets: { penndotUser: "road", penndotPassword: "secret" },
  bodies: {
    penndotEvents: {
      json: {
        Values: [
          {
            EventID: 581,
            EventType: "roadwork",
            Facility: "HITE RD",
            FromLocLatLong: "40.566278,-79.795637",
            LaneStatus: "lane restriction",
            Description: "Roadwork on HITE RD.",
            LastUpdate: recentPenndot,
          },
        ],
      },
    },
  },
});
assert.equal(clearedNext.traffic.events.find((event) => event.id === "penndot:17"), undefined);
assert.equal(clearedNext.traffic.events.find((event) => event.id === "penndot:21"), undefined);
assert.ok(clearedNext.traffic.events.some((event) => event.id === "penndot:581"));
assert.ok(!alerts.some((alert) => alert.id === "src::ohgo-delay:delay-small"));

const needsCreds = collectTraffic({ ...pennHills });
assert.ok(needsCreds.traffic.feeds.some((feed) => feed.id === "penndot" && feed.status === "needs-credentials"));
assert.ok(!needsCreds.traffic.feeds.some((feed) => feed.id === "ohgo"));
assert.match(needsCreds.note, /PennDOT username/);
assert.doesNotMatch(needsCreds.note, /OHGO/);
assert.match(needsCreds.note, /80-mile radius/);
assert.deepEqual(needsCreds.traffic.cameras, []);
assert.equal(needsCreds.traffic.events.length, 0);

const none = collectTraffic({ lat: 39.74, lon: -104.99 });
assert.equal(none.traffic.feeds.length, 0);
assert.match(none.note, /No free real-time incident feed/);
assert.equal(none.attribution, "Esri basemap");

const chart = collectTraffic({
  lat: 39.29,
  lon: -76.61,
  bodies: {
    chartEvents: {
      json: {
        data: [
          {
            id: "signal",
            type: 249,
            description: "Action Event @ MD 77",
            lat: 39.3,
            lon: -76.6,
            incidentType: "Other",
            trafficAlert: false,
            lanes: [],
          },
          {
            id: "crash",
            type: 2,
            description: "Incident @ I-95",
            lat: 39.3,
            lon: -76.62,
            incidentType: "Personal Injury",
            county: "Baltimore",
            direction: "North",
            trafficAlert: true,
            lanes: [{ laneDescription: "L1", laneType: "Traffic Lane", laneStatus: "closed" }],
            lanesStatus: "1 lane closed",
            lastCachedDataUpdateTime: 1794641593000,
          },
        ],
      },
    },
    chartClosures: {
      json: {
        data: [
          {
            id: "ramp",
            description: "Active Closure @ US-15",
            lat: 39.4,
            lon: -77.4,
            county: "Frederick",
            closureStartDate: -1,
            lanesClosed: "ramp closed",
            lanes: [
              { laneDescription: "Rt OffRamp", laneType: "Right Off Ramp", laneStatus: "closed" },
              { laneDescription: "L1", laneType: "Traffic Lane", laneStatus: "open" },
            ],
          },
          {
            id: "shoulder",
            description: "Shoulder only",
            lat: 39.2,
            lon: -76.7,
            closureStartDate: -1,
            lanes: [{ laneDescription: "RS", laneType: "Shoulder", laneStatus: "closed" }],
          },
        ],
      },
    },
  },
});
const chartIds = chart.traffic.events.map((event) => event.id);
assert.ok(!chartIds.includes("chart:signal"));
assert.equal(chart.traffic.events.find((event) => event.id === "chart:crash")?.affectsTravel, true);
assert.equal(chart.traffic.events.find((event) => event.id === "chart-closure:ramp")?.severity, "warn");
assert.ok(!chartIds.includes("chart-closure:shoulder"));
assert.ok(chart.traffic.feeds.some((feed) => feed.id === "chart" && feed.status === "live"));

const iowa = collectTraffic({
  lat: 41.6,
  lon: -93.6,
  bodies: {
    iowaEvents: {
      json: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-93.6, 41.6] },
            properties: {
              ID: "IA-1",
              STYLE: "closure",
              headline: "I-80 closed",
              phrase: "Closed",
              Route: "I-80",
              linktxt: "https://511ia.org/event/IA-1",
            },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-93.61, 41.61] },
            properties: { ID: "IA-later", STYLE: "future_event", headline: "Next month" },
          },
        ],
      },
    },
    iowaConditions: {
      json: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "LineString", coordinates: [[-93.6, 41.6], [-93.59, 41.6]] },
            properties: {
              SEGMENT_ID: 9,
              ROAD_CONDITION: "Seasonal",
              PRIMARY_LATITUDE: 41.6,
              PRIMARY_LONGITUDE: -93.6,
              ROUTE_NAME: "I-35",
            },
          },
          {
            type: "Feature",
            geometry: { type: "LineString", coordinates: [[-93.62, 41.62]] },
            properties: {
              SEGMENT_ID: 10,
              ROAD_CONDITION: "Ice",
              PRIMARY_LATITUDE: 41.62,
              PRIMARY_LONGITUDE: -93.62,
              ROUTE_NAME: "US 65",
            },
          },
        ],
      },
    },
  },
});
assert.equal(iowa.traffic.events.find((event) => event.id === "iowa:IA-1")?.severity, "alert");
assert.equal(iowa.traffic.events.find((event) => event.id === "iowa:IA-1")?.detailUrl, "https://511ia.org/event/IA-1");
assert.ok(!iowa.traffic.events.some((event) => event.id.includes("later")));
assert.equal(iowa.traffic.routineOmitted, 1);
assert.equal(iowa.traffic.events.find((event) => event.id === "iowa-road:10")?.kind, "condition");

const bc = collectTraffic({
  lat: 49.25,
  lon: -123.12,
  bodies: {
    open511: {
      json: {
        events: [
          {
            id: "drivebc.ca/rest",
            headline: "CONSTRUCTION",
            severity: "MINOR",
            event_type: "CONSTRUCTION",
            description: "Rest area closed.",
            geography: { type: "Point", coordinates: [-123.1, 49.25] },
            roads: [{ name: "Highway 1", direction: "BOTH", state: "ALL_LANES_OPEN" }],
            url: "https://api.open511.gov.bc.ca/events/drivebc.ca/rest",
          },
          {
            id: "drivebc.ca/shut",
            headline: "CLOSED",
            severity: "MAJOR",
            event_type: "INCIDENT",
            description: "Highway closed.",
            geography: { type: "LineString", coordinates: [[-123.2, 49.28], [-123.05, 49.22]] },
            roads: [{ name: "Highway 99", state: "CLOSED" }],
          },
          {
            id: "drivebc.ca/far",
            headline: "INCIDENT",
            severity: "MAJOR",
            event_type: "INCIDENT",
            geography: { type: "Point", coordinates: [-120, 51] },
            roads: [{ state: "CLOSED" }],
          },
        ],
      },
    },
  },
});
assert.equal(bc.traffic.events.find((event) => event.id === "open511:drivebc.ca/rest")?.affectsTravel, false);
assert.equal(bc.traffic.events.find((event) => event.id === "open511:drivebc.ca/shut")?.severity, "alert");
assert.ok(!bc.traffic.events.some((event) => event.id.includes("far")));

const maine = collectTraffic({
  lat: 43.66,
  lon: -70.26,
  bodies: {
    compass: {
      text: `<status xmlns="http://its.gov/c2c_icd"><incidentData><incident id="ME26-003760"><desc>Brunswick Route 1 northbound Right Lane closed due to Bridge Maintenance use caution and expect delays</desc><startLocation><lat>43813515</lat><lon>-70303726</lon><roadway>US-1 SB</roadway><direction>South</direction></startLocation><status>Verified</status><severity>Medium</severity><affectedLanesDescription>Right lane closed</affectedLanesDescription><affectedLanes2><lane><isBlocked>true</isBlocked></lane></affectedLanes2></incident><incident id="ME-cleared"><desc>Cleared earlier</desc><lat>43660000</lat><lon>-70260000</lon><status>Cleared</status></incident></incidentData></status>`,
    },
  },
});
const lane = maine.traffic.events.find((event) => event.id === "compass:ME26-003760");
assert.ok(lane);
assert.equal(lane?.affectsTravel, true);
assert.ok(Math.abs((lane?.lat ?? 0) - 43.813515) < 0.0001);
assert.ok(Math.abs((lane?.lon ?? 0) + 70.303726) < 0.0001);
assert.ok(!maine.traffic.events.some((event) => event.id.includes("cleared")));

const refused = collectTraffic({
  ...pennHills,
  secrets: { penndotUser: "road", penndotPassword: "nope" },
  bodies: {
    penndotEvents: { error: "refused the saved credentials." },
    penndotWinter: { error: "refused the saved credentials." },
  },
});
assert.equal(refused.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "error");
assert.match(refused.traffic.feeds.find((feed) => feed.id === "penndot")?.detail ?? "", /refused/);
assert.doesNotMatch(refused.note, /nope/);

const nearEvent = {
  EventID: 581,
  EventType: "roadwork",
  Facility: "HITE RD",
  FromLocLatLong: "40.566278,-79.795637",
  LaneStatus: "lane restriction",
  Description: "Roadwork on HITE RD.",
  LastUpdate: recentPenndot,
};
const farEvent = {
  EventID: 9,
  EventType: "crash",
  Facility: "I-76",
  FromLocLatLong: "41.900000,-77.000000",
  LaneStatus: "closed",
  Description: "Too far east to be in a short radius.",
  ActualDateTimeOpened: "",
};
const tight = collectTraffic({
  ...pennHills,
  radiusMi: 5,
  secrets: { penndotUser: "road", penndotPassword: "secret" },
  bodies: { penndotEvents: { json: { Values: [nearEvent, farEvent] } } },
});
assert.equal(tight.traffic.radiusMi, 5);
assert.equal(tight.traffic.events.find((event) => event.id === "penndot:581"), undefined);
assert.match(tight.note, /5-mile radius/);
const wide = collectTraffic({
  ...pennHills,
  radiusMi: 200,
  secrets: { penndotUser: "road", penndotPassword: "secret" },
  bodies: {
    penndotEvents: { json: { Values: [nearEvent, farEvent] } },
    penndotCameras: {
      json: {
        data: [
          {
            id: 100,
            visible: true,
            location: "I-376 @ Penn Hills",
            roadway: "I-376",
            county: "Allegheny",
            latLng: { geography: { wellKnownText: "POINT (-79.835 40.475)" } },
            images: [{ id: 55, imageUrl: "/map/Cctv/55", description: "Eastbound", blocked: false }],
          },
          {
            id: 101,
            visible: true,
            location: "Far camera",
            latLng: { geography: { wellKnownText: "POINT (-78.9 41.3)" } },
            images: [{ id: 57, imageUrl: "/map/Cctv/57", blocked: false }],
          },
        ],
      },
    },
  },
});
assert.equal(wide.traffic.radiusMi, 200);
assert.ok(wide.traffic.events.some((event) => event.id === "penndot:581"));
assert.ok(wide.traffic.events.some((event) => event.id === "penndot:9"));
assert.equal(wide.traffic.cameras.length, 2);
assert.equal(wide.traffic.cameras[0]?.id, "penndot-cam:100");
assert.equal(wide.traffic.cameras[0]?.views[0]?.imageUrl, "https://www.511pa.com/map/Cctv/55");
assert.match(wide.note, /opened from the list/);
assert.ok(wide.attribution.includes("511PA cameras"));

const liveShape = collectTraffic({
  ...pennHills,
  secrets: { penndotUser: "road", penndotPassword: "secret" },
  only: "penndot",
  cameras: false,
  bodies: {
    penndotEvents: {
      json: {
        values: [
          {
            eventID: 581,
            eventType: "roadwork",
            facility: "HITE RD",
            direction: "eastbound",
            fromLocLatLong: "40.566278,-79.795637",
            toLocLatLong: "40.570501,-79.790632",
            laneStatus: "Lane Restriction",
            description: "Roadwork on HITE RD eastbound.",
            lastUpdate: recentPenndot,
            actualDateTimeOpened: "",
          },
          {
            eventID: 12,
            eventType: "special event",
            facility: "PA 28",
            fromLocLatLong: "40.50,-79.90",
            laneStatus: "Closed",
            description: "Closed for an event.",
            actualDateTimeOpened: "",
          },
          {
            eventID: 13,
            eventType: "other incident",
            facility: "I-79",
            fromLocLatLong: "40.48,-79.84",
            laneStatus: "hauler restriction",
            description: "Hauler restriction on I-79.",
            lastUpdate: recentPenndot,
          },
          {
            eventID: 14,
            eventType: "incident cleared",
            facility: "US 22",
            fromLocLatLong: "40.45,-79.80",
            laneStatus: "open",
            description: "Cleared",
          },
        ],
      },
    },
    penndotPlanned: {
      json: {
        values: [
          {
            eventID: 581,
            eventType: "roadwork",
            facility: "HITE RD",
            fromLocLatLong: "40.566278,-79.795637",
            laneStatus: "Closed",
            description: "Duplicate of the live event.",
          },
          {
            eventID: 15,
            eventType: "special event",
            facility: "PA 8",
            fromLocLatLong: "40.49,-79.86",
            laneStatus: "Closed",
            description: "Planned closure.",
            lastUpdate: recentPenndot,
          },
        ],
      },
    },
    penndotWinter: {
      json: {
        values: [
          {
            roadSectionID: 4,
            facility: "I-80",
            condition: "Clear",
            conditionID: 1,
            fromLocLatLong: "40.50,-79.90",
            toLocLatLong: "40.51,-79.88",
          },
          {
            roadSectionID: 5,
            facility: "I-79",
            condition: "Snow Packed/Significant Snow Cover",
            conditionID: 4,
            fromLocLatLong: "40.52,-80.02",
            toLocLatLong: "40.56,-80.08",
            lastUpdate: recentPenndot,
          },
        ],
      },
    },
  },
});
const liveById = Object.fromEntries(liveShape.traffic.events.map((event) => [event.id, event]));
assert.equal(liveById["penndot:581"]?.kind, "roadwork");
assert.equal(liveById["penndot:581"]?.severity, "warn");
assert.equal(liveShape.traffic.events.filter((event) => event.id === "penndot:581").length, 1);
assert.equal(liveById["penndot:12"]?.kind, "closure");
assert.equal(liveById["penndot:12"]?.severity, "alert");
assert.equal(liveById["penndot:13"]?.affectsTravel, true);
assert.equal(liveById["penndot:14"], undefined);
assert.equal(liveById["penndot:15"]?.kind, "closure");
assert.equal(liveById["penndot-winter:4"], undefined);
assert.equal(liveById["penndot-winter:5"]?.severity, "alert");
assert.equal(liveShape.traffic.routineOmitted, 1);
assert.deepEqual(liveShape.traffic.cameras, []);
assert.ok(!liveShape.traffic.feeds.some((feed) => feed.id === "ohgo"));

const outside = await fetchPenndotEventPayload(
  { lat: 39.74, lon: -104.99, label: "Denver" },
  {},
  80,
  async () => {
    throw new Error("should not fetch");
  },
);
assert.match(outside.note, /does not reach Pennsylvania/);
assert.equal(outside.traffic.events.length, 0);
assert.equal(outside.traffic.cameras.length, 0);

function headerAuth(init?: RequestInit): string {
  const headers = init?.headers;
  if (!headers || headers instanceof Headers || Array.isArray(headers)) return "";
  const value = headers.authorization ?? headers.Authorization;
  return typeof value === "string" ? value : "";
}

function jsonResponse(status: number, body: unknown, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

const missingAuth = () => new Response(null, { status: 401, headers: { "x-cc-auth": "missing" } });
const refusedAuth = () => new Response(null, { status: 401 });
const liveEventBody = {
  values: [
    {
      eventID: 581,
      eventType: "roadwork",
      facility: "HITE RD",
      fromLocLatLong: "40.566278,-79.795637",
      laneStatus: "Lane Restriction",
      description: "Roadwork on HITE RD.",
      lastUpdate: recentPenndot,
    },
  ],
};

function penndotGet(mode: "server" | "missing" | "saved" | "refused") {
  clearPenndotEventCache();
  const calls: Array<{ url: string; authorization: string }> = [];
  const get = async (url: string, init?: RequestInit) => {
    const authorization = headerAuth(init);
    calls.push({ url, authorization });
    if (url.startsWith("/proxy/511pa")) return jsonResponse(200, { data: [], recordsTotal: 0 });
    if (mode === "server") return jsonResponse(200, liveEventBody);
    if (mode === "missing") return missingAuth();
    if (!authorization) return missingAuth();
    if (mode === "refused") return refusedAuth();
    return jsonResponse(200, liveEventBody);
  };
  return { get, calls };
}

const savedSecrets = { "penndot.username": "panel-user", "penndot.password": "panel-secret" };

const serverHeld = penndotGet("server");
const fromServer = await fetchPenndotEventPayload(pennHills, savedSecrets, 80, serverHeld.get, true);
assert.equal(fromServer.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "live");
assert.ok(fromServer.traffic.events.some((event) => event.id === "penndot:581"));
assert.ok(serverHeld.calls.every((call) => call.authorization === ""));
assert.equal(serverHeld.calls.filter((call) => call.url.startsWith("/proxy/penndot/")).length, 3);
assert.doesNotMatch(fromServer.note, /panel-secret/);

const fallback = penndotGet("saved");
const fromSaved = await fetchPenndotEventPayload(pennHills, savedSecrets, 80, fallback.get, true);
assert.equal(fromSaved.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "live");
assert.ok(fromSaved.traffic.events.some((event) => event.id === "penndot:581"));
const eventCalls = fallback.calls.filter((call) => call.url.startsWith("/proxy/penndot/"));
assert.equal(eventCalls.length, 6);
assert.ok(eventCalls.slice(0, 3).every((call) => call.authorization === ""));
assert.ok(eventCalls.slice(3).every((call) => call.authorization.startsWith("Basic ")));
assert.doesNotMatch(fromSaved.note, /panel-secret/);

const noAccount = penndotGet("missing");
const needsAccount = await fetchPenndotEventPayload(pennHills, {}, 80, noAccount.get, true);
assert.equal(needsAccount.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "needs-credentials");
assert.ok(noAccount.calls.every((call) => call.authorization === ""));
assert.match(needsAccount.note, /PennDOT username/);

const stillMissing = penndotGet("missing");
const savedButMissing = await fetchTrafficPayload(pennHills, savedSecrets, stillMissing.get, 80, true);
assert.equal(savedButMissing.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "needs-credentials");
assert.equal(savedButMissing.traffic.feeds.find((feed) => feed.id === "penndot")?.status === "error", false);
const missingCalls = stillMissing.calls.filter((call) => call.url.startsWith("/proxy/penndot/"));
assert.equal(missingCalls.length, 6);
assert.ok(missingCalls.slice(3).every((call) => call.authorization.startsWith("Basic ")));

const rejected = penndotGet("refused");
const refusedSaved = await fetchPenndotEventPayload(pennHills, savedSecrets, 80, rejected.get, true);
assert.equal(refusedSaved.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "error");
assert.match(refusedSaved.traffic.feeds.find((feed) => feed.id === "penndot")?.detail ?? "", /refused/);
assert.doesNotMatch(refusedSaved.note, /panel-secret/);

const desktop = penndotGet("saved");
const fromDesktop = await fetchPenndotEventPayload(pennHills, savedSecrets, 80, desktop.get, false);
assert.equal(fromDesktop.traffic.feeds.find((feed) => feed.id === "penndot")?.status, "live");
assert.ok(desktop.calls.every((call) => call.authorization.startsWith("Basic ")));
assert.equal(desktop.calls.length, 3);

clearPenndotEventCache();
let cachedHits = 0;
const cachedGet = async (url: string) => {
  cachedHits += 1;
  if (url.startsWith("/proxy/511pa")) return jsonResponse(200, { data: [], recordsTotal: 0 });
  return jsonResponse(200, liveEventBody);
};
await fetchPenndotEventPayload(pennHills, savedSecrets, 80, cachedGet, false);
const afterFirstFetch = cachedHits;
await fetchPenndotEventPayload(pennHills, savedSecrets, 80, cachedGet, false);
assert.equal(cachedHits, afterFirstFetch);

const held: TrafficEvent[] = [
  {
    id: "penndot:old",
    title: "Old crash",
    kind: "incident",
    severity: "warn",
    affectsTravel: true,
    lat: pennHills.lat,
    lon: pennHills.lon,
    updatedAt: "2019-08-27 14:31:55",
    feedName: "PennDOT 511",
  },
  {
    id: "penndot:none",
    title: "Undated",
    kind: "incident",
    severity: "warn",
    affectsTravel: true,
    lat: pennHills.lat,
    lon: pennHills.lon,
    feedName: "PennDOT 511",
  },
  {
    id: "penndot:closed",
    title: "Still closed",
    kind: "closure",
    severity: "alert",
    affectsTravel: true,
    lat: pennHills.lat,
    lon: pennHills.lon,
    updatedAt: "2019-08-27 14:31:55",
    feedName: "PennDOT 511",
  },
  {
    id: "penndot:fresh",
    title: "Fresh crash",
    kind: "incident",
    severity: "warn",
    affectsTravel: true,
    lat: pennHills.lat,
    lon: pennHills.lon,
    updatedAt: recentPenndot,
    feedName: "PennDOT 511",
  },
  {
    id: "ohgo:1",
    title: "Ohio",
    kind: "incident",
    severity: "warn",
    affectsTravel: true,
    lat: pennHills.lat,
    lon: pennHills.lon,
    feedName: "OHGO",
  },
];
const stillShowing = activeTrafficEvents(held).map((event) => event.id);
assert.deepEqual(stillShowing, ["penndot:closed", "penndot:fresh", "ohgo:1"]);

assert.equal(concealPenndotLogin("traffic.roads", true), true);
assert.equal(concealPenndotLogin("traffic.penndot", true), true);
assert.equal(concealPenndotLogin("traffic.roads", null), true);
assert.equal(concealPenndotLogin("traffic.roads", false), false);
assert.equal(concealPenndotLogin("camera.penndot", true), false);
assert.equal(isPenndotLoginField("secret:penndot.password"), true);
assert.match(serverPenndotBlurb("traffic.roads", "fallback"), /account on this server/);
assert.doesNotMatch(serverPenndotBlurb("traffic.penndot", "fallback"), /password/);

assert.equal(TRAFFIC_STILL_REFRESH_MS, 60_000);
assert.ok(TRAFFIC_STILL_REFRESH_MS >= 30_000);
const stillUrl = "https://www.511pa.com/map/Cctv/55";
assert.equal(trafficStillSrc(stillUrl, 60_000), `${stillUrl}?t=1`);
assert.equal(trafficStillSrc(stillUrl, 119_999), `${stillUrl}?t=1`);
assert.equal(trafficStillSrc(stillUrl, 120_000), `${stillUrl}?t=2`);
assert.equal(trafficStillSrc(stillUrl, 120_000, true), "/proxy/511pa/map/Cctv/55?t=2");
assert.equal(
  trafficStillSrc("https://evil.example/map/Cctv/55", 120_000, true),
  "https://evil.example/map/Cctv/55?t=2",
);
assert.equal(trafficStillSrc(`${stillUrl}?x=1`, 60_000), `${stillUrl}?x=1&t=1`);

function northOf(lat: number, lon: number, miles: number): number {
  let step = miles / 69;
  let next = lat;
  while (milesBetween(lat, lon, next + step, lon) <= miles) {
    next += step;
    step *= 2;
  }
  for (let i = 0; i < 50; i += 1) {
    step /= 2;
    if (milesBetween(lat, lon, next + step, lon) <= miles) next += step;
  }
  return next;
}

function cameraAt(id: string, lat: number, lon: number, views = true): TrafficCamera {
  return {
    id,
    name: id,
    lat,
    lon,
    miles: 0,
    views: views ? [{ id: "55", label: "East", imageUrl: stillUrl }] : [],
  };
}

function travelEvent(
  id: string,
  lat: number,
  lon: number,
  severity: TrafficEvent["severity"] = "warn",
  affectsTravel = true,
): TrafficEvent {
  return { id, title: id, kind: "incident", severity, affectsTravel, lat, lon, feedName: "PennDOT 511" };
}

const homeLat = 40.475;
const homeLon = -79.835;
const closeLat = northOf(homeLat, homeLon, 1);
const edgeLat = northOf(homeLat, homeLon, CAMERA_ALERT_MILES);
const farLat = northOf(homeLat, homeLon, CAMERA_ALERT_MILES + 0.4);
assert.ok(milesBetween(homeLat, homeLon, closeLat, homeLon) <= CAMERA_ALERT_MILES);
assert.ok(milesBetween(homeLat, homeLon, edgeLat, homeLon) <= CAMERA_ALERT_MILES);
assert.ok(milesBetween(homeLat, homeLon, farLat, homeLon) > CAMERA_ALERT_MILES);

const nearCam = cameraAt("cam-near", homeLat, homeLon);
const edgeCam = cameraAt("cam-edge", edgeLat, homeLon);
const farCam = cameraAt("cam-far", farLat, homeLon);
const blindCam = cameraAt("cam-blind", homeLat, homeLon, false);
const watch: CameraAlertWatch = { primed: false, seen: new Set() };
const already = travelEvent("already", homeLat, homeLon, "alert");
assert.equal(arrivingCameraAlert(watch, [already], [nearCam]), null);
assert.equal(watch.primed, true);
assert.equal(arrivingCameraAlert(watch, [already], [nearCam]), null);

const missed = arrivingCameraAlert(watch, [already, travelEvent("far", homeLat, homeLon)], [farCam, blindCam]);
assert.equal(missed, null);

const opened = arrivingCameraAlert(
  watch,
  [already, travelEvent("near-warn", closeLat, homeLon), travelEvent("near-alert", edgeLat, homeLon, "alert")],
  [nearCam, edgeCam, farCam, blindCam],
);
assert.equal(opened?.event.id, "near-alert");
assert.equal(opened?.camera.id, "cam-edge");
assert.equal(arrivingCameraAlert(watch, [already, travelEvent("near-alert", edgeLat, homeLon, "alert")], [edgeCam]), null);

const infoWatch: CameraAlertWatch = { primed: true, seen: new Set() };
assert.equal(
  arrivingCameraAlert(infoWatch, [travelEvent("info", homeLat, homeLon, "info"), travelEvent("quiet", homeLat, homeLon, "alert", false)], [nearCam]),
  null,
);

const tieWatch: CameraAlertWatch = { primed: true, seen: new Set() };
const tied = arrivingCameraAlert(
  tieWatch,
  [travelEvent("b-warn", homeLat, homeLon), travelEvent("a-warn", homeLat, homeLon)],
  [cameraAt("cam-b", homeLat, homeLon), cameraAt("cam-a", homeLat, homeLon)],
);
assert.equal(tied?.event.id, "a-warn");
assert.equal(tied?.camera.id, "cam-a");

console.log("traffic.test.ts ok");
