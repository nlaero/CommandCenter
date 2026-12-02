//! TomTom road speed for the traffic map.
//!
//! Each refresh makes one relative-flow request. The saved distance is covered
//! by at most four of those responses, plus at most four closer tiles so local
//! roads are in the picture. Those are fetched one per minute, not by a map
//! tile grid. The key is the OS keyring entry `tomtom.key`. The only stop is
//! 2400 calls in a rolling 24 hours. There is no overnight pause.
//!
//! Tile selection stays aligned with `deploy/pi-web/tomtom-flow.mjs`.

use crate::config::{self, ConfigError};
use crate::secrets;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const KEY_NAME: &str = "tomtom.key";
const FLOW_LIMIT: usize = 2400;
const FLOW_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
const FLOW_REUSE_MS: i64 = 55 * 1000;
const FLOW_MIN_ZOOM: u32 = 5;
const FLOW_MAX_ZOOM: u32 = 12;
const FLOW_LOCAL_ZOOM: u32 = 12;
const FLOW_TILE_CAP: usize = 4;
const FLOW_ROAD_TYPES: &str = "[0,1,2,3,4,5,6,7]";
const MAX_BYTES: usize = 8_000_000;
const TILE: f64 = 256.0;
const MAX_LAT: f64 = 85.05112878;
const MILES_PER_DEG_LAT: f64 = 69.172;

const NEEDS_KEY: &str = "TomTom traffic flow needs an API key.";
const LIMIT_REACHED: &str = "The daily free limit was reached.";
const UNAVAILABLE: &str = "Traffic flow did not respond.";
const KEY_REFUSED: &str = "TomTom refused the traffic flow key.";
const KEY_UNREADABLE: &str = "Traffic flow could not read the saved key.";
const NEED_PLACE: &str = "Confirm a location before traffic flow can load.";

static FLOW_GATE: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FlowTileId {
    z: u32,
    x: u32,
    y: u32,
}

