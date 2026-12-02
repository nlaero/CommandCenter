//! Regional traffic and road conditions.
//!
//! Classification stays aligned with `src/lib/traffic.ts`.

use crate::config::SourceConfig;
use chrono::{Datelike, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::Cell;
use std::f64::consts::PI;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

const REGION_MILES: f64 = 80.0;
const MIN_RADIUS_MILES: f64 = 5.0;
const MAX_RADIUS_MILES: f64 = 200.0;
const MAX_EVENTS: usize = 120;
const MAX_LISTED_CAMERAS: usize = 80;
const MILES_PER_DEG_LAT: f64 = 69.172;
const CAMERA_PAGE: usize = 100;
const CAMERA_CACHE: Duration = Duration::from_secs(15 * 60);

thread_local! {
    static ACTIVE_RADIUS: Cell<f64> = Cell::new(REGION_MILES);
}

const PENNDOT_NOTE: &str = "Pennsylvania's event feed needs the PennDOT username and password on this source before incidents, construction, road closures, and winter road conditions can load.";
#[allow(dead_code)]
const OHGO_NOTE: &str = "Ohio's free OHGO feed needs an API key on this source before live incidents and travel delays can load.";

const PENNDOT_LIVE: &str = "https://eventsdata.dot.pa.gov/liveEvents";
const PENNDOT_PLANNED: &str = "https://eventsdata.dot.pa.gov/plannedEvents";
const PENNDOT_WINTER: &str = "https://eventsdata.dot.pa.gov/winterConditions";
#[allow(dead_code)]
const OHGO_INCIDENTS: &str = "https://publicapi.ohgo.com/api/v1/incidents";
#[allow(dead_code)]
const OHGO_DELAYS: &str = "https://publicapi.ohgo.com/api/v1/travel-delays";
const PENNDOT_CAMERAS: &str = "https://www.511pa.com/List/GetData/Cameras";
const CHART_EVENTS: &str =
    "https://chartexp1.sha.maryland.gov/CHARTExportClientService/getEventMapDataJSON.do";
const CHART_CLOSURES: &str =
    "https://chartexp1.sha.maryland.gov/CHARTExportClientService/getActiveClosureMapDataJSON.do";
const IOWA_EVENTS: &str = "https://services.arcgis.com/8lRhdTsQyJpO52F1/arcgis/rest/services/CARS511_Iowa_View/FeatureServer/0/query";
const IOWA_ROADS: &str = "https://services.arcgis.com/8lRhdTsQyJpO52F1/ArcGIS/rest/services/511_IA_Road_Conditions_View/FeatureServer/0/query";
const OPEN511: &str = "https://api.open511.gov.bc.ca/events";
const COMPASS: &str = "https://nec-por.ne-compass.com/NEC.XmlDataPortal/api/c2c";

#[derive(Debug, Clone, Copy)]
struct Box {
    south: f64,
    west: f64,
    north: f64,
    east: f64,
}

const PENNDOT: Box = Box { south: 39.7, west: -80.58, north: 42.32, east: -74.65 };
const OHIO: Box = Box { south: 38.35, west: -84.85, north: 42.05, east: -80.45 };
const MARYLAND: Box = Box { south: 37.88, west: -79.52, north: 39.75, east: -74.98 };
const IOWA: Box = Box { south: 40.32, west: -96.7, north: 43.55, east: -90.05 };
const BRITISH_COLUMBIA: Box = Box { south: 48.2, west: -139.15, north: 60.1, east: -114.0 };
const MAINE: Box = Box { south: 42.97, west: -71.15, north: 47.5, east: -66.85 };
const NEW_HAMPSHIRE: Box = Box { south: 42.67, west: -72.6, north: 45.35, east: -70.55 };
const VERMONT: Box = Box { south: 42.7, west: -73.48, north: 45.05, east: -71.4 };

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FeedId {
    Penndot,
    Ohgo,
    Chart,
    Iowa,
    Open511,
    Compass,
}

impl FeedId {
    fn as_str(self) -> &'static str {
        match self {
            FeedId::Penndot => "penndot",
            FeedId::Ohgo => "ohgo",
            FeedId::Chart => "chart",
            FeedId::Iowa => "iowa",
            FeedId::Open511 => "open511",
            FeedId::Compass => "compass",
        }
    }

    fn name(self) -> &'static str {
        match self {
            FeedId::Penndot => "PennDOT 511",
            FeedId::Ohgo => "OHGO",
            FeedId::Chart => "Maryland CHART",
            FeedId::Iowa => "Iowa 511",
            FeedId::Open511 => "DriveBC Open511",
            FeedId::Compass => "New England Compass",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficBounds {
    pub south: f64,
    pub west: f64,
    pub north: f64,
    pub east: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficFeedReport {
    pub id: String,
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficEvent {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub severity: String,
    pub affects_travel: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub road: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail_url: Option<String>,
    pub feed_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficPayload {
    pub lat: f64,
    pub lon: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub radius_mi: f64,
    pub bounds: TrafficBounds,
    pub feeds: Vec<TrafficFeedReport>,
    pub events: Vec<TrafficEvent>,
    pub routine_omitted: usize,
    pub cameras: Vec<TrafficCamera>,
    pub cameras_omitted: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficCameraView {
    pub id: String,
    pub label: String,
    pub image_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficCamera {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub road: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub county: Option<String>,
    pub lat: f64,
    pub lon: f64,
    pub miles: f64,
    pub views: Vec<TrafficCameraView>,
}

pub struct FetchResult {
    pub traffic: TrafficPayload,
    pub attribution: String,
    pub fetched_at: String,
    pub note: Option<String>,
}

struct Part {
    value: Option<Value>,
    text: Option<String>,
    error: Option<String>,
}

struct Parsed {
    events: Vec<TrafficEvent>,
    routine_omitted: usize,
    unreadable: bool,
}

struct Collected {
    traffic: TrafficPayload,
    attribution: String,
    note: String,
}

pub fn fetch(
    source: &SourceConfig,
    secrets: &std::collections::BTreeMap<String, String>,
    include_cameras: bool,
) -> Result<FetchResult, super::SourceError> {
    let (lat, lon) = crate::location::lookup_coords(&source.params, "lat", "lon").ok_or_else(|| {
        super::SourceError::Message("Confirm a location before traffic can load.".into())
    })?;
    if !in_world(lat, lon) {
        return Err(super::SourceError::Message(
            "Confirm a location before traffic can load.".into(),
        ));
    }
    let radius_mi = traffic_radius(source.params.get("radiusMi"));
    let bounds = region_bounds(lat, lon, radius_mi);
    let needed = feeds_for(&bounds);
    let user = secret(secrets, "penndot.username");
    let pass = secret(secrets, "penndot.password");
    let client = reqwest::blocking::Client::builder()
        .user_agent("CommandCenter/0.1 (personal traffic; +https://github.com/nlaero/CommandCenter)")
        .timeout(std::time::Duration::from_secs(25))
        .build()?;

    let mut penndot_events = None;
    let mut penndot_planned = None;
    let mut penndot_winter = None;

    let want_penndot = needed.contains(&FeedId::Penndot);
    let want_chart = needed.contains(&FeedId::Chart);
    let want_iowa = needed.contains(&FeedId::Iowa);
    let want_open511 = needed.contains(&FeedId::Open511);
    let want_compass = needed.contains(&FeedId::Compass);
    let iowa_events_url = iowa_url(IOWA_EVENTS, &bounds);
    let iowa_roads_url = iowa_url(IOWA_ROADS, &bounds);
    let open511_url = format!(
        "{OPEN511}?status=ACTIVE&limit=500&bbox={},{},{},{}",
        bounds.west, bounds.south, bounds.east, bounds.north
    );
    let compass_names = compass_networks(&bounds);
    let user_owned = user.clone();
    let pass_owned = pass.clone();
    let (
        loaded_penndot,
        loaded_cameras,
        loaded_chart_events,
        loaded_chart_closures,
        loaded_iowa_events,
        loaded_iowa_conditions,
        loaded_open511,
        loaded_compass,
    ) = thread::scope(|scope| {
        let events_handle = scope.spawn(|| {
            match (user_owned.as_deref(), pass_owned.as_deref()) {
                (Some(user), Some(pass)) if want_penndot => {
                    Some(load_penndot_events(&client, user, pass))
                }
                _ => None,
            }
        });
        let cameras_handle = if want_penndot && include_cameras {
            Some(scope.spawn(|| load_penndot_cameras(&client)))
        } else {
            None
        };
        let chart_events_handle = want_chart.then(|| scope.spawn(|| get_json(&client, CHART_EVENTS, Auth::None)));
        let chart_closures_handle = want_chart.then(|| scope.spawn(|| get_json(&client, CHART_CLOSURES, Auth::None)));
        let iowa_events_handle = want_iowa.then(|| scope.spawn(|| get_json(&client, &iowa_events_url, Auth::None)));
        let iowa_conditions_handle = want_iowa.then(|| scope.spawn(|| get_json(&client, &iowa_roads_url, Auth::None)));
        let open511_handle = want_open511.then(|| scope.spawn(|| get_json(&client, &open511_url, Auth::None)));
        let compass_handle = want_compass.then(|| {
            scope.spawn(|| {
                let mut chunks = Vec::new();
                let mut error = None;
                for network in &compass_names {
                    let url = format!("{COMPASS}?networks={network}&dataTypes=incidentData");
                    match get_text(&client, &url) {
                        Ok(text) => chunks.push(text),
                        Err(err) => error = Some(err),
                    }
                }
                if chunks.is_empty() {
                    Err(error.unwrap_or_else(|| "did not respond.".into()))
                } else {
                    Ok(chunks.join("\n"))
                }
            })
        });
        (
            events_handle.join().unwrap_or(None),
            cameras_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
            chart_events_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
            chart_closures_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
            iowa_events_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
            iowa_conditions_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
            open511_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
            compass_handle.map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into()))),
        )
    });
    if let Some(loaded) = loaded_penndot {
        penndot_events = Some(loaded.events);
        penndot_planned = Some(loaded.planned);
        penndot_winter = Some(loaded.winter);
    }
    let penndot_cameras = loaded_cameras;
    let chart_events = loaded_chart_events;
    let chart_closures = loaded_chart_closures;
    let iowa_events = loaded_iowa_events;
    let iowa_conditions = loaded_iowa_conditions;
    let open511 = loaded_open511;
    let compass = loaded_compass;

    let collected = collect_traffic(CollectArgs {
        lat,
        lon,
        label: place_label(&source.params),
        radius_mi,
        penndot: user.is_some() && pass.is_some(),
        ohgo: false,
        penndot_events: penndot_events.as_ref(),
        penndot_planned: penndot_planned.as_ref(),
        penndot_winter: penndot_winter.as_ref(),
        penndot_cameras: penndot_cameras.as_ref(),
        penndot_only: false,
        ohgo_incidents: None,
        ohgo_delays: None,
        chart_events: chart_events.as_ref(),
        chart_closures: chart_closures.as_ref(),
        iowa_events: iowa_events.as_ref(),
        iowa_conditions: iowa_conditions.as_ref(),
        open511: open511.as_ref(),
        compass: compass.as_ref(),
    });
    Ok(FetchResult {
        traffic: collected.traffic,
        attribution: collected.attribution,
        fetched_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        note: Some(collected.note),
    })
}

/// PennDOT incidents, construction, closures, and winter conditions. No cameras.
pub fn fetch_events(
    source: &SourceConfig,
    secrets: &std::collections::BTreeMap<String, String>,
) -> Result<FetchResult, super::SourceError> {
    let (lat, lon) = crate::location::lookup_coords(&source.params, "lat", "lon").ok_or_else(|| {
        super::SourceError::Message("Confirm a location before PennDOT events can load.".into())
    })?;
    if !in_world(lat, lon) {
        return Err(super::SourceError::Message(
            "Confirm a location before PennDOT events can load.".into(),
        ));
    }
    let radius_mi = traffic_radius(source.params.get("radiusMi"));
    let bounds = region_bounds(lat, lon, radius_mi);
    let label = place_label(&source.params);
    if !intersects(&bounds, &PENNDOT) {
        return Ok(FetchResult {
            traffic: empty_traffic(lat, lon, label, radius_mi, bounds),
            attribution: "PennDOT 511".into(),
            fetched_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            note: Some("This distance does not reach Pennsylvania, so there are no PennDOT events to show.".into()),
        });
    }
    let user = secret(secrets, "penndot.username");
    let pass = secret(secrets, "penndot.password");
    let loaded = if let (Some(user), Some(pass)) = (user.as_deref(), pass.as_deref()) {
        let client = reqwest::blocking::Client::builder()
            .user_agent("CommandCenter/0.1 (personal traffic; +https://github.com/nlaero/CommandCenter)")
            .timeout(std::time::Duration::from_secs(25))
            .build()?;
        Some(load_penndot_events(&client, user, pass))
    } else {
        None
    };
    let collected = collect_traffic(CollectArgs {
        lat,
        lon,
        label,
        radius_mi,
        penndot: user.is_some() && pass.is_some(),
        ohgo: false,
        penndot_events: loaded.as_ref().map(|body| &body.events),
        penndot_planned: loaded.as_ref().map(|body| &body.planned),
        penndot_winter: loaded.as_ref().map(|body| &body.winter),
        penndot_cameras: None,
        ohgo_incidents: None,
        ohgo_delays: None,
        chart_events: None,
        chart_closures: None,
        iowa_events: None,
        iowa_conditions: None,
        open511: None,
        compass: None,
        penndot_only: true,
    });
    Ok(FetchResult {
        traffic: collected.traffic,
        attribution: collected.attribution,
        fetched_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        note: Some(collected.note),
    })
}

/// Camera stills only. Incidents stay on the traffic source, and this path does not ask for a key.
pub fn fetch_cameras(source: &SourceConfig) -> Result<FetchResult, super::SourceError> {
    let (lat, lon) = crate::location::lookup_coords(&source.params, "lat", "lon").ok_or_else(|| {
        super::SourceError::Message("Confirm a location before PennDOT cameras can load.".into())
    })?;
    if !in_world(lat, lon) {
        return Err(super::SourceError::Message(
            "Confirm a location before PennDOT cameras can load.".into(),
        ));
    }
    let radius_mi = traffic_radius(source.params.get("radiusMi"));
    let bounds = region_bounds(lat, lon, radius_mi);
    let reaches = feeds_for(&bounds).contains(&FeedId::Penndot);
    let loaded = if reaches {
        let client = reqwest::blocking::Client::builder()
            .user_agent("CommandCenter/0.1 (personal traffic; +https://github.com/nlaero/CommandCenter)")
            .timeout(Duration::from_secs(25))
            .build()?;
        Some(load_penndot_cameras(&client))
    } else {
        None
    };
    let listed = read_cameras(loaded.as_ref(), lat, lon, radius_mi);
    let note = if reaches {
        listed.note.clone().unwrap_or_else(|| {
            if listed.cameras.is_empty() {
                "No PennDOT cameras are inside this radius.".into()
            } else {
                format!(
                    "{} PennDOT cameras inside {:.0} miles. The view can show up to 8 at once.",
                    listed.cameras.len(),
                    radius_mi
                )
            }
        })
    } else {
        "This radius does not reach Pennsylvania, so there are no PennDOT cameras to open.".into()
    };
    let label = place_label(&source.params).and_then(|label| {
        let trimmed = label.trim().to_string();
        if trimmed.is_empty() { None } else { Some(trimmed) }
    });
    Ok(FetchResult {
        traffic: TrafficPayload {
            lat,
            lon,
            label,
            radius_mi,
            bounds: TrafficBounds {
                south: bounds.south,
                west: bounds.west,
                north: bounds.north,
                east: bounds.east,
            },
            feeds: Vec::new(),
            events: Vec::new(),
            routine_omitted: 0,
            cameras: listed.cameras.clone(),
            cameras_omitted: listed.omitted,
        },
        attribution: if listed.cameras.is_empty() {
            "511PA cameras".into()
        } else {
            "511PA cameras · Esri basemap".into()
        },
        fetched_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        note: Some(note),
    })
}

struct CollectArgs<'a> {
    lat: f64,
    lon: f64,
    label: Option<String>,
    radius_mi: f64,
    penndot: bool,
    ohgo: bool,
    penndot_events: Option<&'a Result<Value, String>>,
    penndot_planned: Option<&'a Result<Value, String>>,
    penndot_winter: Option<&'a Result<Value, String>>,
    penndot_cameras: Option<&'a Result<Value, String>>,
    penndot_only: bool,
    ohgo_incidents: Option<&'a Result<Value, String>>,
    ohgo_delays: Option<&'a Result<Value, String>>,
    chart_events: Option<&'a Result<Value, String>>,
    chart_closures: Option<&'a Result<Value, String>>,
    iowa_events: Option<&'a Result<Value, String>>,
    iowa_conditions: Option<&'a Result<Value, String>>,
    open511: Option<&'a Result<Value, String>>,
    compass: Option<&'a Result<String, String>>,
}

fn collect_traffic(args: CollectArgs<'_>) -> Collected {
    let _radius = RadiusGuard::set(args.radius_mi);
    let bounds = region_bounds(args.lat, args.lon, args.radius_mi);
    let ids = if args.penndot_only {
        if intersects(&bounds, &PENNDOT) {
            vec![FeedId::Penndot]
        } else {
            Vec::new()
        }
    } else {
        feeds_for(&bounds)
    };
    let show_cameras = !args.penndot_only && ids.contains(&FeedId::Penndot);
    let mut reports = Vec::new();
    let mut events = Vec::new();
    let mut routine_omitted = 0;
    let mut live_names = Vec::new();
    for id in ids {
        if id == FeedId::Penndot && !args.penndot {
            reports.push(report(id, "needs-credentials", Some(PENNDOT_NOTE.into())));
            continue;
        }
        if id == FeedId::Ohgo && !args.ohgo {
            continue;
        }
        let parts = parts_for(id, &args);
        let parsed: Vec<Parsed> = parts
            .iter()
            .filter(|part| part.value.is_some() || part.text.is_some())
            .map(|part| parse_feed(id, part, args.lat, args.lon))
            .collect();
        let merged = merge_feed(id.name(), &parts, parsed);
        if merged.status == "live" {
            live_names.push(id.name());
        }
        events.extend(merged.events);
        routine_omitted += merged.routine_omitted;
        reports.push(report(id, merged.status, merged.detail));
    }
    let camera_list = if show_cameras {
        read_cameras(args.penndot_cameras, args.lat, args.lon, args.radius_mi)
    } else {
        CameraList::empty()
    };
    if !camera_list.cameras.is_empty() {
        live_names.push("511PA cameras");
    }
    let traffic = TrafficPayload {
        lat: args.lat,
        lon: args.lon,
        label: args.label.and_then(|label| {
            let trimmed = label.trim();
            if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
        }),
        radius_mi: args.radius_mi,
        bounds: TrafficBounds {
            south: bounds.south,
            west: bounds.west,
            north: bounds.north,
            east: bounds.east,
        },
        feeds: reports,
        events: limit_events(events),
        routine_omitted,
        cameras: camera_list.cameras,
        cameras_omitted: camera_list.omitted,
    };
    let note = traffic_note(&traffic, camera_list.note.as_deref());
    let mut names = live_names.into_iter().map(|name| name.to_string()).collect::<Vec<_>>();
    names.push("Esri basemap".into());
    Collected {
        traffic,
        attribution: names.join(" · "),
        note,
    }
}

fn traffic_note(traffic: &TrafficPayload, camera_note: Option<&str>) -> String {
    let mut parts = vec![format!(
        "Map and monitoring use the {:.0}-mile radius around the confirmed place.",
        traffic.radius_mi
    )];
    if let Some(note) = camera_note {
        parts.push(note.to_string());
    } else if !traffic.cameras.is_empty() {
        parts.push("PennDOT cameras inside this radius can be opened from the list.".into());
    }
    for feed in &traffic.feeds {
        if let Some(detail) = &feed.detail {
            if feed.status == "needs-credentials" || feed.status == "error" {
                parts.push(detail.clone());
            }
        }
    }
    if !traffic.feeds.iter().any(|feed| feed.status == "live" || feed.status == "needs-credentials") {
        parts.push("No free real-time incident feed covers this region.".into());
    }
    if traffic.routine_omitted > 0 {
        parts.push("Clear and wet road reports are left off the list.".into());
    }
    parts.join(" ")
}

struct Merged {
    status: &'static str,
    detail: Option<String>,
    events: Vec<TrafficEvent>,
    routine_omitted: usize,
}

fn merge_feed(name: &str, parts: &[Part], parsed: Vec<Parsed>) -> Merged {
    let mut events = Vec::new();
    let mut routine_omitted = 0;
    let mut unreadable = !parsed.is_empty();
    for part in parsed {
        if !part.unreadable {
            unreadable = false;
        }
        routine_omitted += part.routine_omitted;
        events.extend(part.events);
    }
    let ok_body = parts.iter().any(|part| part.value.is_some() || part.text.is_some());
    let http_error = parts.iter().find_map(|part| part.error.clone());
    if !ok_body {
        return Merged {
            status: "error",
            detail: Some(match http_error {
                Some(err) => format!("{name} {err}"),
                None => format!("{name} did not respond."),
            }),
            events: vec![],
            routine_omitted: 0,
        };
    }
    if unreadable && events.is_empty() {
        return Merged {
            status: "error",
            detail: Some(format!("{name} returned data this app could not read.")),
            events: vec![],
            routine_omitted: 0,
        };
    }
    Merged {
        status: "live",
        detail: http_error.map(|err| format!("{name} {err}")),
        events: dedupe_events(events),
        routine_omitted,
    }
}

fn dedupe_events(events: Vec<TrafficEvent>) -> Vec<TrafficEvent> {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for event in events {
        if seen.insert(event.id.clone()) {
            out.push(event);
        }
    }
    out
}

fn parts_for(id: FeedId, args: &CollectArgs<'_>) -> Vec<Part> {
    match id {
        FeedId::Penndot => json_parts(&[args.penndot_events, args.penndot_planned, args.penndot_winter]),
        FeedId::Ohgo => json_parts(&[args.ohgo_incidents, args.ohgo_delays]),
        FeedId::Chart => json_parts(&[args.chart_events, args.chart_closures]),
        FeedId::Iowa => json_parts(&[args.iowa_events, args.iowa_conditions]),
        FeedId::Open511 => json_parts(&[args.open511]),
        FeedId::Compass => match args.compass {
            Some(Ok(text)) => vec![Part { value: None, text: Some(text.clone()), error: None }],
            Some(Err(err)) => vec![Part { value: None, text: None, error: Some(err.clone()) }],
            None => vec![],
        },
    }
}

fn json_parts(items: &[Option<&Result<Value, String>>]) -> Vec<Part> {
    items.iter().filter_map(|item| item.map(part_json)).collect()
}

fn part_json(result: &Result<Value, String>) -> Part {
    match result {
        Ok(value) => Part { value: Some(value.clone()), text: None, error: None },
        Err(err) => Part { value: None, text: None, error: Some(err.clone()) },
    }
}

fn parse_feed(id: FeedId, part: &Part, lat: f64, lon: f64) -> Parsed {
    match id {
        FeedId::Penndot => parse_penndot(part.value.as_ref(), lat, lon),
        FeedId::Ohgo => parse_ohgo(part.value.as_ref(), lat, lon),
        FeedId::Chart => parse_chart(part.value.as_ref(), lat, lon),
        FeedId::Iowa => parse_iowa(part.value.as_ref(), lat, lon),
        FeedId::Open511 => parse_open511(part.value.as_ref(), lat, lon),
        FeedId::Compass => parse_compass(part.text.as_deref().unwrap_or(""), lat, lon),
    }
}

fn parse_penndot(body: Option<&Value>, lat: f64, lon: f64) -> Parsed {
    let Some(body) = body else { return unreadable() };
    let Some(rows) = object_rows(body, &["Values", "values"]) else { return unreadable() };
    let mut events = Vec::new();
    let mut routine_omitted = 0;
    for row in rows {
        if pd_field(row, "Condition").is_some() || pd_field(row, "ConditionID").is_some() {
            match winter_event(row, lat, lon) {
                Winter::Routine => routine_omitted += 1,
                Winter::Event(event) => events.push(event),
                Winter::Outside => {}
            }
        } else if let Some(event) = penndot_event(row, lat, lon) {
            events.push(event);
        }
    }
    Parsed { events, routine_omitted, unreadable: false }
}

const PENNDOT_EVENT_MS: i64 = 24 * 60 * 60 * 1000;

fn penndot_event(row: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let lane = pd_field(row, "LaneStatus").unwrap_or_default().to_ascii_lowercase();
    let kind_name = pd_field(row, "EventType").unwrap_or_default().to_ascii_lowercase();
    if !penndot_listed(row, &lane, &kind_name) {
        return None;
    }
    let from = lat_lon_pair(pd_raw(row, "FromLocLatLong"));
    let to = lat_lon_pair(pd_raw(row, "ToLocLatLong"));
    let point = in_circle(lat, lon, &[
        lat_lon_pair(pd_raw(row, "IncidentLocLatLong")),
        from,
        to,
        midpoint(from, to),
    ])?;
    let facility = pd_field(row, "Facility");
    let description = pd_field(row, "Description");
    let id = pd_field(row, "EventID").unwrap_or_else(|| format!("{},{}", point.0, point.1));
    let travel_lane = matches!(
        lane.as_str(),
        "closed" | "lane restriction" | "ramp closure" | "ramp restriction" | "traffic disruption"
            | "speed restriction" | "vehicle restriction" | "hauler restriction" | "no entry access"
    );
    let crash = ["crash", "debris", "flood", "bridge outage", "disabled", "vehicle fire", "downed", "winter weather", "damaged roadway"]
        .iter()
        .any(|needle| kind_name.contains(needle));
    if lane == "shoulder closed" {
        return Some(make_event(TrafficEvent {
            id: format!("penndot:{id}"),
            title: description.clone().or_else(|| join_words(&[Some(kind_name.clone()), Some("on".into()), facility.clone()])).unwrap_or_else(|| "Road event".into()),
            kind: "incident".into(),
            severity: "info".into(),
            affects_travel: false,
            summary: pd_field(row, "LaneStatus"),
            road: facility,
            direction: pd_field(row, "Direction"),
            lat: point.0,
            lon: point.1,
            updated_at: pd_field(row, "LastUpdate").or_else(|| pd_field(row, "DateTimeVerified")),
            detail_url: Some("https://www.511pa.com/".into()),
            feed_name: FeedId::Penndot.name().into(),
        }));
    }
    let affects = travel_lane || crash;
    let severity = if lane == "closed" || lane == "no entry access" || kind_name == "bridge outage" {
        "alert"
    } else if affects {
        "warn"
    } else {
        "info"
    };
    let kind = if lane == "closed" || lane == "ramp closure" || kind_name == "bridge outage" {
        "closure"
    } else if kind_name.contains("roadwork") || kind_name.contains("utility work") {
        "roadwork"
    } else {
        "incident"
    };
    let summary = match (pd_field(row, "LaneStatus"), pd_field(row, "AffectedLanes")) {
        (Some(a), Some(b)) => Some(format!("{a} · {b}")),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    Some(make_event(TrafficEvent {
        id: format!("penndot:{id}"),
        title: description.or_else(|| join_words(&[pd_field(row, "EventType"), Some("on".into()), facility.clone()])).unwrap_or_else(|| "Road event".into()),
        kind: kind.into(),
        severity: severity.into(),
        affects_travel: affects,
        summary,
        road: facility,
        direction: pd_field(row, "Direction"),
        lat: point.0,
        lon: point.1,
        updated_at: pd_field(row, "LastUpdate").or_else(|| pd_field(row, "CreateTime")),
        detail_url: Some("https://www.511pa.com/".into()),
        feed_name: FeedId::Penndot.name().into(),
    }))
}

enum Winter {
    Routine,
    Event(TrafficEvent),
    Outside,
}

fn winter_event(row: &Value, lat: f64, lon: f64) -> Winter {
    let condition = pd_field(row, "Condition").unwrap_or_default();
    let from = lat_lon_pair(pd_raw(row, "FromLocLatLong"));
    let to = lat_lon_pair(pd_raw(row, "ToLocLatLong"));
    let Some(point) = in_circle(lat, lon, &[midpoint(from, to), from, to]) else {
        return Winter::Outside;
    };
    match winter_rank(&condition) {
        Rank::Routine => Winter::Routine,
        rank => {
        if !penndot_current(row) {
            return Winter::Outside;
        }
        Winter::Event(make_event(TrafficEvent {
            id: format!(
                "penndot-winter:{}",
                pd_field(row, "RoadSectionID").unwrap_or_else(|| format!("{},{}", point.0, point.1))
            ),
            title: format!("{condition} · {}", pd_field(row, "Facility").unwrap_or_else(|| "road".into())),
            kind: "condition".into(),
            severity: if rank == Rank::Alert { "alert" } else { "warn" }.into(),
            affects_travel: true,
            summary: Some(
                [pd_field(row, "CountyName"), pd_field(row, "FromLoc"), pd_field(row, "ToLoc")]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" · "),
            ),
            road: pd_field(row, "Facility"),
            direction: None,
            lat: point.0,
            lon: point.1,
            updated_at: pd_field(row, "LastUpdate"),
            detail_url: Some("https://www.511pa.com/".into()),
            feed_name: FeedId::Penndot.name().into(),
        }))
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Rank {
    Routine,
    Warn,
    Alert,
}

fn winter_rank(condition: &str) -> Rank {
    let value = condition.to_ascii_lowercase();
    if value.is_empty() || value == "clear" {
        return Rank::Routine;
    }
    if value.contains("impassable") || value.contains("icy") || value.contains("packed") {
        return Rank::Alert;
    }
    if value.contains("freezing") || value.contains("ice") || value.contains("snow") || value.contains("slush") {
        return Rank::Warn;
    }
    if value.contains("wet") {
        return Rank::Routine;
    }
    Rank::Warn
}

fn parse_ohgo(body: Option<&Value>, lat: f64, lon: f64) -> Parsed {
    let Some(body) = body else { return unreadable() };
    let Some(rows) = object_rows(body, &["Results", "results", "data"]) else { return unreadable() };
    let mut events = Vec::new();
    for row in rows {
        let event = if row.get("DelayTime").is_some() || row.get("TravelTime").is_some() {
            ohgo_delay(row, lat, lon)
        } else {
            ohgo_incident(row, lat, lon)
        };
        if let Some(event) = event {
            events.push(event);
        }
    }
    Parsed { events, routine_omitted: 0, unreadable: false }
}

fn ohgo_incident(row: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let mut points = vec![lat_lon_fields(row)];
    points.extend(path_points(row.get("RoadClosureDetails")));
    let point = in_circle(lat, lon, &points)?;
    let road_status = field(row, &["RoadStatus"]).unwrap_or_default().to_ascii_lowercase();
    let category = field(row, &["Category"]).unwrap_or_default().to_ascii_lowercase();
    let description = field(row, &["Description"]);
    let closed = road_status.contains("closed") && !road_status.contains("partial");
    let partial = road_status.contains("partial") || road_status.contains("restrict");
    let blob = format!("{category} {}", description.clone().unwrap_or_default()).to_ascii_lowercase();
    let hazard = ["accident", "crash", "closure", "snow", "ice", "flood", "debris", "disabled", "fire"]
        .iter()
        .any(|needle| blob.contains(needle));
    let affects = closed || partial || hazard;
    let severity = if closed { "alert" } else if affects { "warn" } else { "info" };
    let route = field(row, &["RouteName"]).or_else(|| field(row, &["Location"]));
    Some(make_event(TrafficEvent {
        id: format!("ohgo:{}", field(row, &["Id", "ID"]).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
        title: description.or_else(|| join_words(&[field(row, &["Category"]), Some("on".into()), route.clone()])).unwrap_or_else(|| "Ohio road incident".into()),
        kind: if closed { "closure" } else { "incident" }.into(),
        severity: severity.into(),
        affects_travel: affects,
        summary: match (field(row, &["Category"]), field(row, &["RoadStatus"])) {
            (Some(a), Some(b)) => Some(format!("{a} · {b}")),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        },
        road: route,
        direction: field(row, &["Direction"]),
        lat: point.0,
        lon: point.1,
        updated_at: None,
        detail_url: Some("https://ohgo.com/".into()),
        feed_name: FeedId::Ohgo.name().into(),
    }))
}

fn ohgo_delay(row: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let point = in_circle(lat, lon, &[lat_lon_fields(row)])?;
    let delay = row.get("DelayTime").and_then(num_of).unwrap_or(0.0);
    let current = row.get("CurrentAvgSpeed").and_then(num_of);
    let normal = row.get("NormalAvgSpeed").and_then(num_of);
    let ratio = match (current, normal) {
        (Some(current), Some(normal)) if normal > 0.0 => current / normal,
        _ => 1.0,
    };
    let affects = delay >= 3.0 || ratio <= 0.75;
    let severity = if delay >= 10.0 || ratio <= 0.5 { "alert" } else if affects { "warn" } else { "info" };
    let route = field(row, &["RouteName"]).or_else(|| field(row, &["Location"]));
    let mut bits = Vec::new();
    if delay > 0.0 {
        bits.push(format!("{} min delay", delay.round()));
    }
    if let Some(current) = current {
        bits.push(format!("{} mph", current.round()));
    }
    if let Some(normal) = normal {
        bits.push(format!("usually {} mph", normal.round()));
    }
    Some(make_event(TrafficEvent {
        id: format!("ohgo-delay:{}", field(row, &["Id", "ID"]).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
        title: field(row, &["Description"]).or_else(|| join_words(&[Some("Delay on".into()), route.clone()])).unwrap_or_else(|| "Travel delay".into()),
        kind: "delay".into(),
        severity: severity.into(),
        affects_travel: affects,
        summary: if bits.is_empty() { None } else { Some(bits.join(" · ")) },
        road: route,
        direction: field(row, &["Direction"]),
        lat: point.0,
        lon: point.1,
        updated_at: None,
        detail_url: Some("https://ohgo.com/".into()),
        feed_name: FeedId::Ohgo.name().into(),
    }))
}

fn parse_chart(body: Option<&Value>, lat: f64, lon: f64) -> Parsed {
    let Some(body) = body else { return unreadable() };
    let Some(rows) = object_rows(body, &["data", "Data"]) else { return unreadable() };
    let mut events = Vec::new();
    for row in rows {
        if row.get("closed").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        let closure = row.get("closureStartDate").is_some() || row.get("lanesClosed").is_some() || row.get("planned").is_some();
        if let Some(event) = if closure { chart_closure(row, lat, lon) } else { chart_event(row, lat, lon) } {
            events.push(event);
        }
    }
    Parsed { events, routine_omitted: 0, unreadable: false }
}

fn chart_event(row: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let point = in_circle(lat, lon, &[lat_lon_fields(row)])?;
    let event_type = row.get("type").and_then(num_of);
    let impact = lane_impact(row.get("lanes"), &field(row, &["lanesStatus"]).unwrap_or_default());
    let traffic_alert = row.get("trafficAlert").and_then(|v| v.as_bool()) == Some(true);
    let incident_type = field(row, &["incidentType"]).unwrap_or_default().to_ascii_lowercase();
    if matches!(event_type, Some(249.0) | Some(254.0)) && !traffic_alert && impact == Impact::None {
        return None;
    }
    if incident_type.contains("off-road") && impact == Impact::None && !traffic_alert {
        return None;
    }
    let hazard = ["closure", "crash", "debris", "disabled", "weather", "congestion", "collision", "injury"]
        .iter()
        .any(|needle| incident_type.contains(needle));
    let affects = traffic_alert
        || impact != Impact::None
        || matches!(event_type, Some(2.0) | Some(250.0) | Some(253.0) | Some(255.0))
        || hazard;
    let severity = if impact == Impact::All || incident_type.contains("weather closure") {
        "alert"
    } else if affects {
        "warn"
    } else {
        "info"
    };
    let kind = if event_type == Some(250.0) {
        "delay"
    } else if impact == Impact::All || incident_type.contains("closure") {
        "closure"
    } else if event_type == Some(4.0) {
        "roadwork"
    } else {
        "incident"
    };
    let summary = [field(row, &["incidentType"]), field(row, &["lanesStatus"]), field(row, &["trafficAlertTextMsg"])]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
    Some(make_event(TrafficEvent {
        id: format!("chart:{}", field(row, &["id"]).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
        title: field(row, &["description"]).or_else(|| field(row, &["name"])).unwrap_or_else(|| "Maryland road event".into()),
        kind: kind.into(),
        severity: severity.into(),
        affects_travel: affects,
        summary: if summary.is_empty() { None } else { Some(summary) },
        road: field(row, &["county"]),
        direction: field(row, &["direction"]),
        lat: point.0,
        lon: point.1,
        updated_at: epoch(row.get("lastCachedDataUpdateTime")).or_else(|| epoch(row.get("startDateTime"))),
        detail_url: Some("https://chart.maryland.gov/".into()),
        feed_name: FeedId::Chart.name().into(),
    }))
}

fn chart_closure(row: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let point = in_circle(lat, lon, &[lat_lon_fields(row)])?;
    let status = field(row, &["lanesClosed"]).or_else(|| field(row, &["lanesStatus"])).unwrap_or_default();
    let impact = lane_impact(row.get("lanes"), &status);
    if impact == Impact::None {
        return None;
    }
    Some(make_event(TrafficEvent {
        id: format!("chart-closure:{}", field(row, &["id"]).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
        title: field(row, &["description"]).or_else(|| field(row, &["name"])).unwrap_or_else(|| "Road closure".into()),
        kind: "closure".into(),
        severity: if impact == Impact::All { "alert" } else { "warn" }.into(),
        affects_travel: true,
        summary: field(row, &["lanesClosed"]).or_else(|| field(row, &["lanesStatus"])).or_else(|| field(row, &["reason"])),
        road: field(row, &["county"]),
        direction: field(row, &["direction"]),
        lat: point.0,
        lon: point.1,
        updated_at: epoch(row.get("lastCachedDataUpdateTime")).or_else(|| epoch(row.get("startDateTime"))),
        detail_url: Some("https://chart.maryland.gov/".into()),
        feed_name: FeedId::Chart.name().into(),
    }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Impact {
    None,
    Ramp,
    Lane,
    All,
}

fn lane_impact(lanes: Option<&Value>, status_text: &str) -> Impact {
    let mut traffic = 0;
    let mut traffic_closed = 0;
    let mut ramp_closed = false;
    if let Some(list) = lanes.and_then(|v| v.as_array()) {
        for lane in list {
            let status = field(lane, &["laneStatus"]).unwrap_or_default().to_ascii_lowercase();
            let description = field(lane, &["laneDescription"]).unwrap_or_default().to_ascii_lowercase();
            let lane_type = format!("{} {description}", field(lane, &["laneType"]).unwrap_or_default()).to_ascii_lowercase();
            let closed = status == "closed";
            if lane_type.contains("ramp") && closed {
                ramp_closed = true;
            }
            let numbered_lane = description.starts_with('l')
                && description.chars().nth(1).is_some_and(|ch| ch.is_ascii_digit());
            let traffic_lane = (lane_type.contains("traffic") || numbered_lane)
                && !lane_type.contains("shoulder")
                && !lane_type.contains("ramp");
            if traffic_lane {
                traffic += 1;
                if closed {
                    traffic_closed += 1;
                }
            }
        }
    }
    if traffic > 0 && traffic_closed == traffic {
        return Impact::All;
    }
    if traffic_closed > 0 {
        return Impact::Lane;
    }
    if ramp_closed {
        return Impact::Ramp;
    }
    let prose = status_text.to_ascii_lowercase();
    if prose.contains("all") && prose.contains("closed") && prose.contains("traffic") {
        return Impact::All;
    }
    if prose.contains("closed") && prose.contains("traffic") && !prose.contains("shoulder only") {
        return Impact::Lane;
    }
    if prose.contains("ramp") && prose.contains("closed") {
        return Impact::Ramp;
    }
    Impact::None
}

fn parse_iowa(body: Option<&Value>, lat: f64, lon: f64) -> Parsed {
    let Some(body) = body else { return unreadable() };
    let Some(features) = features_of(body) else { return unreadable() };
    let mut events = Vec::new();
    let mut routine_omitted = 0;
    for feature in features {
        let props = feature.get("properties").unwrap_or(feature);
        if field(props, &["ROAD_CONDITION"]).is_some() || field(props, &["HL_PAVEMENT_CONDITION"]).is_some() {
            match iowa_condition(feature, props, lat, lon) {
                Winter::Routine => routine_omitted += 1,
                Winter::Event(event) => events.push(event),
                Winter::Outside => {}
            }
        } else if let Some(event) = iowa_event(feature, props, lat, lon) {
            events.push(event);
        }
    }
    Parsed { events, routine_omitted, unreadable: false }
}

fn iowa_event(feature: &Value, props: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let style = field(props, &["STYLE"]).unwrap_or_default().to_ascii_lowercase();
    if style == "future_event" {
        return None;
    }
    let point = in_circle(lat, lon, &geo_points(feature.get("geometry")))?;
    let route = field(props, &["Route"]).or_else(|| field(props, &["ROUTE_NAME"]));
    let phrase = field(props, &["phrase"]).or_else(|| field(props, &["headline"]));
    let affects = matches!(style.as_str(), "closure" | "lane_closure" | "restriction" | "warning" | "roadwork");
    let severity = if style == "closure" { "alert" } else if affects { "warn" } else { "info" };
    let kind = if style == "closure" || style == "lane_closure" {
        "closure"
    } else if style == "roadwork" {
        "roadwork"
    } else {
        "incident"
    };
    let link = field(props, &["linktxt"]);
    let summary = match (&phrase, field(props, &["msg0"])) {
        (Some(a), Some(b)) => Some(format!("{a} · {b}")),
        (Some(a), None) => Some(a.clone()),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    Some(make_event(TrafficEvent {
        id: format!("iowa:{}", field(props, &["ID"]).or_else(|| field(props, &["OBJECTID"])).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
        title: field(props, &["headline"]).or_else(|| join_words(&[phrase.clone(), route.clone()])).unwrap_or_else(|| "Iowa road event".into()),
        kind: kind.into(),
        severity: severity.into(),
        affects_travel: affects,
        summary,
        road: route,
        direction: None,
        lat: point.0,
        lon: point.1,
        updated_at: match (field(props, &["UpdateDate"]), field(props, &["UpdateTime"])) {
            (Some(date), Some(time)) => Some(format!("{date} {time}")),
            (Some(date), None) => Some(date),
            (None, _) => field(props, &["gisupdated"]),
        },
        detail_url: link.filter(|url| url.starts_with("http://") || url.starts_with("https://")).or_else(|| Some("https://511ia.org/".into())),
        feed_name: FeedId::Iowa.name().into(),
    }))
}

fn iowa_condition(feature: &Value, props: &Value, lat: f64, lon: f64) -> Winter {
    let condition = field(props, &["ROAD_CONDITION"]).or_else(|| field(props, &["HL_PAVEMENT_CONDITION"])).unwrap_or_default();
    let primary = match (
        props.get("PRIMARY_LATITUDE").and_then(num_of),
        props.get("PRIMARY_LONGITUDE").and_then(num_of),
    ) {
        (Some(lat), Some(lon)) if in_world(lat, lon) => Some((lat, lon)),
        _ => None,
    };
    let mut points = vec![primary];
    points.extend(geo_points(feature.get("geometry")));
    let Some(point) = in_circle(lat, lon, &points) else { return Winter::Outside };
    match surface_rank(&condition) {
        Rank::Routine => Winter::Routine,
        rank => Winter::Event(make_event(TrafficEvent {
            id: format!("iowa-road:{}", field(props, &["SEGMENT_ID"]).or_else(|| field(props, &["OBJECTID"])).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
            title: format!("{condition} · {}", field(props, &["ROUTE_NAME"]).or_else(|| field(props, &["NAMEID"])).unwrap_or_else(|| "road".into())),
            kind: "condition".into(),
            severity: match rank { Rank::Alert => "alert", Rank::Warn => "warn", Rank::Routine => "info" }.into(),
            affects_travel: true,
            summary: field(props, &["LONG_NAME"]),
            road: field(props, &["ROUTE_NAME"]).or_else(|| field(props, &["NAMEID"])),
            direction: None,
            lat: point.0,
            lon: point.1,
            updated_at: epoch(props.get("CARS_MSG_UPDATE_DATE")),
            detail_url: Some("https://511ia.org/".into()),
            feed_name: FeedId::Iowa.name().into(),
        })),
    }
}

fn surface_rank(condition: &str) -> Rank {
    let value = condition.to_ascii_lowercase();
    if value.is_empty() || ["seasonal", "normal", "clear", "dry", "bare", "wet", "damp"].iter().any(|needle| value.contains(needle)) {
        return Rank::Routine;
    }
    if value.contains("impassable") || value.contains("closed") {
        return Rank::Alert;
    }
    Rank::Warn
}

fn parse_open511(body: Option<&Value>, lat: f64, lon: f64) -> Parsed {
    let Some(body) = body else { return unreadable() };
    let Some(events) = body.get("events").and_then(|v| v.as_array()) else { return unreadable() };
    let mut out = Vec::new();
    for row in events {
        if let Some(event) = open511_event(row, lat, lon) {
            out.push(event);
        }
    }
    Parsed { events: out, routine_omitted: 0, unreadable: false }
}

fn open511_event(row: &Value, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let point = in_circle(lat, lon, &geo_points(row.get("geography")))?;
    let event_type = field(row, &["event_type"]).unwrap_or_default().to_ascii_uppercase();
    let severity_name = field(row, &["severity"]).unwrap_or_default().to_ascii_uppercase();
    let mut impact = OpenImpact::None;
    let mut road_names = Vec::new();
    let mut direction = None;
    if let Some(roads) = row.get("roads").and_then(|v| v.as_array()) {
        for road in roads {
            if direction.is_none() {
                direction = field(road, &["direction"]);
            }
            if let Some(name) = field(road, &["name"]) {
                road_names.push(name);
            }
            impact = worse_open(impact, road_state_impact(&field(road, &["state"]).unwrap_or_default()));
        }
    }
    let description = field(row, &["description"]);
    let headline = field(row, &["headline"]);
    let weather = event_type == "WEATHER_CONDITION" || event_type == "ROAD_CONDITION";
    let incident = event_type == "INCIDENT" || event_type.contains("CLOSURE");
    let affects = impact != OpenImpact::None
        || severity_name == "MAJOR"
        || severity_name == "MODERATE"
        || incident
        || (weather && severity_name != "MINOR");
    let severity = if impact == OpenImpact::Closed || (severity_name == "MAJOR" && (incident || impact != OpenImpact::None)) {
        "alert"
    } else if affects {
        "warn"
    } else {
        "info"
    };
    let kind = if impact == OpenImpact::Closed || event_type.contains("CLOSURE") {
        "closure"
    } else if weather {
        "condition"
    } else if event_type == "CONSTRUCTION" {
        "roadwork"
    } else {
        "incident"
    };
    let title = match (&headline, &description) {
        (Some(head), Some(body)) => format!("{head}: {}", clip(body, 140)),
        (None, Some(body)) => body.clone(),
        (Some(head), None) => head.clone(),
        (None, None) => "Road event".into(),
    };
    Some(make_event(TrafficEvent {
        id: format!("open511:{}", field(row, &["id"]).unwrap_or_else(|| format!("{},{}", point.0, point.1))),
        title,
        kind: kind.into(),
        severity: severity.into(),
        affects_travel: affects,
        summary: description.as_deref().map(|text| clip(text, 500)),
        road: if road_names.is_empty() { None } else { Some(road_names.join(", ")) },
        direction,
        lat: point.0,
        lon: point.1,
        updated_at: field(row, &["updated"]).or_else(|| field(row, &["created"])),
        detail_url: field(row, &["url"]),
        feed_name: FeedId::Open511.name().into(),
    }))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenImpact {
    None,
    Partial,
    Closed,
}

fn road_state_impact(state: &str) -> OpenImpact {
    let value = state.to_ascii_uppercase();
    if value.is_empty() || value == "ALL_LANES_OPEN" || value == "UNKNOWN" {
        return OpenImpact::None;
    }
    if value.contains("SHOULDER") && !value.contains("LANE") {
        return OpenImpact::None;
    }
    if value == "CLOSED" || value.contains("ALL_LANES_CLOSED") {
        return OpenImpact::Closed;
    }
    if value.contains("CLOSED") || value.contains("ALTERNATING") {
        return OpenImpact::Partial;
    }
    OpenImpact::None
}

fn worse_open(current: OpenImpact, next: OpenImpact) -> OpenImpact {
    if open_rank(next) > open_rank(current) { next } else { current }
}

fn open_rank(impact: OpenImpact) -> u8 {
    match impact {
        OpenImpact::None => 0,
        OpenImpact::Partial => 1,
        OpenImpact::Closed => 2,
    }
}

fn parse_compass(xml: &str, lat: f64, lon: f64) -> Parsed {
    let lower = xml.to_ascii_lowercase();
    if !lower.contains("<incidentdata") && !lower.contains("<status") {
        return unreadable();
    }
    let mut events = Vec::new();
    let mut search = 0;
    while let Some(rel) = lower[search..].find("<incident") {
        let start = search + rel;
        let after = start + "<incident".len();
        let end_rel = lower[after..].find("</incident>").unwrap_or(lower.len() - after);
        let chunk = &xml[start..after + end_rel];
        if let Some(event) = compass_event(chunk, lat, lon) {
            events.push(event);
        }
        search = after + end_rel;
        if search >= lower.len() {
            break;
        }
    }
    Parsed { events, routine_omitted: 0, unreadable: false }
}

fn compass_event(chunk: &str, lat: f64, lon: f64) -> Option<TrafficEvent> {
    let status = xml_text(chunk, "status").unwrap_or_default().to_ascii_lowercase();
    if status.contains("cleared") || status.contains("cancel") || status.contains("expired") {
        return None;
    }
    let point = in_circle(lat, lon, &[compass_point(xml_text(chunk, "lat").as_deref(), xml_text(chunk, "lon").as_deref())])?;
    let description = xml_text(chunk, "desc").unwrap_or_else(|| "Road incident".into());
    let severity_name = xml_text(chunk, "severity").unwrap_or_default().to_ascii_lowercase();
    let lanes = chunk.to_ascii_lowercase().contains("<isblocked>true</isblocked>")
        || xml_text(chunk, "affectedLanesDescription").unwrap_or_default().to_ascii_lowercase().contains("closed");
    let closed_road = description.to_ascii_lowercase().contains("bridge closed")
        || description.to_ascii_lowercase().contains("road closed")
        || description.to_ascii_lowercase().contains("all lanes")
        || description.to_ascii_lowercase().contains("closed due");
    let affects = lanes || closed_road || description.to_ascii_lowercase().contains("delay") || severity_name == "high" || severity_name == "medium";
    let severity = if closed_road || severity_name == "high" || severity_name == "major" { "alert" } else if affects { "warn" } else { "info" };
    let id = chunk.split("id=\"").nth(1).and_then(|rest| rest.split('"').next()).filter(|id| !id.is_empty()).unwrap_or("event");
    Some(make_event(TrafficEvent {
        id: format!("compass:{id}"),
        title: description,
        kind: if closed_road { "closure" } else { "incident" }.into(),
        severity: severity.into(),
        affects_travel: affects,
        summary: xml_text(chunk, "affectedLanesDescription"),
        road: xml_text(chunk, "roadway"),
        direction: xml_text(chunk, "direction"),
        lat: point.0,
        lon: point.1,
        updated_at: xml_text(chunk, "lastUpdatedTimestamp").or_else(|| xml_text(chunk, "createdTimestamp")),
        detail_url: Some("https://newengland511.org/".into()),
        feed_name: FeedId::Compass.name().into(),
    }))
}

fn compass_point(lat_raw: Option<&str>, lon_raw: Option<&str>) -> Option<(f64, f64)> {
    let mut lat = lat_raw?.trim().parse::<f64>().ok()?;
    let mut lon = lon_raw?.trim().parse::<f64>().ok()?;
    if lat.abs() > 90.0 {
        lat /= 1_000_000.0;
    }
    if lon.abs() > 180.0 {
        lon /= 1_000_000.0;
    }
    if in_world(lat, lon) { Some((lat, lon)) } else { None }
}

fn xml_text(block: &str, tag: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let open = format!("<{tag}");
    let start = lower.find(&open.to_ascii_lowercase())?;
    let after = &block[start + open.len()..];
    let lower_after = after.to_ascii_lowercase();
    let gt = lower_after.find('>')?;
    let rest = &after[gt + 1..];
    let close = format!("</{tag}>");
    let end = rest.to_ascii_lowercase().find(&close.to_ascii_lowercase())?;
    let text = rest[..end].trim();
    if text.is_empty() { None } else { Some(text.to_string()) }
}

fn in_circle(lat: f64, lon: f64, points: &[Option<(f64, f64)>]) -> Option<(f64, f64)> {
    let mut best = None;
    let mut best_miles = f64::INFINITY;
    for point in points.iter().flatten() {
        if !in_world(point.0, point.1) {
            continue;
        }
        let miles = miles_between(lat, lon, point.0, point.1);
        if miles <= active_radius() && miles < best_miles {
            best = Some(*point);
            best_miles = miles;
        }
    }
    best
}

fn make_event(mut event: TrafficEvent) -> TrafficEvent {
    event.title = clip(&event.title, 220);
    if event.title.is_empty() {
        event.title = "Road event".into();
    }
    event.summary = event.summary.and_then(|text| {
        let clipped = clip(&text, 500);
        if clipped.is_empty() { None } else { Some(clipped) }
    });
    event
}

fn path_points(value: Option<&Value>) -> Vec<Option<(f64, f64)>> {
    let Some(row) = value else { return vec![] };
    let mut points = vec![
        lon_lat_array(row.get("ClosureStartLocation")),
        lon_lat_array(row.get("ClosureEndLocation")),
    ];
    if let Some(line) = row.get("Polyline").and_then(|v| v.as_array()) {
        for pair in line {
            points.push(lon_lat_array(Some(pair)));
        }
    }
    points
}

fn lon_lat_array(value: Option<&Value>) -> Option<(f64, f64)> {
    let arr = value?.as_array()?;
    let lon = num_of(arr.first()?)?;
    let lat = num_of(arr.get(1)?)?;
    if in_world(lat, lon) { Some((lat, lon)) } else { None }
}

fn geo_points(geometry: Option<&Value>) -> Vec<Option<(f64, f64)>> {
    let Some(row) = geometry else { return vec![] };
    let Some(coords) = row.get("coordinates").and_then(|v| v.as_array()) else { return vec![] };
    let kind = field(row, &["type"]).unwrap_or_default();
    if kind == "Point" {
        return vec![lon_lat_array(Some(&Value::Array(coords.clone())))];
    }
    if kind == "LineString" || kind == "MultiPoint" {
        return coords.iter().map(|pair| lon_lat_array(Some(pair))).collect();
    }
    if kind == "MultiLineString" || kind == "Polygon" {
        let mut out = Vec::new();
        for line in coords {
            if let Some(pairs) = line.as_array() {
                for pair in pairs {
                    out.push(lon_lat_array(Some(pair)));
                }
            }
        }
        return out;
    }
    vec![]
}

fn features_of(body: &Value) -> Option<Vec<&Value>> {
    let obj = body.as_object()?;
    if obj.contains_key("error") {
        return None;
    }
    Some(obj.get("features")?.as_array()?.iter().collect())
}

fn object_rows<'a>(body: &'a Value, keys: &[&str]) -> Option<Vec<&'a Value>> {
    if let Some(arr) = body.as_array() {
        return Some(arr.iter().filter(|v| v.is_object()).collect());
    }
    let obj = body.as_object()?;
    if obj.contains_key("error") || obj.contains_key("Error") {
        return None;
    }
    for key in keys {
        if let Some(arr) = obj.get(*key).and_then(|v| v.as_array()) {
            return Some(arr.iter().filter(|v| v.is_object()).collect());
        }
    }
    None
}

fn lat_lon_fields(row: &Value) -> Option<(f64, f64)> {
    let lat = row.get("lat").or_else(|| row.get("Lat")).or_else(|| row.get("Latitude")).or_else(|| row.get("latitude")).and_then(num_of)?;
    let lon = row.get("lon").or_else(|| row.get("Lon")).or_else(|| row.get("Longitude")).or_else(|| row.get("longitude")).and_then(num_of)?;
    if in_world(lat, lon) { Some((lat, lon)) } else { None }
}

/// Alerts and incidents stay when they were touched in the last day.
/// A row with no usable time is not treated as active.
fn penndot_current(row: &Value) -> bool {
    let now = chrono::Utc::now().timestamp_millis();
    let touched = newest_penndot_time(row, &["LastUpdate", "DateTimeVerified", "CreateTime"]);
    let when = touched.or_else(|| newest_penndot_time(row, &["DateTimeEventOccurs", "DateTimeNotified"]));
    match when {
        None => false,
        Some(ms) if ms > now => ms - now <= PENNDOT_EVENT_MS,
        Some(ms) => now - ms <= PENNDOT_EVENT_MS,
    }
}

fn newest_penndot_time(row: &Value, names: &[&str]) -> Option<i64> {
    let mut newest: Option<i64> = None;
    for name in names {
        let Some(raw) = pd_field(row, name) else { continue };
        let Some(ms) = parse_penndot_time(&raw) else { continue };
        newest = Some(newest.map(|kept| kept.max(ms)).unwrap_or(ms));
    }
    newest
}

fn penndot_active_closure(lane: &str, kind_name: &str) -> bool {
    matches!(lane, "closed" | "ramp closure" | "no entry access") || kind_name == "bridge outage"
}

/// The live feed includes these keys. A planned row does not, even when its lane is closed.
fn penndot_live_row(row: &Value) -> bool {
    pd_raw(row, "ActualDateTimeOpened").is_some() || pd_raw(row, "DateTimeVerified").is_some()
}

fn repetition<'a>(row: &'a Value) -> Option<&'a Value> {
    pd_raw(row, "EventRepetitionDetails").filter(|value| value.is_object())
}

fn schedule_ended(row: &Value, now: i64) -> bool {
    let Some(rep) = repetition(row) else { return false };
    let Some(raw) = pd_field(rep, "EndDate") else { return false };
    if raw.eq_ignore_ascii_case("n/a") {
        return false;
    }
    let Some(end) = parse_penndot_time(&raw) else { return false };
    let until = if date_only(&raw) { end + PENNDOT_EVENT_MS - 1 } else { end };
    until < now
}

fn schedule_includes_now(row: &Value, now: i64) -> bool {
    let Some(rep) = repetition(row) else { return false };
    let Some(start_raw) = pd_field(rep, "StartDate") else { return false };
    let Some(end_raw) = pd_field(rep, "EndDate") else { return false };
    if start_raw.eq_ignore_ascii_case("n/a") || end_raw.eq_ignore_ascii_case("n/a") {
        return false;
    }
    let (Some(start), Some(end)) = (parse_penndot_time(&start_raw), parse_penndot_time(&end_raw)) else {
        return false;
    };
    let until = if date_only(&end_raw) { end + PENNDOT_EVENT_MS - 1 } else { end };
    if now < start || now > until {
        return false;
    }
    if let Some(occurs) = pd_field(rep, "Occurs") {
        if !occurs_today(&occurs, now) {
            return false;
        }
    }
    let start_min = pd_field(rep, "DailyStartTime").as_deref().and_then(clock_minutes);
    let end_min = pd_field(rep, "DailyEndTime").as_deref().and_then(clock_minutes);
    let (Some(start_min), Some(end_min)) = (start_min, end_min) else { return true };
    let Some(minute) = eastern_minute(now) else { return true };
    if end_min >= start_min { minute >= start_min && minute <= end_min } else { minute >= start_min || minute <= end_min }
}

fn occurs_today(occurs: &str, now: i64) -> bool {
    let value = occurs.trim().to_ascii_lowercase();
    if value.is_empty() || value == "n/a" || value == "daily" {
        return true;
    }
    let Some(weekday) = eastern_weekday(now) else { return true };
    let name = match weekday {
        chrono::Weekday::Mon => "monday",
        chrono::Weekday::Tue => "tuesday",
        chrono::Weekday::Wed => "wednesday",
        chrono::Weekday::Thu => "thursday",
        chrono::Weekday::Fri => "friday",
        chrono::Weekday::Sat => "saturday",
        chrono::Weekday::Sun => "sunday",
    };
    if value == "weekdays" {
        return name != "saturday" && name != "sunday";
    }
    if value == "weekends" {
        return name == "saturday" || name == "sunday";
    }
    value.contains(name)
}

fn eastern_weekday(now_ms: i64) -> Option<chrono::Weekday> {
    let utc = chrono::DateTime::from_timestamp_millis(now_ms)?;
    let offset = if eastern_is_dst(utc.year(), utc.month(), utc.day()) { 4 } else { 5 };
    Some((utc - chrono::Duration::hours(offset)).weekday())
}

fn eastern_minute(now_ms: i64) -> Option<u32> {
    let utc = chrono::DateTime::from_timestamp_millis(now_ms)?;
    let offset = if eastern_is_dst(utc.year(), utc.month(), utc.day()) { 4 } else { 5 };
    let eastern = utc - chrono::Duration::hours(offset);
    Some(eastern.hour() * 60 + eastern.minute())
}

fn clock_minutes(raw: &str) -> Option<u32> {
    let text = raw.trim();
    if text.is_empty() || text.eq_ignore_ascii_case("n/a") {
        return None;
    }
    let mut parts = text.split_whitespace();
    let clock = parts.next()?;
    let marker = parts.next();
    if parts.next().is_some() {
        return None;
    }
    let mut clock_parts = clock.split(':');
    let mut hour: u32 = clock_parts.next()?.parse().ok()?;
    let minute: u32 = clock_parts.next()?.parse().ok()?;
    if clock_parts.next().is_some() || minute > 59 {
        return None;
    }
    if let Some(marker) = marker {
        if marker.eq_ignore_ascii_case("pm") {
            if hour < 12 { hour += 12; }
        } else if marker.eq_ignore_ascii_case("am") {
            if hour == 12 { hour = 0; }
        } else {
            return None;
        }
    }
    if hour > 23 { return None; }
    Some(hour * 60 + minute)
}

fn date_only(raw: &str) -> bool {
    let text = raw.trim();
    !text.contains(':') && (text.len() == 10 || text.contains('/'))
}

/// Keep an alert or incident that is still active, or a road the feed still reports closed.
fn penndot_listed(row: &Value, lane: &str, kind_name: &str) -> bool {
    let now = chrono::Utc::now().timestamp_millis();
    if penndot_cleared(row, lane, kind_name) || schedule_ended(row, now) {
        return false;
    }
    if penndot_active_closure(lane, kind_name) && (penndot_live_row(row) || schedule_includes_now(row, now)) {
        return true;
    }
    penndot_current(row)
}

/// The feed marks a cleared alert or incident. A closed road is not this.
fn penndot_cleared(row: &Value, lane: &str, kind_name: &str) -> bool {
    if pd_field(row, "ActualDateTimeOpened").is_some() || lane == "open" || kind_name == "incident cleared" {
        return true;
    }
    let status = ["EventStatus", "Status", "EventState"]
        .into_iter()
        .filter_map(|name| pd_field(row, name))
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    status.contains("cleared")
        || status.contains("cancel")
        || status.contains("expired")
        || status.contains("resolved")
        || status.contains("inactive")
        || status.contains("completed")
        || status.contains("ended")
        || status.contains("archived")
        || status.contains("lifted")
}

fn eastern_is_dst(year: i32, month: u32, day: u32) -> bool {
    if !(3..=11).contains(&month) {
        return false;
    }
    if (4..11).contains(&month) {
        return true;
    }
    let sunday = nth_sunday(year, month, if month == 3 { 2 } else { 1 });
    if month == 3 { day >= sunday } else { day < sunday }
}

fn nth_sunday(year: i32, month: u32, n: u32) -> u32 {
    let first = chrono::NaiveDate::from_ymd_opt(year, month, 1).expect("calendar date");
    let weekday = first.weekday().num_days_from_sunday();
    let first_sunday = if weekday == 0 { 1 } else { 8 - weekday };
    first_sunday + (n - 1) * 7
}

fn parse_penndot_time(value: &str) -> Option<i64> {
    let text = value.trim();
    if text.is_empty() || text.eq_ignore_ascii_case("n/a") || text.eq_ignore_ascii_case("na") {
        return None;
    }
    if let Ok(when) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(when.timestamp_millis());
    }
    if let Some(ms) = parse_slash_date(text) {
        return Some(ms);
    }
    let normalized = text.replace('T', " ");
    let naive = chrono::NaiveDateTime::parse_from_str(&normalized, "%Y-%m-%d %H:%M:%S")
        .ok()
        .or_else(|| chrono::NaiveDateTime::parse_from_str(&normalized, "%Y-%m-%d %H:%M").ok())
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(normalized.trim(), "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(0, 0, 0))
        })?;
    eastern_millis(naive)
}

fn eastern_millis(naive: chrono::NaiveDateTime) -> Option<i64> {
    let date = naive.date();
    let offset_hours = if eastern_is_dst(date.year(), date.month(), date.day()) { 4 } else { 5 };
    Some((naive.and_utc() + chrono::Duration::hours(offset_hours)).timestamp_millis())
}

/// `M/D/YYYY`, with an optional `h:mm AM` clock. Winter conditions use that form.
fn parse_slash_date(text: &str) -> Option<i64> {
    let mut parts = text.split_whitespace();
    let date = parts.next()?;
    let time = parts.next();
    let marker = parts.next();
    if parts.next().is_some() || !date.contains('/') {
        return None;
    }
    let mut date_parts = date.split('/');
    let month: u32 = date_parts.next()?.parse().ok()?;
    let day: u32 = date_parts.next()?.parse().ok()?;
    let year: i32 = date_parts.next()?.parse().ok()?;
    if date_parts.next().is_some() {
        return None;
    }
    let (mut hour, minute, second) = if let Some(time) = time {
        let mut clock = time.split(':');
        let hour: u32 = clock.next()?.parse().ok()?;
        let minute: u32 = clock.next()?.parse().ok()?;
        let second: u32 = clock.next().unwrap_or("0").parse().ok()?;
        if clock.next().is_some() {
            return None;
        }
        (hour, minute, second)
    } else {
        (0, 0, 0)
    };
    if let Some(marker) = marker {
        if marker.eq_ignore_ascii_case("pm") {
            if hour < 12 { hour += 12; }
        } else if marker.eq_ignore_ascii_case("am") {
            if hour == 12 { hour = 0; }
        } else {
            return None;
        }
    } else if time.is_some() {
        return None;
    }
    let naive = chrono::NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour, minute, second)?;
    eastern_millis(naive)
}

fn pd_field(row: &Value, name: &str) -> Option<String> {
    pd_raw(row, name).and_then(text_of)
}

fn pd_raw<'a>(row: &'a Value, name: &str) -> Option<&'a Value> {
    let obj = row.as_object()?;
    if let Some(value) = obj.get(name) {
        return Some(value);
    }
    obj.iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value)
}

struct PenndotBodies {
    events: Result<Value, String>,
    planned: Result<Value, String>,
    winter: Result<Value, String>,
}

const EVENT_CACHE_TTL: Duration = Duration::from_secs(20);

struct EventCache {
    at: Instant,
    key: u64,
    events: Result<Value, String>,
    planned: Result<Value, String>,
    winter: Result<Value, String>,
}

static EVENT_CACHE: Mutex<Option<EventCache>> = Mutex::new(None);

fn auth_key(user: &str, pass: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in user.bytes().chain(std::iter::once(0u8)).chain(pass.bytes()) {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn load_penndot_events(client: &reqwest::blocking::Client, user: &str, pass: &str) -> PenndotBodies {
    let key = auth_key(user, pass);
    if let Ok(guard) = EVENT_CACHE.lock() {
        if let Some(cache) = guard.as_ref() {
            if cache.key == key && cache.at.elapsed() < EVENT_CACHE_TTL {
                return PenndotBodies {
                    events: cache.events.clone(),
                    planned: cache.planned.clone(),
                    winter: cache.winter.clone(),
                };
            }
        }
    }
    let user_live = user.to_string();
    let pass_live = pass.to_string();
    let user_planned = user.to_string();
    let pass_planned = pass.to_string();
    let user_winter = user.to_string();
    let pass_winter = pass.to_string();
    let bodies = thread::scope(|scope| {
        let live = scope.spawn(|| get_json(client, PENNDOT_LIVE, Auth::Basic { user: &user_live, pass: &pass_live }));
        let planned = scope.spawn(|| {
            get_json(client, PENNDOT_PLANNED, Auth::Basic { user: &user_planned, pass: &pass_planned })
        });
        let winter = scope.spawn(|| {
            get_json(client, PENNDOT_WINTER, Auth::Basic { user: &user_winter, pass: &pass_winter })
        });
        PenndotBodies {
            events: live.join().unwrap_or_else(|_| Err("did not respond.".into())),
            planned: planned.join().unwrap_or_else(|_| Err("did not respond.".into())),
            winter: winter.join().unwrap_or_else(|_| Err("did not respond.".into())),
        }
    });
    let failed = bodies.events.is_err() && bodies.planned.is_err() && bodies.winter.is_err();
    if !failed {
        if let Ok(mut guard) = EVENT_CACHE.lock() {
            *guard = Some(EventCache {
                at: Instant::now(),
                key,
                events: bodies.events.clone(),
                planned: bodies.planned.clone(),
                winter: bodies.winter.clone(),
            });
        }
    }
    bodies
}

fn empty_traffic(lat: f64, lon: f64, label: Option<String>, radius_mi: f64, bounds: Box) -> TrafficPayload {
    TrafficPayload {
        lat,
        lon,
        label: label.and_then(|label| {
            let trimmed = label.trim().to_string();
            if trimmed.is_empty() { None } else { Some(trimmed) }
        }),
        radius_mi,
        bounds: TrafficBounds {
            south: bounds.south,
            west: bounds.west,
            north: bounds.north,
            east: bounds.east,
        },
        feeds: Vec::new(),
        events: Vec::new(),
        routine_omitted: 0,
        cameras: Vec::new(),
        cameras_omitted: 0,
    }
}

fn lat_lon_pair(value: Option<&Value>) -> Option<(f64, f64)> {
    let raw = text_of(value?)?;
    let mut parts = raw.split(',');
    let lat = parts.next()?.trim().parse().ok()?;
    let lon = parts.next()?.trim().parse().ok()?;
    if in_world(lat, lon) { Some((lat, lon)) } else { None }
}

fn midpoint(a: Option<(f64, f64)>, b: Option<(f64, f64)>) -> Option<(f64, f64)> {
    match (a, b) {
        (Some(a), Some(b)) => Some(((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0)),
        _ => None,
    }
}

fn epoch(value: Option<&Value>) -> Option<String> {
    let n = num_of(value?)?;
    let ms = if n > 10_000_000_000.0 { n } else { n * 1000.0 };
    let secs = (ms / 1000.0).floor() as i64;
    let nanos = ((ms - secs as f64 * 1000.0) * 1_000_000.0).round() as u32;
    chrono::DateTime::from_timestamp(secs, nanos).map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

fn unreadable() -> Parsed {
    Parsed { events: vec![], routine_omitted: 0, unreadable: true }
}

fn limit_events(events: Vec<TrafficEvent>) -> Vec<TrafficEvent> {
    let mut ranked = events;
    ranked.sort_by(compare_events);
    if ranked.len() <= MAX_EVENTS {
        return ranked;
    }
    let mut important = Vec::new();
    let mut rest = Vec::new();
    for event in ranked {
        if event.affects_travel { important.push(event); } else { rest.push(event); }
    }
    important.extend(rest);
    important.truncate(MAX_EVENTS);
    important.sort_by(compare_events);
    important
}

fn compare_events(a: &TrafficEvent, b: &TrafficEvent) -> std::cmp::Ordering {
    severity_rank(&a.severity)
        .cmp(&severity_rank(&b.severity))
        .then_with(|| a.title.cmp(&b.title))
        .then_with(|| a.id.cmp(&b.id))
}

fn severity_rank(severity: &str) -> u8 {
    match severity {
        "alert" => 0,
        "warn" => 1,
        _ => 2,
    }
}

fn region_bounds(lat: f64, lon: f64, miles: f64) -> Box {
    let d_lat = miles / MILES_PER_DEG_LAT;
    let cos = (lat * PI / 180.0).cos();
    let miles_per_deg_lon = (MILES_PER_DEG_LAT * cos.abs()).max(1.0);
    let d_lon = miles / miles_per_deg_lon;
    Box {
        south: (lat - d_lat).clamp(-90.0, 90.0),
        north: (lat + d_lat).clamp(-90.0, 90.0),
        west: (lon - d_lon).max(-180.0),
        east: (lon + d_lon).min(180.0),
    }
}

fn feeds_for(bounds: &Box) -> Vec<FeedId> {
    let mut ids = Vec::new();
    if intersects(bounds, &PENNDOT) { ids.push(FeedId::Penndot); }
    if intersects(bounds, &OHIO) { ids.push(FeedId::Ohgo); }
    if intersects(bounds, &MARYLAND) { ids.push(FeedId::Chart); }
    if intersects(bounds, &IOWA) { ids.push(FeedId::Iowa); }
    if intersects(bounds, &BRITISH_COLUMBIA) { ids.push(FeedId::Open511); }
    if intersects(bounds, &MAINE) || intersects(bounds, &NEW_HAMPSHIRE) || intersects(bounds, &VERMONT) {
        ids.push(FeedId::Compass);
    }
    ids
}

fn compass_networks(bounds: &Box) -> Vec<&'static str> {
    let mut networks = Vec::new();
    if intersects(bounds, &MAINE) { networks.push("Maine"); }
    if intersects(bounds, &NEW_HAMPSHIRE) { networks.push("NewHampshire"); }
    if intersects(bounds, &VERMONT) { networks.push("Vermont"); }
    networks
}

fn intersects(a: &Box, b: &Box) -> bool {
    a.south <= b.north && a.north >= b.south && a.west <= b.east && a.east >= b.west
}

fn miles_between(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r = 3958.7613;
    let p1 = lat1 * PI / 180.0;
    let p2 = lat2 * PI / 180.0;
    let d_lat = (lat2 - lat1) * PI / 180.0;
    let d_lon = (lon2 - lon1) * PI / 180.0;
    let h = (d_lat / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (d_lon / 2.0).sin().powi(2);
    2.0 * r * h.sqrt().min(1.0).asin()
}

struct RadiusGuard {
    previous: f64,
}

impl RadiusGuard {
    fn set(miles: f64) -> Self {
        let previous = ACTIVE_RADIUS.with(|cell| cell.replace(miles));
        Self { previous }
    }
}

impl Drop for RadiusGuard {
    fn drop(&mut self) {
        let previous = self.previous;
        ACTIVE_RADIUS.with(|cell| cell.set(previous));
    }
}

fn active_radius() -> f64 {
    ACTIVE_RADIUS.with(|cell| cell.get())
}

fn traffic_radius(value: Option<&Value>) -> f64 {
    let raw = value
        .and_then(num_of)
        .filter(|number| number.is_finite())
        .unwrap_or(REGION_MILES);
    raw.round().clamp(MIN_RADIUS_MILES, MAX_RADIUS_MILES)
}

struct CameraList {
    cameras: Vec<TrafficCamera>,
    omitted: usize,
    note: Option<String>,
}

impl CameraList {
    fn empty() -> Self {
        Self { cameras: Vec::new(), omitted: 0, note: None }
    }
}

fn read_cameras(
    body: Option<&Result<Value, String>>,
    lat: f64,
    lon: f64,
    radius_mi: f64,
) -> CameraList {
    let Some(body) = body else {
        return CameraList::empty();
    };
    match body {
        Err(error) => CameraList {
            cameras: Vec::new(),
            omitted: 0,
            note: Some(format!("PennDOT cameras {error}")),
        },
        Ok(value) => {
            let parsed = parse_penndot_cameras(value, lat, lon, radius_mi);
            if parsed.unreadable && parsed.cameras.is_empty() {
                return CameraList {
                    cameras: Vec::new(),
                    omitted: 0,
                    note: Some("PennDOT cameras returned data this app could not read.".into()),
                };
            }
            let note = if parsed.cameras.is_empty() {
                Some("No PennDOT cameras are inside this radius.".into())
            } else if parsed.omitted > 0 {
                Some(format!(
                    "Showing the nearest {} of {} PennDOT cameras inside this radius.",
                    parsed.cameras.len(),
                    parsed.cameras.len() + parsed.omitted
                ))
            } else {
                None
            };
            CameraList { cameras: parsed.cameras, omitted: parsed.omitted, note }
        }
    }
}

struct ParsedCameras {
    cameras: Vec<TrafficCamera>,
    omitted: usize,
    unreadable: bool,
}

fn parse_penndot_cameras(body: &Value, lat: f64, lon: f64, radius_mi: f64) -> ParsedCameras {
    let rows = body.as_array().or_else(|| body.get("data").and_then(Value::as_array));
    let Some(rows) = rows else {
        return ParsedCameras { cameras: Vec::new(), omitted: 0, unreadable: true };
    };
    let mut found = Vec::new();
    for row in rows {
        if row.get("visible").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let point = row
            .pointer("/latLng/geography/wellKnownText")
            .and_then(Value::as_str)
            .and_then(wkt_point);
        let Some((point_lat, point_lon)) = point else { continue };
        let miles = miles_between(lat, lon, point_lat, point_lon);
        if miles > radius_mi {
            continue;
        }
        let views = camera_views(row.get("images"));
        if views.is_empty() {
            continue;
        }
        let id = field(row, &["id"]).unwrap_or_else(|| views[0].id.clone());
        found.push(TrafficCamera {
            id: format!("penndot-cam:{id}"),
            name: field(row, &["location", "cameraName"]).unwrap_or_else(|| format!("PennDOT camera {id}")),
            road: field(row, &["roadway"]),
            county: field(row, &["county"]),
            lat: point_lat,
            lon: point_lon,
            miles: (miles * 10.0).round() / 10.0,
            views,
        });
    }
    found.sort_by(|a, b| {
        a.miles
            .partial_cmp(&b.miles)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.id.cmp(&b.id))
    });
    let omitted = found.len().saturating_sub(MAX_LISTED_CAMERAS);
    found.truncate(MAX_LISTED_CAMERAS);
    ParsedCameras { cameras: found, omitted, unreadable: false }
}

fn camera_views(value: Option<&Value>) -> Vec<TrafficCameraView> {
    let Some(rows) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut views = Vec::new();
    for row in rows {
        if row.get("blocked").and_then(Value::as_bool) == Some(true)
            || row.get("disabled").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let Some(id) = row.get("imageUrl").and_then(Value::as_str).and_then(snapshot_id) else {
            continue;
        };
        let label = field(row, &["description"]).unwrap_or_else(|| format!("View {}", views.len() + 1));
        views.push(TrafficCameraView {
            id: id.to_string(),
            label,
            image_url: format!("https://www.511pa.com/map/Cctv/{id}"),
        });
    }
    views
}

fn snapshot_id(path: &str) -> Option<&str> {
    let rest = path.strip_prefix("/map/Cctv/")?;
    if !rest.is_empty() && rest.chars().all(|ch| ch.is_ascii_digit()) {
        Some(rest)
    } else {
        None
    }
}

fn wkt_point(value: &str) -> Option<(f64, f64)> {
    let upper = value.to_ascii_uppercase();
    let start = upper.find("POINT")?;
    let open = value[start..].find('(')?;
    let close = value[start + open..].find(')')?;
    let inner = &value[start + open + 1..start + open + close];
    let mut parts = inner.split_whitespace();
    let lon: f64 = parts.next()?.parse().ok()?;
    let lat: f64 = parts.next()?.parse().ok()?;
    if in_world(lat, lon) { Some((lat, lon)) } else { None }
}

static CAMERA_RECORDS: Mutex<Option<(Instant, Vec<Value>)>> = Mutex::new(None);

fn load_penndot_cameras(client: &reqwest::blocking::Client) -> Result<Value, String> {
    if let Ok(guard) = CAMERA_RECORDS.lock() {
        if let Some((at, records)) = guard.as_ref() {
            if at.elapsed() < CAMERA_CACHE {
                return Ok(serde_json::json!({ "data": records }));
            }
        }
    }
    let first = get_camera_page(client, 0)?;
    let rows = first
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "returned data this app could not read.".to_string())?;
    let total = first.get("recordsTotal").and_then(num_of).unwrap_or(rows.len() as f64) as usize;
    let mut records = rows;
    let mut starts = Vec::new();
    let mut start = CAMERA_PAGE;
    while start < total && start < 2000 {
        starts.push(start);
        start += CAMERA_PAGE;
    }
    for chunk in starts.chunks(4) {
        let pages = thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|page_start| {
                    let page_start = *page_start;
                    scope.spawn(move || get_camera_page(client, page_start))
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap_or_else(|_| Err("did not respond.".into())))
                .collect::<Vec<_>>()
        });
        for page in pages {
            if let Ok(page) = page {
                if let Some(data) = page.get("data").and_then(Value::as_array) {
                    records.extend(data.iter().cloned());
                }
            }
        }
    }
    if let Ok(mut guard) = CAMERA_RECORDS.lock() {
        *guard = Some((Instant::now(), records.clone()));
    }
    Ok(serde_json::json!({ "data": records }))
}

fn camera_page_url(start: usize) -> String {
    let query = serde_json::json!({
        "columns": [
            {"data": null, "name": ""},
            {"name": "sortOrder", "s": true},
            {"name": "dotDistrict", "s": true},
            {"name": "county", "s": true},
            {"name": "roadway", "s": true},
            {"name": "turnpikeOnly"},
            {"name": "location"},
            {"name": "cameraName"},
            {"name": "district"},
            {"data": 9, "name": ""}
        ],
        "order": [{"column": 1, "dir": "asc"}],
        "start": start,
        "length": CAMERA_PAGE,
        "search": {"value": ""}
    });
    let mut url = url::Url::parse(PENNDOT_CAMERAS).expect("511pa cameras");
    url.query_pairs_mut()
        .append_pair("query", &query.to_string())
        .append_pair("lang", "en-US");
    url.to_string()
}

fn get_camera_page(client: &reqwest::blocking::Client, start: usize) -> Result<Value, String> {
    let response = client
        .get(camera_page_url(start))
        .header("x-requested-with", "XMLHttpRequest")
        .send()
        .map_err(|_| "did not respond.".to_string())?;
    if !response.status().is_success() {
        return Err("did not respond.".into());
    }
    response.json().map_err(|_| "returned data this app could not read.".into())
}

fn report(id: FeedId, status: &str, detail: Option<String>) -> TrafficFeedReport {
    TrafficFeedReport { id: id.as_str().into(), name: id.name().into(), status: status.into(), detail }
}

fn place_label(params: &std::collections::BTreeMap<String, Value>) -> Option<String> {
    let loc = params.get("location")?.as_object()?;
    if loc.get("confirmed")?.as_bool() != Some(true) {
        return None;
    }
    let label = loc.get("label")?.as_str()?.trim();
    if label.is_empty() { None } else { Some(label.to_string()) }
}

fn secret(secrets: &std::collections::BTreeMap<String, String>, key: &str) -> Option<String> {
    secrets.get(key).map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
}

enum Auth<'a> {
    None,
    Basic { user: &'a str, pass: &'a str },
    #[allow(dead_code)]
    Ohgo(&'a str),
}

fn get_json(client: &reqwest::blocking::Client, url: &str, auth: Auth<'_>) -> Result<Value, String> {
    let mut req = client.get(url);
    req = match auth {
        Auth::None => req,
        Auth::Basic { user, pass } => req.basic_auth(user, Some(pass)),
        Auth::Ohgo(key) => req.header("authorization", format!("APIKEY {key}")),
    };
    let response = req.send().map_err(|_| "did not respond.".to_string())?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED || response.status() == reqwest::StatusCode::FORBIDDEN {
        return Err("refused the saved credentials.".into());
    }
    if !response.status().is_success() {
        return Err("did not respond.".into());
    }
    response.json().map_err(|_| "returned data this app could not read.".into())
}

fn get_text(client: &reqwest::blocking::Client, url: &str) -> Result<String, String> {
    let response = client.get(url).send().map_err(|_| "did not respond.".to_string())?;
    if !response.status().is_success() {
        return Err("did not respond.".into());
    }
    response.text().map_err(|_| "returned data this app could not read.".into())
}

fn iowa_url(base: &str, bounds: &Box) -> String {
    let mut url = url::Url::parse(base).expect("iowa url");
    url.query_pairs_mut()
        .append_pair("where", "1=1")
        .append_pair("outFields", "*")
        .append_pair("returnGeometry", "true")
        .append_pair("f", "geojson")
        .append_pair("outSR", "4326")
        .append_pair("inSR", "4326")
        .append_pair("geometry", &format!("{},{},{},{}", bounds.west, bounds.south, bounds.east, bounds.north))
        .append_pair("geometryType", "esriGeometryEnvelope")
        .append_pair("spatialRel", "esriSpatialRelIntersects")
        .append_pair("resultRecordCount", "2000");
    url.to_string()
}

fn field(row: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = row.get(*key).and_then(text_of) {
            return Some(text);
        }
    }
    None
}

fn text_of(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
        }
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn num_of(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

fn join_words(parts: &[Option<String>]) -> Option<String> {
    let text = parts.iter().flatten().map(|part| part.trim()).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() { None } else { Some(text) }
}

fn clip(value: &str, max: usize) -> String {
    let text = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= max {
        return text;
    }
    let mut out = text.chars().take(max.saturating_sub(1)).collect::<String>();
    out.push('…');
    out
}

fn in_world(lat: f64, lon: f64) -> bool {
    (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lon)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Datelike;
    use serde_json::json;

    fn event_by<'a>(events: &'a [TrafficEvent], id: &str) -> Option<&'a TrafficEvent> {
        events.iter().find(|event| event.id == id)
    }

    fn recent_penndot_stamp() -> String {
        let utc = chrono::Utc::now() - chrono::Duration::hours(1);
        let guess = if eastern_is_dst(utc.year(), utc.month(), utc.day()) { 4 } else { 5 };
        let eastern = utc - chrono::Duration::hours(guess);
        let date = eastern.date_naive();
        let offset = if eastern_is_dst(date.year(), date.month(), date.day()) { 4 } else { 5 };
        (utc - chrono::Duration::hours(offset)).format("%Y-%m-%d %H:%M:%S").to_string()
    }

    #[test]
    fn penn_hills_uses_pennsylvania_and_ohio_and_keeps_travel_impacts() {
        let events = json!({"Values": [
            {"EventID": 581, "EventType": "roadwork", "Facility": "HITE RD", "Direction": "eastbound", "FromLocLatLong": "40.566278,-79.795637", "ToLocLatLong": "40.570501,-79.790632", "LaneStatus": "lane restriction", "Description": "Roadwork on HITE RD eastbound. There is a lane restriction.", "LastUpdate": recent_penndot_stamp(), "ActualDateTimeOpened": ""},
            {"EventID": 9, "EventType": "crash", "Facility": "I-76", "FromLocLatLong": "41.900000,-77.000000", "LaneStatus": "closed", "Description": "Too far"},
            {"EventID": 10, "EventType": "crash", "Facility": "US 22", "FromLocLatLong": "40.450000,-79.800000", "LaneStatus": "open", "ActualDateTimeOpened": "2019-08-27 15:00:00", "Description": "Reopened"},
            {"EventID": 11, "EventType": "disabled vehicle", "Facility": "PA 8", "FromLocLatLong": "40.480000,-79.840000", "LaneStatus": "shoulder closed", "Description": "Disabled vehicle on the shoulder.", "LastUpdate": recent_penndot_stamp()}
        ]});
        let recent = recent_penndot_stamp();
        let winter = json!({"Values": [
            {"RoadSectionID": 1, "Facility": "I-376", "Condition": "Clear", "FromLocLatLong": "40.470000,-79.850000", "ToLocLatLong": "40.490000,-79.820000"},
            {"RoadSectionID": 2, "Facility": "I-79", "Condition": "Icy", "FromLocLatLong": "40.520000,-80.020000", "ToLocLatLong": "40.560000,-80.080000", "LastUpdate": recent},
            {"RoadSectionID": 3, "Facility": "US 30", "Condition": "Wet with Freezing Conditions", "FromLocLatLong": "40.430000,-79.900000", "ToLocLatLong": "40.440000,-79.880000", "LastUpdate": recent}
        ]});
        let incidents = json!({"Results": [
            {"Id": "oh-1", "Latitude": 40.9, "Longitude": -80.7, "RouteName": "I-80", "Category": "Accident", "RoadStatus": "Partial Closure", "Description": "Crash on I-80 westbound."},
            {"Id": "oh-far", "Latitude": 41.5, "Longitude": -83.0, "Description": "Far Ohio crash.", "RoadStatus": "Closed"}
        ]});
        let delays = json!({"Results": [
            {"Id": "delay-1", "Latitude": 40.85, "Longitude": -80.55, "RouteName": "I-76", "DelayTime": 12, "CurrentAvgSpeed": 25, "NormalAvgSpeed": 65, "Description": "Slowdown on I-76."},
            {"Id": "delay-small", "Latitude": 40.8, "Longitude": -80.5, "RouteName": "I-680", "DelayTime": 1, "CurrentAvgSpeed": 62, "NormalAvgSpeed": 65, "Description": "Small slowdown."}
        ]});
        let collected = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: Some("Penn Hills".into()),
            penndot: true,
            ohgo: true,
            penndot_events: Some(&Ok(events)),
            penndot_planned: None,
            penndot_winter: Some(&Ok(winter)),
            penndot_only: false,
            ohgo_incidents: Some(&Ok(incidents)),
            ohgo_delays: Some(&Ok(delays)),
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        let events = &collected.traffic.events;
        assert_eq!(event_by(events, "penndot:581").unwrap().severity, "warn");
        assert_eq!(event_by(events, "penndot:581").unwrap().kind, "roadwork");
        assert!(event_by(events, "penndot:9").is_none());
        assert!(event_by(events, "penndot:10").is_none());
        assert!(!event_by(events, "penndot:11").unwrap().affects_travel);
        assert_eq!(event_by(events, "penndot-winter:2").unwrap().severity, "alert");
        assert_eq!(event_by(events, "penndot-winter:3").unwrap().severity, "warn");
        assert!(event_by(events, "ohgo:oh-1").unwrap().affects_travel);
        assert!(event_by(events, "ohgo:oh-far").is_none());
        assert_eq!(event_by(events, "ohgo-delay:delay-1").unwrap().severity, "alert");
        assert!(!event_by(events, "ohgo-delay:delay-small").unwrap().affects_travel);
        assert_eq!(collected.traffic.routine_omitted, 1);
        assert!(collected.attribution.contains("PennDOT 511"));
        assert!(collected.attribution.contains("Esri basemap"));
    }

    #[test]
    fn missing_credentials_and_uncovered_regions_are_explicit() {
        let home = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: None,
            penndot: false,
            ohgo: false,
            penndot_events: None,
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        assert!(home.traffic.feeds.iter().any(|feed| feed.id == "penndot" && feed.status == "needs-credentials"));
        assert!(!home.traffic.feeds.iter().any(|feed| feed.id == "ohgo"));
        assert!(home.note.contains("PennDOT username"));
        assert!(home.note.contains("80-mile radius"));
        let denver = collect_traffic(CollectArgs {
            lat: 39.74,
            lon: -104.99,
            label: None,
            penndot: false,
            ohgo: false,
            penndot_events: None,
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        assert!(denver.traffic.feeds.is_empty());
        assert!(denver.note.contains("No free real-time incident feed"));
    }

    #[test]
    fn chart_iowa_open511_and_compass_keep_travel_impacts() {
        let chart_events = json!({"data": [
            {"id": "signal", "type": 249, "description": "Action Event", "lat": 39.3, "lon": -76.6, "incidentType": "Other", "trafficAlert": false, "lanes": []},
            {"id": "crash", "type": 2, "description": "Incident @ I-95", "lat": 39.3, "lon": -76.62, "incidentType": "Personal Injury", "trafficAlert": true, "lanes": [{"laneDescription": "L1", "laneType": "Traffic Lane", "laneStatus": "closed"}]}
        ]});
        let chart_closures = json!({"data": [
            {"id": "ramp", "description": "Active Closure", "lat": 39.4, "lon": -77.4, "closureStartDate": -1, "lanes": [{"laneDescription": "Rt OffRamp", "laneType": "Right Off Ramp", "laneStatus": "closed"}, {"laneDescription": "L1", "laneType": "Traffic Lane", "laneStatus": "open"}]},
            {"id": "shoulder", "description": "Shoulder only", "lat": 39.2, "lon": -76.7, "closureStartDate": -1, "lanes": [{"laneDescription": "RS", "laneType": "Shoulder", "laneStatus": "closed"}]}
        ]});
        let chart = collect_traffic(CollectArgs {
            lat: 39.29,
            lon: -76.61,
            label: None,
            penndot: false,
            ohgo: false,
            penndot_events: None,
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: Some(&Ok(chart_events)),
            chart_closures: Some(&Ok(chart_closures)),
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        assert!(event_by(&chart.traffic.events, "chart:signal").is_none());
        assert!(event_by(&chart.traffic.events, "chart:crash").unwrap().affects_travel);
        assert_eq!(event_by(&chart.traffic.events, "chart-closure:ramp").unwrap().severity, "warn");
        assert!(event_by(&chart.traffic.events, "chart-closure:shoulder").is_none());

        let iowa_events = json!({"type": "FeatureCollection", "features": [
            {"type": "Feature", "geometry": {"type": "Point", "coordinates": [-93.6, 41.6]}, "properties": {"ID": "IA-1", "STYLE": "closure", "headline": "I-80 closed", "Route": "I-80", "linktxt": "https://511ia.org/event/IA-1"}},
            {"type": "Feature", "geometry": {"type": "Point", "coordinates": [-93.61, 41.61]}, "properties": {"ID": "IA-later", "STYLE": "future_event", "headline": "Next month"}}
        ]});
        let iowa_roads = json!({"type": "FeatureCollection", "features": [
            {"type": "Feature", "geometry": {"type": "LineString", "coordinates": [[-93.6, 41.6]]}, "properties": {"SEGMENT_ID": 9, "ROAD_CONDITION": "Seasonal", "PRIMARY_LATITUDE": 41.6, "PRIMARY_LONGITUDE": -93.6, "ROUTE_NAME": "I-35"}},
            {"type": "Feature", "geometry": {"type": "LineString", "coordinates": [[-93.62, 41.62]]}, "properties": {"SEGMENT_ID": 10, "ROAD_CONDITION": "Ice", "PRIMARY_LATITUDE": 41.62, "PRIMARY_LONGITUDE": -93.62, "ROUTE_NAME": "US 65"}}
        ]});
        let iowa = collect_traffic(CollectArgs {
            lat: 41.6,
            lon: -93.6,
            label: None,
            penndot: false,
            ohgo: false,
            penndot_events: None,
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: Some(&Ok(iowa_events)),
            iowa_conditions: Some(&Ok(iowa_roads)),
            open511: None,
            compass: None,
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        assert_eq!(event_by(&iowa.traffic.events, "iowa:IA-1").unwrap().detail_url.as_deref(), Some("https://511ia.org/event/IA-1"));
        assert!(event_by(&iowa.traffic.events, "iowa:IA-later").is_none());
        assert_eq!(iowa.traffic.routine_omitted, 1);
        assert_eq!(event_by(&iowa.traffic.events, "iowa-road:10").unwrap().kind, "condition");

        let open511 = json!({"events": [
            {"id": "drivebc.ca/rest", "headline": "CONSTRUCTION", "severity": "MINOR", "event_type": "CONSTRUCTION", "description": "Rest area closed.", "geography": {"type": "Point", "coordinates": [-123.1, 49.25]}, "roads": [{"name": "Highway 1", "state": "ALL_LANES_OPEN"}]},
            {"id": "drivebc.ca/shut", "headline": "CLOSED", "severity": "MAJOR", "event_type": "INCIDENT", "description": "Highway closed.", "geography": {"type": "Point", "coordinates": [-123.12, 49.25]}, "roads": [{"state": "CLOSED"}]},
            {"id": "drivebc.ca/far", "severity": "MAJOR", "event_type": "INCIDENT", "geography": {"type": "Point", "coordinates": [-120.0, 51.0]}, "roads": [{"state": "CLOSED"}]}
        ]});
        let bc = collect_traffic(CollectArgs {
            lat: 49.25,
            lon: -123.12,
            label: None,
            penndot: false,
            ohgo: false,
            penndot_events: None,
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: Some(&Ok(open511)),
            compass: None,
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        assert!(!event_by(&bc.traffic.events, "open511:drivebc.ca/rest").unwrap().affects_travel);
        assert_eq!(event_by(&bc.traffic.events, "open511:drivebc.ca/shut").unwrap().severity, "alert");
        assert!(event_by(&bc.traffic.events, "open511:drivebc.ca/far").is_none());

        let xml = r#"<status><incidentData><incident id="ME26-003760"><desc>Brunswick Route 1 northbound Right Lane closed due to Bridge Maintenance use caution and expect delays</desc><lat>43813515</lat><lon>-70303726</lon><status>Verified</status><severity>Medium</severity><affectedLanesDescription>Right lane closed</affectedLanesDescription></incident><incident id="ME-cleared"><desc>Cleared earlier</desc><lat>43660000</lat><lon>-70260000</lon><status>Cleared</status></incident></incidentData></status>"#;
        let maine = collect_traffic(CollectArgs {
            lat: 43.66,
            lon: -70.26,
            label: None,
            penndot: false,
            ohgo: false,
            penndot_events: None,
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: Some(&Ok(xml.into())),
            radius_mi: 80.0,
            penndot_cameras: None,
        });
        let lane = event_by(&maine.traffic.events, "compass:ME26-003760").unwrap();
        assert!(lane.affects_travel);
        assert!((lane.lat - 43.813515).abs() < 0.0001);
        assert!(event_by(&maine.traffic.events, "compass:ME-cleared").is_none());
    }

    #[test]
    fn radius_keeps_nearby_roads_and_lists_penndot_cameras() {
        let near = json!({"Values": [
            {"EventID": 581, "EventType": "roadwork", "Facility": "HITE RD", "FromLocLatLong": "40.566278,-79.795637", "LaneStatus": "lane restriction", "Description": "Roadwork on HITE RD.", "LastUpdate": recent_penndot_stamp()},
            {"EventID": 9, "EventType": "crash", "Facility": "I-76", "FromLocLatLong": "41.900000,-77.000000", "LaneStatus": "closed", "Description": "Too far east to be in a short radius.", "ActualDateTimeOpened": ""}
        ]});
        let tight = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: None,
            radius_mi: 5.0,
            penndot: true,
            ohgo: false,
            penndot_events: Some(&Ok(near.clone())),
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            penndot_cameras: None,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
        });
        assert_eq!(tight.traffic.radius_mi, 5.0);
        assert!(event_by(&tight.traffic.events, "penndot:581").is_none());
        assert!(tight.note.contains("5-mile radius"));

        let cameras = json!({"data": [
            {"id": 100, "visible": true, "location": "I-376 @ Penn Hills", "roadway": "I-376", "county": "Allegheny", "latLng": {"geography": {"wellKnownText": "POINT (-79.835 40.475)"}}, "images": [{"id": 55, "imageUrl": "/map/Cctv/55", "description": "Eastbound", "blocked": false}]},
            {"id": 101, "visible": true, "location": "Far camera", "latLng": {"geography": {"wellKnownText": "POINT (-78.9 41.3)"}}, "images": [{"id": 57, "imageUrl": "/map/Cctv/57", "blocked": false}]},
            {"id": 102, "visible": false, "location": "Hidden", "latLng": {"geography": {"wellKnownText": "POINT (-79.835 40.475)"}}, "images": [{"imageUrl": "/map/Cctv/58"}]},
            {"id": 103, "visible": true, "location": "Blocked", "latLng": {"geography": {"wellKnownText": "POINT (-79.835 40.475)"}}, "images": [{"imageUrl": "https://evil.example/map/Cctv/59", "blocked": true}]}
        ]});
        let wide = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: None,
            radius_mi: 200.0,
            penndot: true,
            ohgo: false,
            penndot_events: Some(&Ok(near)),
            penndot_winter: None,
            penndot_planned: None,
            penndot_only: false,
            penndot_cameras: Some(&Ok(cameras)),
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
        });
        assert_eq!(wide.traffic.radius_mi, 200.0);
        assert!(event_by(&wide.traffic.events, "penndot:581").is_some());
        assert!(event_by(&wide.traffic.events, "penndot:9").is_some());
        assert_eq!(wide.traffic.cameras.len(), 2);
        assert_eq!(wide.traffic.cameras[0].id, "penndot-cam:100");
        assert_eq!(wide.traffic.cameras[0].views[0].image_url, "https://www.511pa.com/map/Cctv/55");
        assert!(wide.note.contains("opened from the list"));
        assert!(wide.attribution.contains("511PA cameras"));
    }

    #[test]
    fn live_penndot_camel_case_includes_closures_and_drops_duplicates() {
        let live = json!({"values": [
            {"eventID": 581, "eventType": "roadwork", "facility": "HITE RD", "direction": "eastbound", "fromLocLatLong": "40.566278,-79.795637", "toLocLatLong": "40.570501,-79.790632", "laneStatus": "Lane Restriction", "description": "Roadwork on HITE RD eastbound.", "lastUpdate": recent_penndot_stamp(), "actualDateTimeOpened": ""},
            {"eventID": 12, "eventType": "special event", "facility": "PA 28", "fromLocLatLong": "40.50,-79.90", "laneStatus": "Closed", "description": "Closed for an event.", "actualDateTimeOpened": ""},
            {"eventID": 13, "eventType": "other incident", "facility": "I-79", "fromLocLatLong": "40.48,-79.84", "laneStatus": "hauler restriction", "description": "Hauler restriction on I-79.", "lastUpdate": recent_penndot_stamp()},
            {"eventID": 14, "eventType": "incident cleared", "facility": "US 22", "fromLocLatLong": "40.45,-79.80", "laneStatus": "open", "description": "Cleared"}
        ]});
        let planned = json!({"values": [
            {"eventID": 581, "eventType": "roadwork", "facility": "HITE RD", "fromLocLatLong": "40.566278,-79.795637", "laneStatus": "Closed", "description": "Duplicate of the live event."},
            {"eventID": 15, "eventType": "special event", "facility": "PA 8", "fromLocLatLong": "40.49,-79.86", "laneStatus": "Closed", "description": "Planned closure.", "lastUpdate": recent_penndot_stamp()}
        ]});
        let winter = json!({"values": [
            {"roadSectionID": 4, "facility": "I-80", "condition": "Clear", "conditionID": 1, "fromLocLatLong": "40.50,-79.90", "toLocLatLong": "40.51,-79.88"},
            {"roadSectionID": 5, "facility": "I-79", "condition": "Snow Packed/Significant Snow Cover", "conditionID": 4, "fromLocLatLong": "40.52,-80.02", "toLocLatLong": "40.56,-80.08", "lastUpdate": recent_penndot_stamp()}
        ]});
        let collected = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: None,
            radius_mi: 80.0,
            penndot: true,
            ohgo: false,
            penndot_events: Some(&Ok(live)),
            penndot_planned: Some(&Ok(planned)),
            penndot_winter: Some(&Ok(winter)),
            penndot_cameras: None,
            penndot_only: true,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
        });
        let events = &collected.traffic.events;
        assert_eq!(event_by(events, "penndot:581").unwrap().kind, "roadwork");
        assert_eq!(event_by(events, "penndot:581").unwrap().severity, "warn");
        assert_eq!(events.iter().filter(|event| event.id == "penndot:581").count(), 1);
        assert_eq!(event_by(events, "penndot:12").unwrap().kind, "closure");
        assert_eq!(event_by(events, "penndot:12").unwrap().severity, "alert");
        assert!(event_by(events, "penndot:13").unwrap().affects_travel);
        assert!(event_by(events, "penndot:14").is_none());
        assert_eq!(event_by(events, "penndot:15").unwrap().kind, "closure");
        assert!(event_by(events, "penndot-winter:4").is_none());
        assert_eq!(event_by(events, "penndot-winter:5").unwrap().severity, "alert");
        assert!(collected.traffic.cameras.is_empty());
        assert_eq!(collected.traffic.routine_omitted, 1);
    }

    fn eastern_date(offset_days: i64) -> String {
        let utc = chrono::Utc::now() + chrono::Duration::days(offset_days);
        let guess = if eastern_is_dst(utc.year(), utc.month(), utc.day()) { 4 } else { 5 };
        (utc - chrono::Duration::hours(guess)).format("%Y-%m-%d").to_string()
    }

    fn recent_ampm() -> String {
        let utc = chrono::Utc::now() - chrono::Duration::hours(1);
        let guess = if eastern_is_dst(utc.year(), utc.month(), utc.day()) { 4 } else { 5 };
        let eastern = utc - chrono::Duration::hours(guess);
        let date = eastern.date_naive();
        let offset = if eastern_is_dst(date.year(), date.month(), date.day()) { 4 } else { 5 };
        let eastern = utc - chrono::Duration::hours(offset);
        let hour24 = eastern.format("%H").to_string().parse::<u32>().unwrap_or(0);
        let marker = if hour24 >= 12 { "PM" } else { "AM" };
        let hour12 = match hour24 {
            0 => 12,
            13..=23 => hour24 - 12,
            _ => hour24,
        };
        format!(
            "{}/{}/{} {}:{:02} {}",
            eastern.format("%m").to_string().parse::<u32>().unwrap_or(1),
            eastern.format("%d").to_string().parse::<u32>().unwrap_or(1),
            eastern.format("%Y"),
            hour12,
            eastern.format("%M").to_string().parse::<u32>().unwrap_or(0),
            marker
        )
    }

    #[test]
    fn penndot_keeps_live_closures_and_drops_inactive_alerts() {
        let recent = recent_penndot_stamp();
        let ampm = recent_ampm();
        let start = eastern_date(-1);
        let end = eastern_date(1);
        let live = json!({"Values": [
            {"EventID": 16, "EventType": "roadwork", "Facility": "PA 380", "FromLocLatLong": "40.480000,-79.840000", "LaneStatus": "lane restriction", "Description": "Old roadwork", "LastUpdate": "2019-08-27 14:31:55"},
            {"EventID": 17, "EventType": "crash", "Facility": "I-376", "FromLocLatLong": "40.470000,-79.830000", "LaneStatus": "closed", "Description": "Still closed", "LastUpdate": "2019-08-27 14:31:55", "ActualDateTimeOpened": ""},
            {"EventID": 18, "EventType": "crash", "Facility": "US 22", "FromLocLatLong": "40.460000,-79.820000", "LaneStatus": "lane restriction", "Description": "Cleared crash", "LastUpdate": recent, "EventStatus": "Cleared"},
            {"EventID": 19, "EventType": "disabled vehicle", "Facility": "PA 8", "FromLocLatLong": "40.490000,-79.850000", "LaneStatus": "traffic disruption", "Description": "No timestamp"}
        ]});
        let planned = json!({"Values": [
            {"EventID": 20, "EventType": "roadwork", "Facility": "PA 380", "FromLocLatLong": "40.481000,-79.841000", "LaneStatus": "lane restriction", "Description": "Old plan", "LastUpdate": "2019-08-27 14:31:55"},
            {"EventID": 21, "EventType": "special event", "Facility": "PA 28", "FromLocLatLong": "40.500000,-79.900000", "LaneStatus": "Closed", "Description": "Old planned closure", "LastUpdate": "2019-08-27 14:31:55"},
            {"EventID": 22, "EventType": "special event", "Facility": "Butler St", "FromLocLatLong": "40.485000,-79.845000", "LaneStatus": "Closed", "Description": "Plan includes today", "LastUpdate": "2019-08-27 14:31:55", "EventRepetitionDetails": {"StartDate": start, "EndDate": end, "Occurs": "daily"}},
            {"EventID": 23, "EventType": "special event", "Facility": "Frankstown Rd", "FromLocLatLong": "40.475000,-79.850000", "LaneStatus": "Closed", "Description": "Plan already ended", "LastUpdate": recent, "EventRepetitionDetails": {"StartDate": "2016-09-01", "EndDate": "2016-09-04", "Occurs": "daily"}}
        ]});
        let winter = json!({"Values": [
            {"RoadSectionID": 6, "Facility": "PA 8", "Condition": "Icy", "FromLocLatLong": "40.455000,-79.810000", "ToLocLatLong": "40.460000,-79.800000", "LastUpdate": "04/10/2016 08:21 AM"},
            {"RoadSectionID": 7, "Facility": "PA 380", "Condition": "Snow Covered", "FromLocLatLong": "40.465000,-79.815000", "ToLocLatLong": "40.468000,-79.810000", "LastUpdate": ampm}
        ]});
        let first = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: None,
            radius_mi: 80.0,
            penndot: true,
            ohgo: false,
            penndot_events: Some(&Ok(live)),
            penndot_planned: Some(&Ok(planned)),
            penndot_winter: Some(&Ok(winter)),
            penndot_cameras: None,
            penndot_only: true,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
        });
        assert!(event_by(&first.traffic.events, "penndot:16").is_none());
        assert_eq!(event_by(&first.traffic.events, "penndot:17").unwrap().kind, "closure");
        assert!(event_by(&first.traffic.events, "penndot:18").is_none());
        assert!(event_by(&first.traffic.events, "penndot:19").is_none());
        assert!(event_by(&first.traffic.events, "penndot:20").is_none());
        assert!(event_by(&first.traffic.events, "penndot:21").is_none());
        assert_eq!(event_by(&first.traffic.events, "penndot:22").unwrap().kind, "closure");
        assert!(event_by(&first.traffic.events, "penndot:23").is_none());
        assert!(event_by(&first.traffic.events, "penndot-winter:6").is_none());
        assert_eq!(event_by(&first.traffic.events, "penndot-winter:7").unwrap().severity, "warn");

        let next_live = json!({"Values": [
            {"EventID": 19, "EventType": "disabled vehicle", "Facility": "PA 8", "FromLocLatLong": "40.490000,-79.850000", "LaneStatus": "traffic disruption", "Description": "No timestamp"}
        ]});
        let next = collect_traffic(CollectArgs {
            lat: 40.475,
            lon: -79.835,
            label: None,
            radius_mi: 80.0,
            penndot: true,
            ohgo: false,
            penndot_events: Some(&Ok(next_live)),
            penndot_planned: None,
            penndot_winter: None,
            penndot_cameras: None,
            penndot_only: true,
            ohgo_incidents: None,
            ohgo_delays: None,
            chart_events: None,
            chart_closures: None,
            iowa_events: None,
            iowa_conditions: None,
            open511: None,
            compass: None,
        });
        assert!(event_by(&next.traffic.events, "penndot:17").is_none());
        assert!(event_by(&next.traffic.events, "penndot:21").is_none());
        assert!(event_by(&next.traffic.events, "penndot:19").is_none());
    }
}
