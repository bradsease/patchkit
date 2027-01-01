// Canonical activity model, Haversine distance, track normalization,
// finalization, and zero-dependency compact JSON serialization for metadata.

use std::collections::BTreeMap;

/// Number of `f64` slots per trackpoint in the flat WASM output buffer.
/// Layout: [time, lat, lon, ele, dist, hr, cad, power, speed, temp, segIndex]
/// `f64::NAN` represents `null`.
pub const POINT_STRIDE: usize = 11;

pub const IDX_TIME: usize = 0;
pub const IDX_LAT: usize = 1;
pub const IDX_LON: usize = 2;
pub const IDX_ELE: usize = 3;
pub const IDX_DIST: usize = 4;
pub const IDX_HR: usize = 5;
pub const IDX_CAD: usize = 6;
pub const IDX_POWER: usize = 7;
pub const IDX_SPEED: usize = 8;
pub const IDX_TEMP: usize = 9;
pub const IDX_SEG: usize = 10;

const EARTH_RADIUS_M: f64 = 6_371_008.8;

#[inline]
pub fn haversine_meters(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    if !lat1.is_finite() || !lon1.is_finite() || !lat2.is_finite() || !lon2.is_finite() {
        return 0.0;
    }
    let to_rad = core::f64::consts::PI / 180.0;
    let d_lat = (lat2 - lat1) * to_rad;
    let d_lon = (lon2 - lon1) * to_rad;
    let s_lat = (d_lat * 0.5).sin();
    let s_lon = (d_lon * 0.5).sin();
    let a = s_lat * s_lat + (lat1 * to_rad).cos() * (lat2 * to_rad).cos() * s_lon * s_lon;
    let c = 2.0 * a.sqrt().atan2((1.0 - a).max(0.0).sqrt());
    EARTH_RADIUS_M * c
}

#[inline]
pub fn opt_f64(v: Option<f64>) -> f64 {
    v.unwrap_or(f64::NAN)
}

#[derive(Clone, Debug)]
pub enum RawFloatVal {
    Num(f64),
    Text(String),
}

#[derive(Clone, Debug)]
pub struct FloatFinding {
    pub scope: &'static str,
    pub mesg_num: Option<u16>,
    pub field_num: Option<u8>,
    pub field: &'static str,
    pub label: &'static str,
    pub sample_value: String,
    pub count: usize,
}

