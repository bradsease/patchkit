// GPX 1.0 & 1.1 streaming XML parser (specs/gpx/gpx-1.1.xsd, TrackPointExtensionv1/v2.xsd)

use std::collections::{BTreeMap, HashMap};

use crate::model::{
    finalize_and_serialize, map_canonical_sport_to_fit, opt_f64, FloatFinding, RawActivity,
    RawFloatVal, SourceMeta, POINT_STRIDE,
};
use crate::time::{is_non_standard_float_text, parse_finite_f64, parse_iso_time, trim_ascii};
use crate::xml::{append_unescaped_xml, scan_xml, AttrSlice, XmlHandler};

fn infer_sport(type_str: &str) -> &'static str {
    let lower = type_str.to_ascii_lowercase();
    if lower.contains("run") || lower == "9" {
        "Running"
    } else if lower.contains("cycl")
        || lower.contains("bik")
        || lower.contains("rid")
        || lower == "1"
    {
        "Cycling"
    } else {
        "Other"
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextTarget {
    None,
    MetaName,
    TrkName,
    TrkType,
    TrkNumber,
    RteName,
    RteNumber,
    PtEle,
    PtTime,
    PtSat,
    PtDgps,
    ExtHr,
    ExtCad,
    ExtCadence,
    ExtPower,
    ExtPowerInWatts,
    ExtWatts,
    ExtSpeed,
    ExtAtemp,
    RtePtEle,
    RtePtTime,
}

struct PendingPoint {
    time: Option<f64>,
    lat: Option<f64>,
    lon: Option<f64>,
    ele: Option<f64>,
    hr: Option<f64>,
    cad: Option<f64>,
    cad_alt: Option<(f64, Option<String>)>,
    power: Option<f64>,
    power_alt1: Option<(f64, Option<String>)>,
    power_alt2: Option<(f64, Option<String>)>,
    speed: Option<f64>,
    temp: Option<f64>,
    seen_hr: bool,
    seen_cad: bool,
    seen_cad_alt: bool,
    seen_power: bool,
    seen_power_alt1: bool,
    seen_power_alt2: bool,
    seen_speed: bool,
    seen_temp: bool,
    raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

impl PendingPoint {
    fn reset(&mut self, lat: Option<f64>, lon: Option<f64>) {
        self.time = None;
        self.lat = lat;
        self.lon = lon;
        self.ele = None;
        self.hr = None;
        self.cad = None;
        self.cad_alt = None;
        self.power = None;
        self.power_alt1 = None;
        self.power_alt2 = None;
        self.speed = None;
        self.temp = None;
        self.seen_hr = false;
        self.seen_cad = false;
        self.seen_cad_alt = false;
        self.seen_power = false;
        self.seen_power_alt1 = false;
        self.seen_power_alt2 = false;
        self.seen_speed = false;
        self.seen_temp = false;
        self.raw_floats.clear();
    }
}

struct GpxHandler<'a> {
    filename: &'a str,
    points_buf: &'a mut Vec<f64>,
    rte_points_buf: Vec<f64>,
    creator: Option<String>,
    activity_name: Option<String>,
    rte_activity_name: Option<String>,
    sport: &'static str,
    track_raw_number: Option<String>,
    rte_raw_numbers: Vec<String>,

    float_findings: Vec<FloatFinding>,
    float_finding_idx: HashMap<(&'static str, &'static str), usize>,
    point_raw_floats: Vec<(usize, BTreeMap<&'static str, RawFloatVal>)>,

    in_metadata: bool,
    in_trk: bool,
    in_trkseg: bool,
    in_trkpt: bool,
    in_ext: bool,
    ext_depth: usize,

    in_rte: bool,
    in_rtept: bool,

    seg_index: usize,
    added_in_seg: usize,
    rte_seg_index: usize,
    added_in_rte: usize,

    cur_pt: PendingPoint,
    rte_lat: Option<f64>,
    rte_lon: Option<f64>,
    rte_ele: Option<f64>,
    rte_time: Option<f64>,

    text_target: TextTarget,
    text_target_depth: usize,
    text_buf: Vec<u8>,
}

impl<'a> GpxHandler<'a> {
    fn add_float_finding(
        &mut self,
        scope: &'static str,
        field: &'static str,
        label: &'static str,
        sample_value: &str,
    ) {
        let key = (scope, field);
        if let Some(&idx) = self.float_finding_idx.get(&key) {
            self.float_findings[idx].count += 1;
        } else {
            let idx = self.float_findings.len();
            self.float_finding_idx.insert(key, idx);
            self.float_findings.push(FloatFinding {
                scope,
                mesg_num: None,
                field_num: None,
                field,
                label,
                sample_value: sample_value.trim().to_string(),
                count: 1,
            });
        }
    }

    #[inline]
    fn start_capture(&mut self, target: TextTarget, depth: usize) {
        self.text_target = target;
        self.text_target_depth = depth;
        self.text_buf.clear();
    }
}

impl<'a> XmlHandler<'a> for GpxHandler<'a> {
    fn on_start(
        &mut self,
        local: &'a [u8],
        attrs: AttrSlice<'a>,
        depth: usize,
        _self_closing: bool,
    ) -> Result<(), String> {
        if depth == 0 {
            if local != b"gpx" {
                return Err(format!(
                    "Couldn't open {}. Expected a GPX file (<gpx> root element).",
                    self.filename
                ));
            }
            if let Some(c) = attrs.get(b"creator") {
                if !c.is_empty() {
                    self.creator = Some(String::from_utf8_lossy(&c).into_owned());
                }
            }
            return Ok(());
        }

        if depth == 1 {
            match local {
                b"metadata" => self.in_metadata = true,
                b"trk" => self.in_trk = true,
                b"rte" => {
                    self.in_rte = true;
                    self.added_in_rte = 0;
                }
                _ => {}
            }
            return Ok(());
        }

        if self.in_metadata && depth == 2 && local == b"name" {
            self.start_capture(TextTarget::MetaName, depth);
            return Ok(());
        }

        if self.in_trk {
            if depth == 2 {
                match local {
                    b"name" if self.activity_name.is_none() => {
                        self.start_capture(TextTarget::TrkName, depth);
                    }
                    b"type" if self.sport == "Other" => {
                        self.start_capture(TextTarget::TrkType, depth);
                    }
                    b"number" => {
                        self.start_capture(TextTarget::TrkNumber, depth);
                    }
                    b"trkseg" => {
                        self.in_trkseg = true;
                        self.added_in_seg = 0;
                    }
                    _ => {}
                }
                return Ok(());
            }

            if self.in_trkseg && depth == 3 && local == b"trkpt" {
                let lat = attrs.get(b"lat").and_then(|v| parse_finite_f64(&v));
                let lon = attrs.get(b"lon").and_then(|v| parse_finite_f64(&v));
                self.cur_pt.reset(lat, lon);
                self.in_trkpt = true;
                return Ok(());
            }

            if self.in_trkpt {
                if depth == 4 {
                    match local {
                        b"ele" => self.start_capture(TextTarget::PtEle, depth),
                        b"time" => self.start_capture(TextTarget::PtTime, depth),
                        b"sat" => self.start_capture(TextTarget::PtSat, depth),
                        b"dgpsid" => self.start_capture(TextTarget::PtDgps, depth),
                        b"extensions" => {
                            self.in_ext = true;
                            self.ext_depth = depth;
                        }
                        _ => {}
                    }
                    return Ok(());
                }

                if self.in_ext && depth > self.ext_depth {
                    match local {
                        b"hr" if !self.cur_pt.seen_hr => {
                            self.cur_pt.seen_hr = true;
                            self.start_capture(TextTarget::ExtHr, depth);
                        }
                        b"cad" if !self.cur_pt.seen_cad => {
                            self.cur_pt.seen_cad = true;
                            self.start_capture(TextTarget::ExtCad, depth);
                        }
                        b"cadence" if !self.cur_pt.seen_cad_alt => {
                            self.cur_pt.seen_cad_alt = true;
                            self.start_capture(TextTarget::ExtCadence, depth);
                        }
                        b"power" if !self.cur_pt.seen_power => {
                            self.cur_pt.seen_power = true;
                            self.start_capture(TextTarget::ExtPower, depth);
                        }
                        b"PowerInWatts" if !self.cur_pt.seen_power_alt1 => {
                            self.cur_pt.seen_power_alt1 = true;
                            self.start_capture(TextTarget::ExtPowerInWatts, depth);
                        }
                        b"watts" if !self.cur_pt.seen_power_alt2 => {
                            self.cur_pt.seen_power_alt2 = true;
                            self.start_capture(TextTarget::ExtWatts, depth);
                        }
                        b"speed" if !self.cur_pt.seen_speed => {
                            self.cur_pt.seen_speed = true;
                            self.start_capture(TextTarget::ExtSpeed, depth);
                        }
                        b"atemp" if !self.cur_pt.seen_temp => {
                            self.cur_pt.seen_temp = true;
                            self.start_capture(TextTarget::ExtAtemp, depth);
                        }
                        _ => {}
                    }
                }
            }
            return Ok(());
        }

        if self.in_rte {
            if depth == 2 {
                match local {
                    b"name" if self.rte_activity_name.is_none() => {
                        self.start_capture(TextTarget::RteName, depth);
                    }
                    b"number" => {
                        self.start_capture(TextTarget::RteNumber, depth);
                    }
                    b"rtept" => {
                        self.rte_lat = attrs.get(b"lat").and_then(|v| parse_finite_f64(&v));
                        self.rte_lon = attrs.get(b"lon").and_then(|v| parse_finite_f64(&v));
                        self.rte_ele = None;
                        self.rte_time = None;
                        self.in_rtept = true;
                    }
                    _ => {}
                }
            } else if self.in_rtept && depth == 3 {
                match local {
                    b"ele" => self.start_capture(TextTarget::RtePtEle, depth),
                    b"time" => self.start_capture(TextTarget::RtePtTime, depth),
                    _ => {}
                }
            }
        }

        Ok(())
    }

    #[inline]
    fn on_text(&mut self, raw: &'a [u8], is_cdata: bool) {
        if self.text_target != TextTarget::None {
            if is_cdata {
                self.text_buf.extend_from_slice(raw);
            } else {
                append_unescaped_xml(raw, &mut self.text_buf);
            }
        }
    }

    fn on_end(&mut self, local: &'a [u8], depth: usize) {
        if self.text_target != TextTarget::None && depth == self.text_target_depth {
            let target = self.text_target;
            self.text_target = TextTarget::None;
            let trimmed = trim_ascii(&self.text_buf);

            match target {
                TextTarget::None => {}
                TextTarget::MetaName => {
                    if !trimmed.is_empty() {
                        self.activity_name = Some(String::from_utf8_lossy(trimmed).into_owned());
                    }
                }
                TextTarget::TrkName => {
                    if !trimmed.is_empty() && self.activity_name.is_none() {
                        self.activity_name = Some(String::from_utf8_lossy(trimmed).into_owned());
                    }
                }
                TextTarget::TrkType => {
                    if !trimmed.is_empty() && self.sport == "Other" {
                        let s = String::from_utf8_lossy(trimmed);
                        self.sport = infer_sport(&s);
                    }
                }
                TextTarget::TrkNumber => {
                    if !trimmed.is_empty() && is_non_standard_float_text(trimmed) {
                        let s = String::from_utf8_lossy(trimmed).into_owned();
                        self.add_float_finding("track", "number", "track number", &s);
                        self.track_raw_number = Some(s);
                    }
                }
                TextTarget::RteName => {
                    if !trimmed.is_empty() && self.rte_activity_name.is_none() {
                        self.rte_activity_name =
                            Some(String::from_utf8_lossy(trimmed).into_owned());
                    }
                }
                TextTarget::RteNumber => {
                    if !trimmed.is_empty() && is_non_standard_float_text(trimmed) {
                        self.rte_raw_numbers
                            .push(String::from_utf8_lossy(trimmed).into_owned());
                    }
                }
                TextTarget::PtEle => {
                    self.cur_pt.ele = parse_finite_f64(trimmed);
                }
                TextTarget::PtTime => {
                    self.cur_pt.time = parse_iso_time(trimmed);
                }
                TextTarget::PtSat => {
                    if !trimmed.is_empty() && is_non_standard_float_text(trimmed) {
                        let s = String::from_utf8_lossy(trimmed).into_owned();
                        self.add_float_finding("trackpoint", "sat", "satellite count", &s);
                        self.cur_pt.raw_floats.insert("sat", RawFloatVal::Text(s));
                    }
                }
                TextTarget::PtDgps => {
                    if !trimmed.is_empty() && is_non_standard_float_text(trimmed) {
                        let s = String::from_utf8_lossy(trimmed).into_owned();
                        self.add_float_finding("trackpoint", "dgpsid", "DGPS station ID", &s);
                        self.cur_pt
                            .raw_floats
                            .insert("dgpsid", RawFloatVal::Text(s));
                    }
                }
                TextTarget::ExtHr => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_pt.hr = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("trackpoint", "hr", "heart rate", &s);
                            self.cur_pt.raw_floats.insert("hr", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::ExtCad => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_pt.cad = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("trackpoint", "cad", "cadence", &s);
                            self.cur_pt.raw_floats.insert("cad", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::ExtCadence => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        let raw_s = if is_non_standard_float_text(trimmed) {
                            Some(String::from_utf8_lossy(trimmed).into_owned())
                        } else {
                            None
                        };
                        self.cur_pt.cad_alt = Some((v, raw_s));
                    }
                }
                TextTarget::ExtPower => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_pt.power = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("trackpoint", "power", "power", &s);
                            self.cur_pt.raw_floats.insert("power", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::ExtPowerInWatts => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        let raw_s = if is_non_standard_float_text(trimmed) {
                            Some(String::from_utf8_lossy(trimmed).into_owned())
                        } else {
                            None
                        };
                        self.cur_pt.power_alt1 = Some((v, raw_s));
                    }
                }
                TextTarget::ExtWatts => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        let raw_s = if is_non_standard_float_text(trimmed) {
                            Some(String::from_utf8_lossy(trimmed).into_owned())
                        } else {
                            None
                        };
                        self.cur_pt.power_alt2 = Some((v, raw_s));
                    }
                }
                TextTarget::ExtSpeed => {
                    self.cur_pt.speed = parse_finite_f64(trimmed);
                }
                TextTarget::ExtAtemp => {
                    self.cur_pt.temp = parse_finite_f64(trimmed);
                }
                TextTarget::RtePtEle => {
                    self.rte_ele = parse_finite_f64(trimmed);
                }
                TextTarget::RtePtTime => {
                    self.rte_time = parse_iso_time(trimmed);
                }
            }
        }

        if depth == 1 {
            match local {
                b"metadata" => self.in_metadata = false,
                b"trk" => self.in_trk = false,
                b"rte" => {
                    self.in_rte = false;
                    if self.added_in_rte > 0 {
                        self.rte_seg_index += 1;
                    }
                }
                _ => {}
            }
            return;
        }

        if self.in_trk {
            if depth == 2 && local == b"trkseg" {
                self.in_trkseg = false;
                if self.added_in_seg > 0 {
                    self.seg_index += 1;
                }
            } else if depth == 3 && self.in_trkpt && local == b"trkpt" {
                self.in_trkpt = false;

                // Resolve fallback cadence & power priority matching gpx-parser.js
                let cad = if self.cur_pt.seen_cad {
                    self.cur_pt.cad
                } else if let Some((v, raw_s)) = self.cur_pt.cad_alt.take() {
                    if let Some(s) = raw_s {
                        self.add_float_finding("trackpoint", "cad", "cadence", &s);
                        self.cur_pt.raw_floats.insert("cad", RawFloatVal::Text(s));
                    }
                    Some(v)
                } else {
                    None
                };

                let power = if self.cur_pt.seen_power {
                    self.cur_pt.power
                } else if self.cur_pt.seen_power_alt1 {
                    if let Some((v, raw_s)) = self.cur_pt.power_alt1.take() {
                        if let Some(s) = raw_s {
                            self.add_float_finding("trackpoint", "power", "power", &s);
                            self.cur_pt.raw_floats.insert("power", RawFloatVal::Text(s));
                        }
                        Some(v)
                    } else {
                        None
                    }
                } else if let Some((v, raw_s)) = self.cur_pt.power_alt2.take() {
                    if let Some(s) = raw_s {
                        self.add_float_finding("trackpoint", "power", "power", &s);
                        self.cur_pt.raw_floats.insert("power", RawFloatVal::Text(s));
                    }
                    Some(v)
                } else {
                    None
                };

                let pt_idx = self.points_buf.len() / POINT_STRIDE;
                self.points_buf.extend_from_slice(&[
                    opt_f64(self.cur_pt.time),
                    opt_f64(self.cur_pt.lat),
                    opt_f64(self.cur_pt.lon),
                    opt_f64(self.cur_pt.ele),
                    f64::NAN,
                    opt_f64(self.cur_pt.hr),
                    opt_f64(cad),
                    opt_f64(power),
                    opt_f64(self.cur_pt.speed),
                    opt_f64(self.cur_pt.temp),
                    self.seg_index as f64,
                ]);
                if !self.cur_pt.raw_floats.is_empty() {
                    let map = core::mem::take(&mut self.cur_pt.raw_floats);
                    self.point_raw_floats.push((pt_idx, map));
                }
                self.added_in_seg += 1;
            } else if self.in_ext && depth == self.ext_depth && local == b"extensions" {
                self.in_ext = false;
            }
            return;
        }

        if self.in_rte && depth == 2 && self.in_rtept && local == b"rtept" {
            self.in_rtept = false;
            self.rte_points_buf.extend_from_slice(&[
                opt_f64(self.rte_time),
                opt_f64(self.rte_lat),
                opt_f64(self.rte_lon),
                opt_f64(self.rte_ele),
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                f64::NAN,
                self.rte_seg_index as f64,
            ]);
            self.added_in_rte += 1;
        }
    }
}