impl FlowTileId {
    fn key(self) -> String {
        format!("{}/{}/{}", self.z, self.x, self.y)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowTile {
    pub z: u32,
    pub x: u32,
    pub y: u32,
    pub pbf: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowResponse {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub tiles: Vec<FlowTile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct Ledger {
    requests: Vec<i64>,
    places: BTreeMap<String, PlaceLedger>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PlaceLedger {
    #[serde(default)]
    tiles: BTreeMap<String, StoredTile>,
    #[serde(default)]
    last_call_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredTile {
    tile: String,
    #[serde(default)]
    fetched_at: String,
    at: i64,
}

enum HttpResult {
    Bytes(Vec<u8>),
    Status(u16),
    Network,
}

pub fn fetch_flow(lat: f64, lon: f64, radius_mi: f64) -> FlowResponse {
    let _guard = FLOW_GATE.lock().unwrap_or_else(|err| err.into_inner());
    let key = match secrets::get_secret(KEY_NAME) {
        Ok(value) => value.and_then(|raw| {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() { None } else { Some(trimmed) }
        }),
        Err(_) => return response("error", Some(KEY_UNREADABLE), Vec::new()),
    };
    let path = match ledger_file() {
        Ok(path) => path,
        Err(_) => return response("error", Some(UNAVAILABLE), Vec::new()),
    };
    run(lat, lon, radius_mi, key.as_deref(), now_ms(), &path, http_get)
}

fn ledger_file() -> Result<PathBuf, ConfigError> {
    let paths = config::resolve_paths()?;
    config::ensure_dirs(&paths)?;
    Ok(PathBuf::from(paths.root).join("tomtom-flow.json"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|dur| dur.as_millis() as i64)
        .unwrap_or(0)
}

fn response(status: &str, detail: Option<&str>, tiles: Vec<FlowTile>) -> FlowResponse {
    let fetched_at = tiles.iter().filter_map(|tile| tile.fetched_at.clone()).max();
    FlowResponse {
        status: status.to_string(),
        detail: detail.map(str::to_string),
        tiles,
        fetched_at,
    }
}

fn held_tiles(wanted: &[FlowTileId], place: &PlaceLedger) -> Vec<FlowTile> {
    let mut tiles = Vec::new();
    for tile in wanted {
        let Some(stored) = place.tiles.get(&tile.key()) else { continue };
        if stored.tile.is_empty() {
            continue;
        }
        tiles.push(FlowTile {
            z: tile.z,
            x: tile.x,
            y: tile.y,
            pbf: stored.tile.clone(),
            fetched_at: if stored.fetched_at.is_empty() { None } else { Some(stored.fetched_at.clone()) },
        });
    }
    tiles
}

fn choose_tile(wanted: &[FlowTileId], place: &PlaceLedger) -> Option<FlowTileId> {
    if let Some(tile) = wanted.iter().copied().find(|tile| {
        place.tiles.get(&tile.key()).map(|stored| stored.tile.is_empty()).unwrap_or(true)
    }) {
        return Some(tile);
    }
    wanted.iter().copied().min_by_key(|tile| place.tiles.get(&tile.key()).map(|stored| stored.at).unwrap_or(0))
}

fn run<F>(lat: f64, lon: f64, radius_mi: f64, key: Option<&str>, now: i64, path: &Path, mut fetch: F) -> FlowResponse
where
    F: FnMut(&str) -> HttpResult,
{
    if !lat.is_finite() || !lon.is_finite() || !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return response("error", Some(NEED_PLACE), Vec::new());
    }
    let Some(key) = key.map(str::trim).filter(|value| !value.is_empty()) else {
        return response("needs-key", Some(NEEDS_KEY), Vec::new());
    };
    let mut ledger = match read_ledger(path) {
        Ok(ledger) => ledger,
        Err(()) => return response("error", Some(UNAVAILABLE), Vec::new()),
    };
    let kept = prune(&ledger.requests, now);
    ledger.requests = kept.clone();
    let radius = clamp_radius(radius_mi);
    let place_key = place_key(lat, lon, radius);
    let wanted = flow_tiles_for(lat, lon, radius);
    let (shown, last_call_at, next_tile) = {
        let place = ledger.places.entry(place_key.clone()).or_default();
        let shown = held_tiles(&wanted, place);
        let last_call_at = place.last_call_at;
        let next_tile = choose_tile(&wanted, place);
        (shown, last_call_at, next_tile)
    };
    if kept.len() >= FLOW_LIMIT {
        return scrub(response("limit", Some(LIMIT_REACHED), shown), key);
    }
    if !shown.is_empty() && last_call_at > 0 && now - last_call_at < FLOW_REUSE_MS {
        return scrub(response("live", None, shown), key);
    }
    let Some(tile) = next_tile else {
        return scrub(response("error", Some(UNAVAILABLE), shown), key);
    };
    let url = flow_request_url(tile, key);
    let outcome = fetch(&url);
    // A dropped connection never reached TomTom's counter. A completed response does.
    if matches!(outcome, HttpResult::Network) {
        return scrub(response("error", Some(UNAVAILABLE), shown), key);
    }
    ledger.requests.push(now);
    if let Some(place) = ledger.places.get_mut(&place_key) {
        place.last_call_at = now;
    }
    if write_ledger(path, &ledger).is_err() {
        return scrub(response("error", Some(UNAVAILABLE), shown), key);
    }
    match outcome {
        HttpResult::Network => scrub(response("error", Some(UNAVAILABLE), shown), key),
        HttpResult::Status(401 | 403) => scrub(response("error", Some(KEY_REFUSED), shown), key),
        HttpResult::Status(_) => scrub(response("error", Some(UNAVAILABLE), shown), key),
        HttpResult::Bytes(bytes) => {
            if bytes.is_empty() || bytes.len() > MAX_BYTES || bytes.first() == Some(&b'{') {
                return scrub(response("error", Some(UNAVAILABLE), shown), key);
            }
            if let Some(place) = ledger.places.get_mut(&place_key) {
                place.tiles.insert(
                    tile.key(),
                    StoredTile {
                        tile: base64_encode(&bytes),
                        fetched_at: fetched_at(now),
                        at: now,
                    },
                );
            }
            let shown = ledger
                .places
                .get(&place_key)
                .map(|place| held_tiles(&wanted, place))
                .unwrap_or_default();
            if write_ledger(path, &ledger).is_err() {
                return scrub(response("error", Some(UNAVAILABLE), shown), key);
            }
            scrub(response("live", None, shown), key)
        }
    }
}

fn scrub(mut body: FlowResponse, key: &str) -> FlowResponse {
    let encoded = serde_json::to_string(&body).unwrap_or_default();
    if !key.is_empty() && encoded.contains(key) {
        body = response("error", Some(UNAVAILABLE), Vec::new());
    }
    body
}

fn fetched_at(now: i64) -> String {
    chrono::DateTime::from_timestamp_millis(now)
        .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

fn read_ledger(path: &Path) -> Result<Ledger, ()> {
    if !path.exists() {
        return Ok(Ledger::default());
    }
    let raw = fs::read_to_string(path).map_err(|_| ())?;
    serde_json::from_str(&raw).map_err(|_| ())
}

fn write_ledger(path: &Path, ledger: &Ledger) -> Result<(), ()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| ())?;
    }
    let raw = serde_json::to_string(ledger).map_err(|_| ())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, raw).map_err(|_| ())?;
    fs::rename(&tmp, path).map_err(|_| ())
}

/// Rolling 24-hour budget. The hour of day is not consulted.
fn prune(stamps: &[i64], now: i64) -> Vec<i64> {
    let mut kept: Vec<i64> = stamps
        .iter()
        .copied()
        .filter(|stamp| *stamp <= now && now - *stamp < FLOW_WINDOW_MS)
        .collect();
    kept.sort_unstable();
    kept
}

fn http_get(url: &str) -> HttpResult {
    let client = match reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(25))
        .user_agent("CommandCenter/0.1 (personal traffic flow; +https://github.com/nlaero/CommandCenter)")
        .build()
    {
        Ok(client) => client,
        Err(_) => return HttpResult::Network,
    };
    let response = match client
        .get(url)
        .header("accept", "application/vnd.mapbox-vector-tile, application/x-protobuf, */*")
        .send()
    {
        Ok(response) => response,
        Err(_) => return HttpResult::Network,
    };
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return HttpResult::Status(status);
    }
    let bytes = match response.bytes() {
        Ok(bytes) => bytes,
        Err(_) => return HttpResult::Status(status),
    };
    match inflate(&bytes) {
        Ok(body) => HttpResult::Bytes(body),
        Err(()) => HttpResult::Status(status),
    }
}

fn inflate(bytes: &[u8]) -> Result<Vec<u8>, ()> {
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let mut decoder = flate2::read::GzDecoder::new(bytes);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out).map_err(|_| ())?;
        return Ok(out);
    }
    Ok(bytes.to_vec())
}

