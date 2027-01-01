// TCX v2 streaming XML parser (specs/tcx/TrainingCenterDatabasev2.xsd, ActivityExtensionv1/v2.xsd)

use std::collections::{BTreeMap, HashMap};

use crate::model::{
    finalize_and_serialize, map_canonical_sport_to_fit, opt_f64, FloatFinding, Lap, RawActivity,
    RawFloatVal, SourceMeta, POINT_STRIDE,
};
use crate::time::{is_non_standard_float_text, parse_finite_f64, parse_iso_time, trim_ascii};
use crate::xml::{append_unescaped_xml, scan_xml, AttrSlice, XmlHandler};

fn map_tcx_sport(attr: &[u8]) -> &'static str {
    if attr.eq_ignore_ascii_case(b"running") {
        "Running"
    } else if attr.eq_ignore_ascii_case(b"biking") {
        "Cycling"
    } else {
        "Other"
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextTarget {
    None,
    ActNotes,
    ActCreatorName,
    LapTotalTime,
    LapDistance,
    LapMaxSpeed,
    LapCalories,
    LapAvgHrVal,
    LapMaxHrVal,
    LapCadence,
    LapIntensity,
    LapTrigger,
    LapExtAvgWatts,
    LapExtMaxWatts,
    LapExtAvgRunCad,
    LapExtMaxBikeCad,
    LapExtMaxRunCad,
    LapExtSteps,
    TpTime,
    TpLat,
    TpLon,
    TpEle,
    TpDist,
    TpHrVal,
    TpCad,
    TpExtSpeed,
    TpExtRunCad,
    TpExtWatts,
}

#[derive(Default)]
struct PendingLap {
    start_time: Option<f64>,
    end_time: Option<f64>,
    total_time_seconds: Option<f64>,
    distance_meters: Option<f64>,
    max_speed: Option<f64>,
    calories: Option<f64>,
    avg_hr: Option<f64>,
    max_hr: Option<f64>,
    avg_cad: Option<f64>,
    avg_run_cad: Option<(f64, Option<String>)>,
    max_cad: Option<f64>,
    max_run_cad: Option<(f64, Option<String>)>,
    avg_power: Option<f64>,
    max_power: Option<f64>,
    intensity: &'static str,
    trigger: &'static str,
    seen_avg_watts: bool,
    seen_max_watts: bool,
    seen_avg_run_cad: bool,
    seen_max_bike_cad: bool,
    seen_max_run_cad: bool,
    seen_steps: bool,
    raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

impl PendingLap {
    fn reset(&mut self, start_time: Option<f64>) {
        self.start_time = start_time;
        self.end_time = None;
        self.total_time_seconds = None;
        self.distance_meters = None;
        self.max_speed = None;
        self.calories = None;
        self.avg_hr = None;
        self.max_hr = None;
        self.avg_cad = None;
        self.avg_run_cad = None;
        self.max_cad = None;
        self.max_run_cad = None;
        self.avg_power = None;
        self.max_power = None;
        self.intensity = "Active";
        self.trigger = "Manual";
        self.seen_avg_watts = false;
        self.seen_max_watts = false;
        self.seen_avg_run_cad = false;
        self.seen_max_bike_cad = false;
        self.seen_max_run_cad = false;
        self.seen_steps = false;
        self.raw_floats.clear();
    }
}

#[derive(Default)]
struct PendingTp {
    time: Option<f64>,
    lat: Option<f64>,
    lon: Option<f64>,
    ele: Option<f64>,
    dist: Option<f64>,
    hr: Option<f64>,
    cad: Option<f64>,
    run_cad: Option<(f64, Option<String>)>,
    speed: Option<f64>,
    power: Option<f64>,
    seen_speed: bool,
    seen_run_cad: bool,
    seen_watts: bool,
    raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

impl PendingTp {
    fn reset(&mut self) {
        self.time = None;
        self.lat = None;
        self.lon = None;
        self.ele = None;
        self.dist = None;
        self.hr = None;
        self.cad = None;
        self.run_cad = None;
        self.speed = None;
        self.power = None;
        self.seen_speed = false;
        self.seen_run_cad = false;
        self.seen_watts = false;
        self.raw_floats.clear();
    }
}

struct TcxHandler<'a> {
    filename: &'a str,
    points_buf: &'a mut Vec<f64>,
    laps: Vec<Lap>,

    activity_count: usize,
    sport: &'static str,
    notes: Option<String>,
    creator: Option<String>,

    float_findings: Vec<FloatFinding>,
    float_finding_idx: HashMap<(&'static str, &'static str), usize>,
    point_raw_floats: Vec<(usize, BTreeMap<&'static str, RawFloatVal>)>,

    // Active nesting depths (`usize::MAX` = not inside)
    act_depth: usize,
    act_is_primary: bool,
    act_creator_depth: usize,
    lap_depth: usize,
    lap_avg_hr_depth: usize,
    lap_max_hr_depth: usize,
    lap_ext_depth: usize,
    track_depth: usize,
    tp_depth: usize,
    tp_pos_depth: usize,
    tp_hr_depth: usize,
    tp_ext_depth: usize,

    seg_index: usize,
    added_in_track: usize,

    cur_lap: PendingLap,
    cur_tp: PendingTp,

    text_target: TextTarget,
    text_target_depth: usize,
    text_buf: Vec<u8>,
}

impl<'a> TcxHandler<'a> {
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

impl<'a> XmlHandler<'a> for TcxHandler<'a> {
    fn on_start(
        &mut self,
        local: &'a [u8],
        attrs: AttrSlice<'a>,
        depth: usize,
        _self_closing: bool,
    ) -> Result<(), String> {
        if depth == 0 {
            if local != b"TrainingCenterDatabase" {
                return Err(format!(
                    "Couldn't open {}. Expected a TCX file (<TrainingCenterDatabase> root element).",
                    self.filename
                ));
            }
            return Ok(());
        }

        // Fast path: inside a <Trackpoint> (99% of tags in a TCX file!)
        if self.tp_depth != usize::MAX {
            if depth == self.tp_depth + 1 {
                match local {
                    b"Time" => self.start_capture(TextTarget::TpTime, depth),
                    b"Position" => self.tp_pos_depth = depth,
                    b"AltitudeMeters" => self.start_capture(TextTarget::TpEle, depth),
                    b"DistanceMeters" => self.start_capture(TextTarget::TpDist, depth),
                    b"HeartRateBpm" => self.tp_hr_depth = depth,
                    b"Cadence" => self.start_capture(TextTarget::TpCad, depth),
                    b"Extensions" => self.tp_ext_depth = depth,
                    _ => {}
                }
                return Ok(());
            }
            if self.tp_pos_depth != usize::MAX && depth == self.tp_pos_depth + 1 {
                match local {
                    b"LatitudeDegrees" => self.start_capture(TextTarget::TpLat, depth),
                    b"LongitudeDegrees" => self.start_capture(TextTarget::TpLon, depth),
                    _ => {}
                }
                return Ok(());
            }
            if self.tp_hr_depth != usize::MAX && depth == self.tp_hr_depth + 1 {
                if local == b"Value" {
                    self.start_capture(TextTarget::TpHrVal, depth);
                }
                return Ok(());
            }
            if self.tp_ext_depth != usize::MAX && depth > self.tp_ext_depth {
                match local {
                    b"Speed" if !self.cur_tp.seen_speed => {
                        self.cur_tp.seen_speed = true;
                        self.start_capture(TextTarget::TpExtSpeed, depth);
                    }
                    b"RunCadence" if !self.cur_tp.seen_run_cad => {
                        self.cur_tp.seen_run_cad = true;
                        self.start_capture(TextTarget::TpExtRunCad, depth);
                    }
                    b"Watts" if !self.cur_tp.seen_watts => {
                        self.cur_tp.seen_watts = true;
                        self.start_capture(TextTarget::TpExtWatts, depth);
                    }
                    _ => {}
                }
                return Ok(());
            }
            return Ok(());
        }

        // Inside <Track>
        if self.track_depth != usize::MAX {
            if depth == self.track_depth + 1 && local == b"Trackpoint" {
                self.tp_depth = depth;
                self.cur_tp.reset();
            }
            return Ok(());
        }

        // Inside <Lap>
        if self.lap_depth != usize::MAX {
            if depth == self.lap_depth + 1 {
                match local {
                    b"Track" => {
                        self.track_depth = depth;
                        self.added_in_track = 0;
                    }
                    b"TotalTimeSeconds" => self.start_capture(TextTarget::LapTotalTime, depth),
                    b"DistanceMeters" => self.start_capture(TextTarget::LapDistance, depth),
                    b"MaximumSpeed" => self.start_capture(TextTarget::LapMaxSpeed, depth),
                    b"Calories" => self.start_capture(TextTarget::LapCalories, depth),
                    b"AverageHeartRateBpm" => self.lap_avg_hr_depth = depth,
                    b"MaximumHeartRateBpm" => self.lap_max_hr_depth = depth,
                    b"Cadence" => self.start_capture(TextTarget::LapCadence, depth),
                    b"Intensity" => self.start_capture(TextTarget::LapIntensity, depth),
                    b"TriggerMethod" => self.start_capture(TextTarget::LapTrigger, depth),
                    b"Extensions" => self.lap_ext_depth = depth,
                    _ => {}
                }
                return Ok(());
            }
            if self.lap_avg_hr_depth != usize::MAX
                && depth == self.lap_avg_hr_depth + 1
                && local == b"Value"
            {
                self.start_capture(TextTarget::LapAvgHrVal, depth);
                return Ok(());
            }
            if self.lap_max_hr_depth != usize::MAX
                && depth == self.lap_max_hr_depth + 1
                && local == b"Value"
            {
                self.start_capture(TextTarget::LapMaxHrVal, depth);
                return Ok(());
            }
            if self.lap_ext_depth != usize::MAX && depth > self.lap_ext_depth {
                match local {
                    b"AvgWatts" if !self.cur_lap.seen_avg_watts => {
                        self.cur_lap.seen_avg_watts = true;
                        self.start_capture(TextTarget::LapExtAvgWatts, depth);
                    }
                    b"MaxWatts" if !self.cur_lap.seen_max_watts => {
                        self.cur_lap.seen_max_watts = true;
                        self.start_capture(TextTarget::LapExtMaxWatts, depth);
                    }
                    b"AvgRunCadence" if !self.cur_lap.seen_avg_run_cad => {
                        self.cur_lap.seen_avg_run_cad = true;
                        self.start_capture(TextTarget::LapExtAvgRunCad, depth);
                    }
                    b"MaxBikeCadence" if !self.cur_lap.seen_max_bike_cad => {
                        self.cur_lap.seen_max_bike_cad = true;
                        self.start_capture(TextTarget::LapExtMaxBikeCad, depth);
                    }
                    b"MaxRunCadence" if !self.cur_lap.seen_max_run_cad => {
                        self.cur_lap.seen_max_run_cad = true;
                        self.start_capture(TextTarget::LapExtMaxRunCad, depth);
                    }
                    b"Steps" if !self.cur_lap.seen_steps => {
                        self.cur_lap.seen_steps = true;
                        self.start_capture(TextTarget::LapExtSteps, depth);
                    }
                    _ => {}
                }
                return Ok(());
            }
            return Ok(());
        }

        // Inside <Activity>
        if self.act_depth != usize::MAX {
            if depth == self.act_depth + 1 {
                match local {
                    b"Lap" => {
                        self.lap_depth = depth;
                        let start_time = attrs.get(b"StartTime").and_then(|v| parse_iso_time(&v));
                        self.cur_lap.reset(start_time);
                    }
                    b"Notes" if self.act_is_primary && self.notes.is_none() => {
                        self.start_capture(TextTarget::ActNotes, depth);
                    }
                    b"Creator" if self.act_is_primary && self.creator.is_none() => {
                        self.act_creator_depth = depth;
                    }
                    _ => {}
                }
                return Ok(());
            }
            if self.act_creator_depth != usize::MAX
                && depth == self.act_creator_depth + 1
                && local == b"Name"
            {
                self.start_capture(TextTarget::ActCreatorName, depth);
                return Ok(());
            }
            return Ok(());
        }

        // Match <Activity> at any descendant depth (e.g. under <Activities> or <MultiSportSession>)
        if local == b"Activity" {
            self.act_depth = depth;
            self.activity_count += 1;
            self.act_is_primary = self.activity_count == 1;
            if self.act_is_primary {
                if let Some(s) = attrs.get(b"Sport") {
                    self.sport = map_tcx_sport(&s);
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
                TextTarget::ActNotes => {
                    if !trimmed.is_empty() {
                        self.notes = Some(String::from_utf8_lossy(trimmed).into_owned());
                    }
                }
                TextTarget::ActCreatorName => {
                    if !trimmed.is_empty() {
                        self.creator = Some(String::from_utf8_lossy(trimmed).into_owned());
                    }
                }
                TextTarget::LapTotalTime => {
                    self.cur_lap.total_time_seconds = parse_finite_f64(trimmed);
                    if let (Some(s), Some(t)) =
                        (self.cur_lap.start_time, self.cur_lap.total_time_seconds)
                    {
                        let calc = s + (t * 1000.0).round();
                        if self.cur_lap.end_time.is_none_or(|et| calc > et) {
                            self.cur_lap.end_time = Some(calc);
                        }
                    }
                }
                TextTarget::LapDistance => {
                    self.cur_lap.distance_meters = parse_finite_f64(trimmed);
                }
                TextTarget::LapMaxSpeed => {
                    self.cur_lap.max_speed = parse_finite_f64(trimmed);
                }
                TextTarget::LapCalories => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.calories = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "calories", "lap calories", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("calories", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapAvgHrVal => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.avg_hr = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "avgHr", "average heart rate", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("avgHr", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapMaxHrVal => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.max_hr = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "maxHr", "maximum heart rate", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("maxHr", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapCadence => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.avg_cad = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "avgCad", "lap cadence", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("avgCad", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapIntensity => {
                    self.cur_lap.intensity = if trimmed == b"Resting" {
                        "Resting"
                    } else {
                        "Active"
                    };
                }
                TextTarget::LapTrigger => {
                    self.cur_lap.trigger = match trimmed {
                        b"Manual" => "Manual",
                        b"Distance" => "Distance",
                        b"Location" => "Location",
                        b"Time" => "Time",
                        b"HeartRate" => "HeartRate",
                        _ => "Manual",
                    };
                }
                TextTarget::LapExtAvgWatts => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.avg_power = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "avgPower", "average power", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("avgPower", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapExtMaxWatts => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.max_power = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "maxPower", "maximum power", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("maxPower", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapExtAvgRunCad => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        let raw_s = if is_non_standard_float_text(trimmed) {
                            Some(String::from_utf8_lossy(trimmed).into_owned())
                        } else {
                            None
                        };
                        self.cur_lap.avg_run_cad = Some((v, raw_s));
                    }
                }
                TextTarget::LapExtMaxBikeCad => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_lap.max_cad = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("lap", "maxCad", "maximum cadence", &s);
                            self.cur_lap
                                .raw_floats
                                .insert("maxCad", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::LapExtMaxRunCad => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        let raw_s = if is_non_standard_float_text(trimmed) {
                            Some(String::from_utf8_lossy(trimmed).into_owned())
                        } else {
                            None
                        };
                        self.cur_lap.max_run_cad = Some((v, raw_s));
                    }
                }
                TextTarget::LapExtSteps => {
                    if parse_finite_f64(trimmed).is_some() && is_non_standard_float_text(trimmed) {
                        let s = String::from_utf8_lossy(trimmed).into_owned();
                        self.add_float_finding("lap", "steps", "step count", &s);
                        self.cur_lap
                            .raw_floats
                            .insert("steps", RawFloatVal::Text(s));
                    }
                }
                TextTarget::TpTime => {
                    let t = parse_iso_time(trimmed);
                    self.cur_tp.time = t;
                    if let Some(ms) = t {
                        if self.cur_lap.end_time.is_none_or(|et| ms > et) {
                            self.cur_lap.end_time = Some(ms);
                        }
                    }
                }
                TextTarget::TpLat => {
                    self.cur_tp.lat = parse_finite_f64(trimmed);
                }
                TextTarget::TpLon => {
                    self.cur_tp.lon = parse_finite_f64(trimmed);
                }
                TextTarget::TpEle => {
                    self.cur_tp.ele = parse_finite_f64(trimmed);
                }
                TextTarget::TpDist => {
                    self.cur_tp.dist = parse_finite_f64(trimmed);
                }
                TextTarget::TpHrVal => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_tp.hr = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("trackpoint", "hr", "heart rate", &s);
                            self.cur_tp.raw_floats.insert("hr", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::TpCad => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_tp.cad = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("trackpoint", "cad", "cadence", &s);
                            self.cur_tp.raw_floats.insert("cad", RawFloatVal::Text(s));
                        }
                    }
                }
                TextTarget::TpExtSpeed => {
                    self.cur_tp.speed = parse_finite_f64(trimmed);
                }
                TextTarget::TpExtRunCad => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        let raw_s = if is_non_standard_float_text(trimmed) {
                            Some(String::from_utf8_lossy(trimmed).into_owned())
                        } else {
                            None
                        };
                        self.cur_tp.run_cad = Some((v, raw_s));
                    }
                }
                TextTarget::TpExtWatts => {
                    if let Some(v) = parse_finite_f64(trimmed) {
                        self.cur_tp.power = Some(v);
                        if is_non_standard_float_text(trimmed) {
                            let s = String::from_utf8_lossy(trimmed).into_owned();
                            self.add_float_finding("trackpoint", "power", "power", &s);
                            self.cur_tp.raw_floats.insert("power", RawFloatVal::Text(s));
                        }
                    }
                }
            }
        }

        // Trackpoint & nested closings
        if self.tp_depth != usize::MAX {
            if depth == self.tp_pos_depth {
                self.tp_pos_depth = usize::MAX;
                return;
            }
            if depth == self.tp_hr_depth {
                self.tp_hr_depth = usize::MAX;
                return;
            }
            if depth == self.tp_ext_depth {
                self.tp_ext_depth = usize::MAX;
                return;
            }
            if depth == self.tp_depth && local == b"Trackpoint" {
                self.tp_depth = usize::MAX;
                let cad = if self.cur_tp.cad.is_some() {
                    self.cur_tp.cad
                } else if let Some((v, raw_s)) = self.cur_tp.run_cad.take() {
                    if let Some(s) = raw_s {
                        self.add_float_finding("trackpoint", "cad", "cadence", &s);
                        self.cur_tp.raw_floats.insert("cad", RawFloatVal::Text(s));
                    }
                    Some(v)
                } else {
                    None
                };

                let pt_idx = self.points_buf.len() / POINT_STRIDE;
                self.points_buf.extend_from_slice(&[
                    opt_f64(self.cur_tp.time),
                    opt_f64(self.cur_tp.lat),
                    opt_f64(self.cur_tp.lon),
                    opt_f64(self.cur_tp.ele),
                    opt_f64(self.cur_tp.dist),
                    opt_f64(self.cur_tp.hr),
                    opt_f64(cad),
                    opt_f64(self.cur_tp.power),
                    opt_f64(self.cur_tp.speed),
                    f64::NAN,
                    self.seg_index as f64,
                ]);
                if !self.cur_tp.raw_floats.is_empty() {
                    let map = core::mem::take(&mut self.cur_tp.raw_floats);
                    self.point_raw_floats.push((pt_idx, map));
                }
                self.added_in_track += 1;
            }
            return;
        }

        if depth == self.track_depth && local == b"Track" {
            self.track_depth = usize::MAX;
            if self.added_in_track > 0 {
                self.seg_index += 1;
            }
            return;
        }

        if self.lap_depth != usize::MAX {
            if depth == self.lap_avg_hr_depth {
                self.lap_avg_hr_depth = usize::MAX;
                return;
            }
            if depth == self.lap_max_hr_depth {
                self.lap_max_hr_depth = usize::MAX;
                return;
            }
            if depth == self.lap_ext_depth {
                self.lap_ext_depth = usize::MAX;
                return;
            }
            if depth == self.lap_depth && local == b"Lap" {
                self.lap_depth = usize::MAX;
                let avg_cad = if self.cur_lap.avg_cad.is_some() {
                    self.cur_lap.avg_cad
                } else if let Some((v, raw_s)) = self.cur_lap.avg_run_cad.take() {
                    if let Some(s) = raw_s {
                        self.add_float_finding("lap", "avgCad", "lap cadence", &s);
                        self.cur_lap
                            .raw_floats
                            .insert("avgCad", RawFloatVal::Text(s));
                    }
                    Some(v)
                } else {
                    None
                };

                let max_cad = if self.cur_lap.seen_max_bike_cad {
                    self.cur_lap.max_cad
                } else if let Some((v, raw_s)) = self.cur_lap.max_run_cad.take() {
                    if let Some(s) = raw_s {
                        self.add_float_finding("lap", "maxCad", "maximum cadence", &s);
                        self.cur_lap
                            .raw_floats
                            .insert("maxCad", RawFloatVal::Text(s));
                    }
                    Some(v)
                } else {
                    None
                };

                let raw_floats = core::mem::take(&mut self.cur_lap.raw_floats);
                self.laps.push(Lap {
                    start_time: self.cur_lap.start_time,
                    end_time: self.cur_lap.end_time,
                    total_elapsed_time: self.cur_lap.total_time_seconds,
                    total_timer_time: self.cur_lap.total_time_seconds,
                    total_distance: self.cur_lap.distance_meters,
                    calories: self.cur_lap.calories,
                    avg_hr: self.cur_lap.avg_hr,
                    max_hr: self.cur_lap.max_hr,
                    avg_cad,
                    max_cad,
                    avg_power: self.cur_lap.avg_power,
                    max_power: self.cur_lap.max_power,
                    max_speed: self.cur_lap.max_speed,
                    intensity: self.cur_lap.intensity,
                    trigger: self.cur_lap.trigger,
                    raw_floats,
                });
            }
            return;
        }

        if depth == self.act_creator_depth {
            self.act_creator_depth = usize::MAX;
            return;
        }

        if depth == self.act_depth && local == b"Activity" {
            self.act_depth = usize::MAX;
            self.act_is_primary = false;
        }
    }
}

pub fn parse_tcx(
    bytes: &[u8],
    filename: &str,
    id: &str,
    points_buf: &mut Vec<f64>,
    meta_out: &mut Vec<u8>,
) -> Result<(), String> {
    points_buf.clear();
    let est_points = bytes.len() / 560;
    if points_buf.capacity() < est_points * POINT_STRIDE {
        points_buf.reserve(est_points * POINT_STRIDE);
    }

    let mut handler = TcxHandler {
        filename,
        points_buf,
        laps: Vec::new(),
        activity_count: 0,
        sport: "Other",
        notes: None,
        creator: None,
        float_findings: Vec::new(),
        float_finding_idx: HashMap::new(),
        point_raw_floats: Vec::new(),
        act_depth: usize::MAX,
        act_is_primary: false,
        act_creator_depth: usize::MAX,
        lap_depth: usize::MAX,
        lap_avg_hr_depth: usize::MAX,
        lap_max_hr_depth: usize::MAX,
        lap_ext_depth: usize::MAX,
        track_depth: usize::MAX,
        tp_depth: usize::MAX,
        tp_pos_depth: usize::MAX,
        tp_hr_depth: usize::MAX,
        tp_ext_depth: usize::MAX,
        seg_index: 0,
        added_in_track: 0,
        cur_lap: PendingLap::default(),
        cur_tp: PendingTp::default(),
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

    if handler.activity_count == 0 {
        return Err(format!(
            "Couldn't open {filename}. No activities were found in this TCX file."
        ));
    }

    if handler.points_buf.is_empty() && handler.laps.is_empty() {
        return Err(format!(
            "Couldn't open {filename}. No trackpoints or laps were found in this TCX file."
        ));
    }

    let sport = handler.sport;
    let had_explicit_laps = !handler.laps.is_empty();
    let raw = RawActivity {
        format: "TCX",
        file_size: bytes.len(),
        name: handler.notes,
        sport,
        fit_sport: map_canonical_sport_to_fit(sport),
        fit_sub_sport: 0,
        laps: handler.laps,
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
            had_explicit_laps,
            track_raw_number: None,
            has_track_raw_number_field: false,
            session_raw_floats: BTreeMap::new(),
            activity_raw_floats: BTreeMap::new(),
        },
        salvage: None,
    };

    finalize_and_serialize(&raw, filename, id, points_buf, meta_out);
    Ok(())
}