#[derive(Clone, Debug, Default)]
pub struct Lap {
    pub start_time: Option<f64>,
    pub end_time: Option<f64>,
    pub total_elapsed_time: Option<f64>,
    pub total_timer_time: Option<f64>,
    pub total_distance: Option<f64>,
    pub calories: Option<f64>,
    pub avg_hr: Option<f64>,
    pub max_hr: Option<f64>,
    pub avg_cad: Option<f64>,
    pub max_cad: Option<f64>,
    pub avg_power: Option<f64>,
    pub max_power: Option<f64>,
    pub max_speed: Option<f64>,
    pub intensity: &'static str,
    pub trigger: &'static str,
    pub raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

#[derive(Clone, Debug, Default)]
pub struct SourceMeta {
    pub manufacturer: Option<f64>,
    pub product: Option<f64>,
    pub serial_number: Option<f64>,
    pub time_created: Option<f64>,
    pub has_time_created_field: bool,
    pub local_offset_sec: Option<f64>,
    pub creator: Option<String>,
    pub had_explicit_laps: bool,
    pub track_raw_number: Option<String>,
    pub has_track_raw_number_field: bool,
    pub session_raw_floats: BTreeMap<&'static str, RawFloatVal>,
    pub activity_raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

#[derive(Clone, Debug, Default)]
pub struct SalvageInfo {
    pub reasons: Vec<&'static str>,
    pub recovered_points: usize,
    pub bytes_read: usize,
    pub total_bytes: usize,
}

pub struct RawActivity {
    pub format: &'static str,
    pub file_size: usize,
    pub name: Option<String>,
    pub sport: &'static str,
    pub fit_sport: u16,
    pub fit_sub_sport: u16,
    pub laps: Vec<Lap>,
    pub total_calories: Option<f64>,
    pub session_timer_ms: Option<f64>,
    pub float_findings: Vec<FloatFinding>,
    pub point_raw_floats: Vec<(usize, BTreeMap<&'static str, RawFloatVal>)>,
    pub source_meta: SourceMeta,
    pub salvage: Option<SalvageInfo>,
}

#[inline]
pub fn map_fit_sport_to_canonical(sport_enum: u16) -> &'static str {
    match sport_enum {
        1 => "Running",
        2 => "Cycling",
        _ => "Other",
    }
}

#[inline]
pub fn map_canonical_sport_to_fit(sport: &str) -> u16 {
    if sport.eq_ignore_ascii_case("running") || sport.eq_ignore_ascii_case("run") {
        1
    } else if sport.eq_ignore_ascii_case("cycling")
        || sport.eq_ignore_ascii_case("biking")
        || sport.eq_ignore_ascii_case("bike")
        || sport.eq_ignore_ascii_case("ride")
    {
        2
    } else if sport.eq_ignore_ascii_case("swimming") || sport.eq_ignore_ascii_case("swim") {
        5
    } else if sport.eq_ignore_ascii_case("walking") || sport.eq_ignore_ascii_case("walk") {
        11
    } else if sport.eq_ignore_ascii_case("hiking") || sport.eq_ignore_ascii_case("hike") {
        17
    } else {
        0
    }
}

pub fn strip_extension(filename: &str) -> &str {
    if filename.is_empty() {
        return "activity";
    }
    if let Some(dot) = filename.rfind('.') {
        if dot + 1 < filename.len() {
            let stem = &filename[..dot];
            return if stem.is_empty() { "activity" } else { stem };
        }
    }
    filename
}

/// Normalize cumulative track distances in-place inside the flat points f64 buffer.
/// Matches `normalizeTrackDistances` in `src/model/activity.js`.
pub fn normalize_track_distances(points_buf: &mut [f64]) -> (f64, bool) {
    let count = points_buf.len() / POINT_STRIDE;
    if count == 0 {
        return (0.0, false);
    }

    let mut recorded_count = 0usize;
    let mut max_recorded = 0.0f64;
    for i in 0..count {
        let d = points_buf[i * POINT_STRIDE + IDX_DIST];
        if d.is_finite() && d >= 0.0 {
            recorded_count += 1;
            if d > max_recorded {
                max_recorded = d;
            }
        }
    }
    let has_recorded_distance = recorded_count >= (count / 2).max(2) && max_recorded > 0.0;

    if has_recorded_distance {
        let mut first_valid_dist = None;
        for i in 0..count {
            let d = points_buf[i * POINT_STRIDE + IDX_DIST];
            if d.is_finite() {
                first_valid_dist = Some(d);
                break;
            }
        }
        let base_offset = match first_valid_dist {
            Some(v) if v > 0.0 => v,
            _ => 0.0,
        };

        let mut prev_dist = 0.0f64;
        let mut prev_lat = f64::NAN;
        let mut prev_lon = f64::NAN;

        for i in 0..count {
            let off = i * POINT_STRIDE;
            let d = points_buf[off + IDX_DIST];
            let lat = points_buf[off + IDX_LAT];
            let lon = points_buf[off + IDX_LON];
            let seg = points_buf[off + IDX_SEG];

            if d.is_finite() {
                let adj = (d - base_offset).max(0.0);
                if adj > prev_dist {
                    prev_dist = adj;
                }
                points_buf[off + IDX_DIST] = prev_dist;
            } else if prev_lat.is_finite()
                && prev_lon.is_finite()
                && lat.is_finite()
                && lon.is_finite()
                && i > 0
                && seg == points_buf[(i - 1) * POINT_STRIDE + IDX_SEG]
            {
                prev_dist += haversine_meters(prev_lat, prev_lon, lat, lon);
                points_buf[off + IDX_DIST] = prev_dist;
            } else {
                points_buf[off + IDX_DIST] = prev_dist;
            }

            if lat.is_finite() && lon.is_finite() {
                prev_lat = lat;
                prev_lon = lon;
            }
        }
        return (prev_dist, true);
    }

    let mut cum = 0.0f64;
    let mut prev_lat = f64::NAN;
    let mut prev_lon = f64::NAN;
    let mut prev_seg = f64::NAN;

    for i in 0..count {
        let off = i * POINT_STRIDE;
        let lat = points_buf[off + IDX_LAT];
        let lon = points_buf[off + IDX_LON];
        let seg = points_buf[off + IDX_SEG];

        if lat.is_finite() && lon.is_finite() {
            if prev_lat.is_finite() && prev_lon.is_finite() && seg == prev_seg {
                cum += haversine_meters(prev_lat, prev_lon, lat, lon);
            }
            prev_lat = lat;
            prev_lon = lon;
            prev_seg = seg;
        }
        points_buf[off + IDX_DIST] = cum;
    }

    (cum, false)
}

fn compute_active_duration_ms(points_buf: &[f64], fallback_elapsed_ms: Option<f64>) -> Option<f64> {
    let count = points_buf.len() / POINT_STRIDE;
    let mut active = 0.0f64;
    let mut has_any = false;

    for i in 1..count {
        let prev_off = (i - 1) * POINT_STRIDE;
        let cur_off = i * POINT_STRIDE;
        let pt = points_buf[prev_off + IDX_TIME];
        let ct = points_buf[cur_off + IDX_TIME];
        if pt.is_finite() && ct.is_finite() && ct >= pt {
            has_any = true;
            if points_buf[cur_off + IDX_SEG] == points_buf[prev_off + IDX_SEG] {
                active += ct - pt;
            }
        }
    }

    if has_any {
        Some(active)
    } else {
        fallback_elapsed_ms
    }
}

/// Finalize the parsed activity (normalizes distances in `points_buf`, computes all
/// summary fields) and serializes the metadata to compact JSON in `meta_out`.
pub fn finalize_and_serialize(
    raw: &RawActivity,
    filename: &str,
    id: &str,
    points_buf: &mut [f64],
    meta_out: &mut Vec<u8>,
) {
    let (total_distance, has_recorded_distance) = normalize_track_distances(points_buf);
    let count = points_buf.len() / POINT_STRIDE;

    let mut has_gps = false;
    let mut has_timestamps = false;
    let mut has_hr = false;
    let mut has_cad = false;
    let mut has_power = false;
    let mut has_ele = false;
    let mut start_time: Option<f64> = None;
    let mut end_time: Option<f64> = None;

    for i in 0..count {
        let off = i * POINT_STRIDE;
        let lat = points_buf[off + IDX_LAT];
        let lon = points_buf[off + IDX_LON];
        if lat.is_finite() && lon.is_finite() {
            has_gps = true;
        }
        let t = points_buf[off + IDX_TIME];
        if t.is_finite() {
            has_timestamps = true;
            start_time = Some(match start_time {
                Some(s) if t >= s => s,
                _ => t,
            });
            end_time = Some(match end_time {
                Some(e) if t <= e => e,
                _ => t,
            });
        }
        if points_buf[off + IDX_HR].is_finite() {
            has_hr = true;
        }
        if points_buf[off + IDX_CAD].is_finite() {
            has_cad = true;
        }
        if points_buf[off + IDX_POWER].is_finite() {
            has_power = true;
        }
        if points_buf[off + IDX_ELE].is_finite() {
            has_ele = true;
        }
    }

    let mut lap_calories = 0.0f64;
    let mut has_calories = matches!(raw.total_calories, Some(c) if c > 0.0);
    let mut lap_timer_ms = 0.0f64;
    let mut has_lap_timer = false;
    let mut lap_distance = 0.0f64;

    for lap in &raw.laps {
        if let Some(c) = lap.calories {
            if c > 0.0 {
                has_calories = true;
                lap_calories += c;
            }
        }
        if lap.avg_hr.is_some() || lap.max_hr.is_some() {
            has_hr = true;
        }
        if lap.avg_cad.is_some() || lap.max_cad.is_some() {
            has_cad = true;
        }
        if lap.avg_power.is_some() || lap.max_power.is_some() {
            has_power = true;
        }
        if let Some(tt) = lap.total_timer_time {
            if tt > 0.0 {
                lap_timer_ms += tt * 1000.0;
                has_lap_timer = true;
            }
        }
        if let Some(ld) = lap.total_distance {
            if ld > 0.0 {
                lap_distance += ld;
            }
        }
        if let Some(ls) = lap.start_time {
            if start_time.is_none_or(|st| ls < st) {
                start_time = Some(ls);
                has_timestamps = true;
            }
        }
        if let Some(le) = lap.end_time {
            if end_time.is_none_or(|et| le > et) {
                end_time = Some(le);
                has_timestamps = true;
            }
        }
    }

    let final_distance = if total_distance > 0.0 {
        total_distance
    } else {
        lap_distance
    };

    let elapsed_ms = match (start_time, end_time) {
        (Some(s), Some(e)) if e >= s => Some(e - s),
        _ => None,
    };

    let duration_ms = if matches!(raw.session_timer_ms, Some(v) if v > 0.0) {
        raw.session_timer_ms
    } else if has_lap_timer && lap_timer_ms > 0.0 {
        Some(lap_timer_ms)
    } else if elapsed_ms.is_some() {
        compute_active_duration_ms(points_buf, elapsed_ms)
    } else {
        None
    };

    let total_calories = match raw.total_calories {
        Some(c) if c > 0.0 => Some(c),
        _ if lap_calories > 0.0 => Some(lap_calories),
        _ => None,
    };

    let mut streams: Vec<&'static str> = Vec::with_capacity(6);
    if has_hr {
        streams.push("heart");
    }
    if has_cad {
        streams.push("cadence");
    }
    if has_power {
        streams.push("power");
    }
    if has_ele {
        streams.push("elevation");
    }
    if has_calories {
        streams.push("calories");
    }
    if raw.source_meta.had_explicit_laps && !raw.laps.is_empty() {
        streams.push("laps");
    }

    let name = match &raw.name {
        Some(n) if !n.is_empty() => n.as_str(),
        _ => strip_extension(filename),
    };

    // Serialize metadata JSON directly into `meta_out`
    meta_out.clear();
    let mut j = JsonWriter::new(meta_out);
    j.raw(b"{");
    j.kv_str("id", id);
    j.comma();
    j.kv_str("filename", filename);
    j.comma();
    j.kv_str("format", raw.format);
    j.comma();
    j.kv_usize("fileSize", raw.file_size);
    j.comma();
    j.kv_str("name", name);
    j.comma();
    j.kv_str("sport", raw.sport);
    j.comma();
    j.kv_usize("fitSport", raw.fit_sport as usize);
    j.comma();
    j.kv_usize("fitSubSport", raw.fit_sub_sport as usize);
    j.comma();
    j.kv_opt_f64("totalCalories", total_calories);
    j.comma();
    j.kv_bool("hasGps", has_gps);
    j.comma();
    j.kv_bool("hasTimestamps", has_timestamps);
    j.comma();
    j.kv_bool("hasRecordedDistance", has_recorded_distance);
    j.comma();
    j.kv_f64("totalDistance", final_distance);
    j.comma();
    j.kv_opt_f64("durationMs", duration_ms);
    j.comma();
    j.kv_opt_f64("elapsedMs", elapsed_ms);
    j.comma();
    j.kv_opt_f64("startTime", start_time);
    j.comma();
    j.kv_opt_f64("endTime", end_time);

    // availableStreams
    j.comma();
    j.raw(b"\"availableStreams\":[");
    for (idx, s) in streams.iter().enumerate() {
        if idx > 0 {
            j.comma();
        }
        j.str(s);
    }
    j.raw(b"]");

    // laps
    j.comma();
    j.raw(b"\"laps\":[");
    for (idx, lap) in raw.laps.iter().enumerate() {
        if idx > 0 {
            j.comma();
        }
        j.raw(b"{");
        j.kv_opt_f64("startTime", lap.start_time);
        j.comma();
        j.kv_opt_f64("endTime", lap.end_time);
        j.comma();
        j.kv_opt_f64("totalElapsedTime", lap.total_elapsed_time);
        j.comma();
        j.kv_opt_f64("totalTimerTime", lap.total_timer_time);
        j.comma();
        j.kv_opt_f64("totalDistance", lap.total_distance);
        j.comma();
        j.kv_opt_f64("calories", lap.calories);
        j.comma();
        j.kv_opt_f64("avgHr", lap.avg_hr);
        j.comma();
        j.kv_opt_f64("maxHr", lap.max_hr);
        j.comma();
        j.kv_opt_f64("avgCad", lap.avg_cad);
        j.comma();
        j.kv_opt_f64("maxCad", lap.max_cad);
        j.comma();
        j.kv_opt_f64("avgPower", lap.avg_power);
        j.comma();
        j.kv_opt_f64("maxPower", lap.max_power);
        j.comma();
        j.kv_opt_f64("maxSpeed", lap.max_speed);
        j.comma();
        j.kv_str("intensity", lap.intensity);
        j.comma();
        j.kv_str("trigger", lap.trigger);
        if !lap.raw_floats.is_empty() {
            j.comma();
            j.raw(b"\"rawFloats\":");
            j.raw_floats_map(&lap.raw_floats);
        }
        j.raw(b"}");
    }
    j.raw(b"]");

    // floatFindings
    j.comma();
    j.raw(b"\"floatFindings\":[");
    for (idx, f) in raw.float_findings.iter().enumerate() {
        if idx > 0 {
            j.comma();
        }
        j.raw(b"{");
        j.kv_str("scope", f.scope);
        if let Some(m) = f.mesg_num {
            j.comma();
            j.kv_usize("mesgNum", m as usize);
        }
        if let Some(fnm) = f.field_num {
            j.comma();
            j.kv_usize("fieldNum", fnm as usize);
        }
        j.comma();
        j.kv_str("field", f.field);
        j.comma();
        j.kv_str("label", f.label);
        j.comma();
        j.kv_str("sampleValue", &f.sample_value);
        j.comma();
        j.kv_usize("count", f.count);
        j.raw(b"}");
    }
    j.raw(b"]");

    // Sparse pointRawFloats: [[pointIdx, { ... }], ...]
    if !raw.point_raw_floats.is_empty() {
        j.comma();
        j.raw(b"\"pointRawFloats\":[");
        for (idx, (pt_idx, map)) in raw.point_raw_floats.iter().enumerate() {
            if idx > 0 {
                j.comma();
            }
            j.raw(b"[");
            j.usize(*pt_idx);
            j.comma();
            j.raw_floats_map(map);
            j.raw(b"]");
        }
        j.raw(b"]");
    }

    // sourceMeta
    j.comma();
    j.raw(b"\"sourceMeta\":{");
    let mut need_comma = false;
    let sm = &raw.source_meta;
    if let Some(v) = sm.manufacturer {
        j.kv_f64("manufacturer", v);
        need_comma = true;
    }
    if let Some(v) = sm.product {
        if need_comma {
            j.comma();
        }
        j.kv_f64("product", v);
        need_comma = true;
    }
    if let Some(v) = sm.serial_number {
        if need_comma {
            j.comma();
        }
        j.kv_f64("serialNumber", v);
        need_comma = true;
    }
    if sm.has_time_created_field {
        if need_comma {
            j.comma();
        }
        j.kv_opt_f64("timeCreated", sm.time_created);
        need_comma = true;
    }
    if let Some(v) = sm.local_offset_sec {
        if need_comma {
            j.comma();
        }
        j.kv_f64("localOffsetSec", v);
        need_comma = true;
    }
    if let Some(ref c) = sm.creator {
        if need_comma {
            j.comma();
        }
        j.kv_str("creator", c);
        need_comma = true;
    }
    if need_comma {
        j.comma();
    }
    j.kv_bool("hadExplicitLaps", sm.had_explicit_laps);
    if sm.has_track_raw_number_field {
        j.comma();
        j.raw(b"\"trackRawNumber\":");
        match &sm.track_raw_number {
            Some(s) => j.str(s),
            None => j.raw(b"null"),
        }
    }
    if !sm.session_raw_floats.is_empty() {
        j.comma();
        j.raw(b"\"sessionRawFloats\":");
        j.raw_floats_map(&sm.session_raw_floats);
    }
    if !sm.activity_raw_floats.is_empty() {
        j.comma();
        j.raw(b"\"activityRawFloats\":");
        j.raw_floats_map(&sm.activity_raw_floats);
    }
    j.raw(b"}");

    if let Some(ref salvage) = raw.salvage {
        j.comma();
        j.raw(b"\"salvage\":{\"reasons\":[");
        for (idx, reason) in salvage.reasons.iter().enumerate() {
            if idx > 0 {
                j.comma();
            }
            j.str(reason);
        }
        j.raw(b"],");
        j.kv_usize("recoveredPoints", salvage.recovered_points);
        j.comma();
        j.kv_usize("bytesRead", salvage.bytes_read);
        j.comma();
        j.kv_usize("totalBytes", salvage.total_bytes);
        j.raw(b"}");
    }

    j.raw(b"}");
}

struct JsonWriter<'a> {
    out: &'a mut Vec<u8>,
}

impl<'a> JsonWriter<'a> {
    fn new(out: &'a mut Vec<u8>) -> Self {
        Self { out }
    }