fn flow_request_url(tile: FlowTileId, key: &str) -> String {
    let mut url = url::Url::parse(&format!(
        "https://api.tomtom.com/traffic/map/4/tile/flow/relative/{}/{}/{}.pbf",
        tile.z, tile.x, tile.y
    ))
    .expect("flow url");
    url.query_pairs_mut().append_pair("key", key);
    let mut out = url.to_string();
    out.push_str("&roadTypes=");
    out.push_str(FLOW_ROAD_TYPES);
    out
}

fn clamp_radius(value: f64) -> f64 {
    let raw = if value.is_finite() { value } else { 80.0 };
    raw.round().clamp(5.0, 200.0)
}

fn place_key(lat: f64, lon: f64, radius: f64) -> String {
    format!("{lat:.3},{lon:.3},{radius:.0}")
}

fn clamp_lat(lat: f64) -> f64 {
    lat.clamp(-MAX_LAT, MAX_LAT)
}

fn project(lat: f64, lon: f64, zoom: u32) -> (f64, f64) {
    let lat = clamp_lat(lat);
    let sin = (lat.to_radians()).sin();
    let scale = TILE * 2f64.powi(zoom as i32);
    let x = ((lon + 180.0) / 360.0) * scale;
    let y = (0.5 - ((1.0 + sin) / (1.0 - sin)).ln() / (4.0 * std::f64::consts::PI)) * scale;
    (x, y)
}