pub fn parse_gpx(
    bytes: &[u8],
    filename: &str,
    id: &str,
    points_buf: &mut Vec<f64>,
    meta_out: &mut Vec<u8>,
) -> Result<(), String> {
    points_buf.clear();
    let est_points = bytes.len() / 280;
    if points_buf.capacity() < est_points * POINT_STRIDE {
        points_buf.reserve(est_points * POINT_STRIDE);
    }

    let mut handler = GpxHandler {
        filename,
        points_buf,
        rte_points_buf: Vec::new(),
        creator: None,
        activity_name: None,
        rte_activity_name: None,
        sport: "Other",
        track_raw_number: None,
        rte_raw_numbers: Vec::new(),
        float_findings: Vec::new(),
        float_finding_idx: HashMap::new(),
        point_raw_floats: Vec::new(),
        in_metadata: false,
        in_trk: false,
        in_trkseg: false,
        in_trkpt: false,
        in_ext: false,
        ext_depth: 0,
        in_rte: false,
        in_rtept: false,
        seg_index: 0,
        added_in_seg: 0,
        rte_seg_index: 0,
        added_in_rte: 0,
        cur_pt: PendingPoint {
            time: None,
            lat: None,
            lon: None,
            ele: None,
            hr: None,
            cad: None,
            cad_alt: None,
            power: None,
            power_alt1: None,
            power_alt2: None,
            speed: None,
            temp: None,
            seen_hr: false,
            seen_cad: false,
            seen_cad_alt: false,
            seen_power: false,
            seen_power_alt1: false,
            seen_power_alt2: false,
            seen_speed: false,
            seen_temp: false,
            raw_floats: BTreeMap::new(),
        },
        rte_lat: None,
        rte_lon: None,
        rte_ele: None,
        rte_time: None,
        text_target: TextTarget::None,
        text_target_depth: 0,
        text_buf: Vec::with_capacity(64),
    };

    if let Err(err) = scan_xml(bytes, &mut handler) {
        if err.starts_with("Couldn't open ") {
            return Err(err);
        }
        return Err(format!("Couldn't open {filename}. {err}"));
    }

    // Fallback to <rte>/<rtept> if no <trkpt> existed
    if handler.points_buf.is_empty() && !handler.rte_points_buf.is_empty() {
        handler
            .points_buf
            .extend_from_slice(&handler.rte_points_buf);
        if handler.activity_name.is_none() {
            handler.activity_name = handler.rte_activity_name.take();
        }
        let rte_nums = core::mem::take(&mut handler.rte_raw_numbers);
        for s in rte_nums {
            handler.add_float_finding("track", "number", "route number", &s);
            handler.track_raw_number = Some(s);
        }
    }

    if handler.points_buf.is_empty() {
        return Err(format!(
            "Couldn't open {filename}. No trackpoints were found in this GPX file."
        ));
    }

    let sport = handler.sport;
    let raw = RawActivity {
        format: "GPX",
        file_size: bytes.len(),
        name: handler.activity_name,
        sport,
        fit_sport: map_canonical_sport_to_fit(sport),
        fit_sub_sport: 0,
        laps: Vec::new(),
        total_calories: None,
        session_timer_ms: None,
        float_findings: handler.float_findings,
        point_raw_floats: handler.point_raw_floats,
        source_meta: SourceMeta {
            manufacturer: None,
            product: None,
            serial_number: None,
            time_created: None,
            has_time_created_field: false,
            local_offset_sec: None,
            creator: handler.creator,
            had_explicit_laps: false,
            track_raw_number: handler.track_raw_number,
            has_track_raw_number_field: true,
            session_raw_floats: BTreeMap::new(),
            activity_raw_floats: BTreeMap::new(),
        },
        salvage: None,
    };

    finalize_and_serialize(&raw, filename, id, points_buf, meta_out);
    Ok(())
}