    #[inline]
    fn raw(&mut self, bytes: &[u8]) {
        self.out.extend_from_slice(bytes);
    }

    #[inline]
    fn comma(&mut self) {
        self.out.push(b',');
    }

    fn str(&mut self, s: &str) {
        self.out.push(b'"');
        for &b in s.as_bytes() {
            match b {
                b'"' => self.out.extend_from_slice(b"\\\""),
                b'\\' => self.out.extend_from_slice(b"\\\\"),
                b'\n' => self.out.extend_from_slice(b"\\n"),
                b'\r' => self.out.extend_from_slice(b"\\r"),
                b'\t' => self.out.extend_from_slice(b"\\t"),
                0x00..=0x1f => {
                    let hex = b"0123456789abcdef";
                    self.out.extend_from_slice(&[
                        b'\\',
                        b'u',
                        b'0',
                        b'0',
                        hex[(b >> 4) as usize],
                        hex[(b & 0x0f) as usize],
                    ]);
                }
                _ => self.out.push(b),
            }
        }
        self.out.push(b'"');
    }

    fn usize(&mut self, v: usize) {
        use std::io::Write;
        let _ = write!(self.out, "{v}");
    }

    fn f64(&mut self, v: f64) {
        if !v.is_finite() {
            self.raw(b"null");
            return;
        }
        // Integer fast path (e.g. timestamps, counts, whole numbers)
        if v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
            use std::io::Write;
            let _ = write!(self.out, "{}", v as i64);
        } else {
            use std::io::Write;
            let _ = write!(self.out, "{v}");
        }
    }