fn region_bounds(lat: f64, lon: f64, miles: f64) -> (f64, f64, f64, f64) {
    let d_lat = miles / MILES_PER_DEG_LAT;
    let cos = lat.to_radians().cos();
    let miles_per_deg_lon = (MILES_PER_DEG_LAT * cos.abs()).max(1.0);
    let d_lon = miles / miles_per_deg_lon;
    (
        (lat - d_lat).clamp(-90.0, 90.0),
        (lon - d_lon).max(-180.0),
        (lat + d_lat).clamp(-90.0, 90.0),
        (lon + d_lon).min(180.0),
    )
}

fn tiles_covering(lat: f64, lon: f64, radius_mi: f64, zoom: u32) -> Vec<FlowTileId> {
    let miles = clamp_radius(radius_mi);
    let (south, west, north, east) = region_bounds(lat, lon, miles);
    if west > east {
        let (x, y) = tile_index(lat, lon, zoom);
        return vec![FlowTileId { z: zoom, x, y }];
    }
    let (nw_x, nw_y) = project(north, west, zoom);
    let (se_x, se_y) = project(south, east, zoom);
    let x0 = (nw_x / TILE).floor() as i32;
    let x1 = ((se_x - 1e-9).max(nw_x) / TILE).floor() as i32;
    let y0 = (nw_y / TILE).floor() as i32;
    let y1 = ((se_y - 1e-9).max(nw_y) / TILE).floor() as i32;
    let n = 2i32.pow(zoom);
    let mut tiles = Vec::new();
    for y in y0..=y1 {
        if y < 0 || y >= n {
            continue;
        }
        for x in x0..=x1 {
            let wrapped = ((x % n) + n) % n;
            tiles.push(FlowTileId { z: zoom, x: wrapped as u32, y: y as u32 });
        }
    }
    tiles
}

fn tile_index(lat: f64, lon: f64, zoom: u32) -> (u32, u32) {
    let (x, y) = project(lat, lon, zoom);
    let n = 2i32.pow(zoom);
    let mut tx = (x / TILE).floor() as i32;
    let mut ty = (y / TILE).floor() as i32;
    tx = ((tx % n) + n) % n;
    ty = ty.clamp(0, n - 1);
    (tx as u32, ty as u32)
}

fn local_flow_tiles(lat: f64, lon: f64, zoom: u32) -> Vec<FlowTileId> {
    let (cx, cy) = tile_index(lat, lon, zoom);
    let (px, py) = project(lat, lon, zoom);
    let frac_x = px / TILE - f64::from(cx);
    let frac_y = py / TILE - f64::from(cy);
    let dx: i32 = if frac_x >= 0.5 { 1 } else { -1 };
    let dy: i32 = if frac_y >= 0.5 { 1 } else { -1 };
    let n = 2i32.pow(zoom);
    let mut tiles = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for ox in [0, dx] {
        for oy in [0, dy] {
            let mut x = cx as i32 + ox;
            let y = cy as i32 + oy;
            if y < 0 || y >= n {
                continue;
            }
            x = ((x % n) + n) % n;
            let tile = FlowTileId { z: zoom, x: x as u32, y: y as u32 };
            if seen.insert(tile.key()) {
                tiles.push(tile);
            }
        }
    }
    tiles
}

fn flow_tiles_for(lat: f64, lon: f64, radius_mi: f64) -> Vec<FlowTileId> {
    let mut wide = Vec::new();
    for zoom in (FLOW_MIN_ZOOM..=FLOW_MAX_ZOOM).rev() {
        let tiles = tiles_covering(lat, lon, radius_mi, zoom);
        if !tiles.is_empty() && tiles.len() <= FLOW_TILE_CAP {
            wide = tiles;
            break;
        }
    }
    if wide.is_empty() {
        wide = tiles_covering(lat, lon, radius_mi, FLOW_MIN_ZOOM);
        wide.truncate(FLOW_TILE_CAP);
    }
    if wide.iter().any(|tile| tile.z >= FLOW_LOCAL_ZOOM) {
        return wide;
    }
    let mut seen: std::collections::BTreeSet<String> = wide.iter().map(|tile| tile.key()).collect();
    for tile in local_flow_tiles(lat, lon, FLOW_LOCAL_ZOOM) {
        if seen.insert(tile.key()) {
            wide.push(tile);
        }
    }
    wide
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let n = ((bytes[i] as u32) << 16) | ((bytes[i + 1] as u32) << 8) | bytes[i + 2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    if i < bytes.len() {
        let mut n = (bytes[i] as u32) << 16;
        if i + 1 < bytes.len() {
            n |= (bytes[i + 1] as u32) << 8;
        }
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
            out.push('=');
        } else {
            out.push('=');
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn ids(tiles: &[FlowTileId]) -> Vec<(u32, u32, u32)> {
        tiles.iter().map(|tile| (tile.z, tile.x, tile.y)).collect()
    }

    #[test]
    fn penn_hills_tiles_match_the_shared_fixture() {
        let region = flow_tiles_for(40.475, -79.835, 80.0);
        let wide: Vec<_> = region.iter().filter(|tile| tile.z == 7).copied().collect();
        assert_eq!(ids(&wide), vec![(7, 35, 47), (7, 36, 47), (7, 35, 48), (7, 36, 48)]);
        let local: Vec<_> = region.iter().filter(|tile| tile.z == FLOW_LOCAL_ZOOM).copied().collect();
        assert!(!local.is_empty() && local.len() <= FLOW_TILE_CAP);
        assert!(region.iter().all(|tile| tile.z == 7 || tile.z == FLOW_LOCAL_ZOOM));

        let close = flow_tiles_for(40.475, -79.835, 5.0);
        let close_wide: Vec<_> = close.iter().filter(|tile| tile.z == 11).copied().collect();
        assert_eq!(
            ids(&close_wide),
            vec![(11, 569, 771), (11, 570, 771), (11, 569, 772), (11, 570, 772)]
        );
        assert!(close.iter().any(|tile| tile.z == FLOW_LOCAL_ZOOM));

        let far = flow_tiles_for(40.475, -79.835, 200.0);
        let far_wide: Vec<_> = far.iter().filter(|tile| tile.z == 6).copied().collect();
        assert_eq!(ids(&far_wide), vec![(6, 17, 23), (6, 18, 23), (6, 17, 24), (6, 18, 24)]);
        assert!(far.iter().any(|tile| tile.z == FLOW_LOCAL_ZOOM));
    }

    #[test]
    fn one_request_url_is_a_single_relative_flow_tile() {
        let url = flow_request_url(FlowTileId { z: 7, x: 35, y: 48 }, "unit-test-key");
        assert!(url.starts_with("https://api.tomtom.com/traffic/map/4/tile/flow/relative/7/35/48.pbf?"));
        assert_eq!(url.matches("/tile/flow/").count(), 1);
        assert!(url.contains("key=unit-test-key"));
        assert!(url.contains("roadTypes=[0,1,2,3,4,5,6,7]"));
        assert!(!url.contains("36"));
    }

    #[test]
    fn budget_is_a_rolling_day_and_counts_overnight() {
        let now = 1_780_000_000_000;
        let night = chrono::DateTime::parse_from_rfc3339("2026-06-02T07:30:00Z").unwrap().timestamp_millis();
        assert!(prune(&[], now).len() < FLOW_LIMIT);
        assert_eq!(prune(&vec![now; 2399], now).len(), 2399);
        assert_eq!(prune(&vec![now; 2400], now).len(), 2400);
        assert_eq!(prune(&(0..2400).map(|i| night - i * 1000).collect::<Vec<_>>(), night).len(), 2400);
        assert!(prune(&[now - FLOW_WINDOW_MS], now).is_empty());
        assert_eq!(prune(&[now - FLOW_WINDOW_MS + 1], now).len(), 1);
    }

    #[test]
    fn missing_key_does_not_call_or_store_a_request() {
        let path = std::env::temp_dir().join(format!(
            "cc-tomtom-missing-{}.json",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let mut calls = 0;
        let body = run(40.475, -79.835, 80.0, None, 1_700_000_000_000, &path, |_| {
            calls += 1;
            HttpResult::Bytes(vec![1, 2, 3])
        });
        assert_eq!(body.status, "needs-key");
        assert_eq!(body.detail.as_deref(), Some(NEEDS_KEY));
        assert!(body.tiles.is_empty());
        assert_eq!(calls, 0);
        assert!(!path.exists());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn one_call_per_refresh_then_the_cap_keeps_the_last_flow() {
        let path = std::env::temp_dir().join(format!(
            "cc-tomtom-cap-{}.json",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let mut calls = 0;
        let now = chrono::DateTime::parse_from_rfc3339("2026-06-02T15:00:00Z").unwrap().timestamp_millis();
        let first = run(40.475, -79.835, 80.0, Some("unit-test-key"), now, &path, |url| {
            calls += 1;
            assert_eq!(url.matches("/tile/flow/").count(), 1);
            assert!(url.contains("key=unit-test-key"));
            HttpResult::Bytes(vec![0x1a, 0x00])
        });
        assert_eq!(first.status, "live");
        assert_eq!(first.tiles.len(), 1);
        assert_eq!(calls, 1);
        assert!(!serde_json::to_string(&first).unwrap().contains("unit-test-key"));
        let saved = fs::read_to_string(&path).unwrap();
        assert!(!saved.contains("unit-test-key"));

        let reused = run(40.475, -79.835, 80.0, Some("unit-test-key"), now + 10_000, &path, |_| {
            calls += 1;
            HttpResult::Bytes(vec![9])
        });
        assert_eq!(reused.status, "live");
        assert_eq!(reused.tiles.len(), 1);
        assert_eq!(calls, 1);

        let mut ledger: Ledger = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let night = chrono::DateTime::parse_from_rfc3339("2026-06-02T07:30:00Z").unwrap().timestamp_millis();
        ledger.requests = (0..2400).map(|i| night - i * 1000).collect();
        write_ledger(&path, &ledger).unwrap();
        let stopped = run(40.475, -79.835, 80.0, Some("unit-test-key"), night, &path, |_| {
            calls += 1;
            HttpResult::Bytes(vec![9])
        });
        assert_eq!(stopped.status, "limit");
        assert_eq!(stopped.detail.as_deref(), Some(LIMIT_REACHED));
        assert_eq!(stopped.tiles.len(), 1);
        assert_eq!(stopped.tiles[0].pbf, first.tiles[0].pbf);
        assert_eq!(calls, 1);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn a_dropped_connection_is_not_counted() {
        let path = std::env::temp_dir().join(format!(
            "cc-tomtom-net-{}.json",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let body = run(40.475, -79.835, 80.0, Some("unit-test-key"), 1_700_000_000_000, &path, |_| HttpResult::Network);
        assert_eq!(body.detail.as_deref(), Some(UNAVAILABLE));
        assert!(!path.exists());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn a_refused_key_is_counted_and_not_echoed() {
        let path = std::env::temp_dir().join(format!(
            "cc-tomtom-refused-{}.json",
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let body = run(40.475, -79.835, 80.0, Some("unit-test-key"), 1_700_000_000_000, &path, |_| HttpResult::Status(403));
        assert_eq!(body.detail.as_deref(), Some(KEY_REFUSED));
        assert!(!serde_json::to_string(&body).unwrap().contains("unit-test-key"));
        let ledger: Ledger = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(ledger.requests.len(), 1);
        let _ = fs::remove_file(&path);
    }
}