    fn kv_str(&mut self, k: &str, v: &str) {
        self.str(k);
        self.out.push(b':');
        self.str(v);
    }

    fn kv_bool(&mut self, k: &str, v: bool) {
        self.str(k);
        self.out.push(b':');
        self.raw(if v { b"true" } else { b"false" });
    }

    fn kv_usize(&mut self, k: &str, v: usize) {
        self.str(k);
        self.out.push(b':');
        self.usize(v);
    }

    fn kv_f64(&mut self, k: &str, v: f64) {
        self.str(k);
        self.out.push(b':');
        self.f64(v);
    }

    fn kv_opt_f64(&mut self, k: &str, v: Option<f64>) {
        self.str(k);
        self.out.push(b':');
        match v {
            Some(n) => self.f64(n),
            None => self.raw(b"null"),
        }
    }

    fn raw_floats_map(&mut self, map: &BTreeMap<&'static str, RawFloatVal>) {
        self.out.push(b'{');
        for (idx, (k, v)) in map.iter().enumerate() {
            if idx > 0 {
                self.comma();
            }
            self.str(k);
            self.out.push(b':');
            match v {
                RawFloatVal::Num(n) => self.f64(*n),
                RawFloatVal::Text(s) => self.str(s),
            }
        }
        self.out.push(b'}');
    }
}
