// Official FIT binary protocol decoder (specs/fit/protocol.html & Profile.xlsx)
// Zero-allocation hot path for RECORD messages + 256-entry byte CRC-16 table.

use std::collections::{BTreeMap, HashMap};

use crate::model::{
    finalize_and_serialize, map_fit_sport_to_canonical, opt_f64, FloatFinding, Lap, RawActivity,
    RawFloatVal, SourceMeta, POINT_STRIDE,
};

const FIT_EPOCH_SEC: u64 = 631_065_600;
const SEMICIRCLE_TO_DEG: f64 = 180.0 / 2_147_483_648.0;

const MESG_FILE_ID: u16 = 0;
const MESG_SESSION: u16 = 18;
const MESG_LAP: u16 = 19;
const MESG_RECORD: u16 = 20;
const MESG_EVENT: u16 = 21;
const MESG_DEVICE_INFO: u16 = 23;
const MESG_ACTIVITY: u16 = 34;
const MESG_FIELD_DESCRIPTION: u16 = 206;

const NIBBLE_CRC: [u16; 16] = [
    0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401,
    0x5000, 0x9c01, 0x8801, 0x4400,
];

const fn build_byte_crc_table() -> [u16; 256] {
    let mut table = [0u16; 256];
    let mut b = 0usize;
    while b < 256 {
        let mut crc = 0u16;
        let byte = b as u16;
        let tmp = NIBBLE_CRC[(crc & 0xf) as usize];
        crc = (crc >> 4) & 0x0fff;
        crc = crc ^ tmp ^ NIBBLE_CRC[(byte & 0xf) as usize];

        let tmp = NIBBLE_CRC[(crc & 0xf) as usize];
        crc = (crc >> 4) & 0x0fff;
        crc = crc ^ tmp ^ NIBBLE_CRC[((byte >> 4) & 0xf) as usize];
        table[b] = crc;
        b += 1;
    }
    table
}

const BYTE_CRC_TABLE: [u16; 256] = build_byte_crc_table();

#[inline]
pub fn fit_crc16(bytes: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &b in bytes {
        crc = (crc >> 8) ^ BYTE_CRC_TABLE[((crc as u8) ^ b) as usize];
    }
    crc
}

#[inline]
fn fit_timestamp_to_ms(ts: Option<u32>) -> Option<f64> {
    let v = ts?;
    if v == 0xffff_ffff || v == 0 || v < 0x1000_0000 {
        return None;
    }
    Some(((v as u64 + FIT_EPOCH_SEC) * 1000) as f64)
}

#[inline]
fn base_type_elem_size(base_num: u8) -> usize {
    match base_num {
        0 | 1 | 2 | 7 | 10 | 13 => 1,
        3 | 4 | 11 => 2,
        5 | 6 | 8 | 12 => 4,
        9 | 14 | 15 | 16 => 8,
        _ => 0,
    }
}

#[inline]
fn read_single_numeric(bytes: &[u8], pos: usize, base_num: u8, le: bool) -> Option<f64> {
    match base_num {
        0 | 2 | 13 => {
            let v = bytes[pos];
            if v == 0xff {
                None
            } else {
                Some(v as f64)
            }
        }
        10 => {
            let v = bytes[pos];
            if v == 0x00 {
                None
            } else {
                Some(v as f64)
            }
        }
        1 => {
            let v = bytes[pos] as i8;
            if v == 0x7f {
                None
            } else {
                Some(v as f64)
            }
        }
        3 => {
            let raw = [bytes[pos], bytes[pos + 1]];
            let v = if le {
                i16::from_le_bytes(raw)
            } else {
                i16::from_be_bytes(raw)
            };
            if v == 0x7fff {
                None
            } else {
                Some(v as f64)
            }
        }
        4 => {
            let raw = [bytes[pos], bytes[pos + 1]];
            let v = if le {
                u16::from_le_bytes(raw)
            } else {
                u16::from_be_bytes(raw)
            };
            if v == 0xffff {
                None
            } else {
                Some(v as f64)
            }
        }
        11 => {
            let raw = [bytes[pos], bytes[pos + 1]];
            let v = if le {
                u16::from_le_bytes(raw)
            } else {
                u16::from_be_bytes(raw)
            };
            if v == 0x0000 {
                None
            } else {
                Some(v as f64)
            }
        }
        5 => {
            let raw = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
            let v = if le {
                i32::from_le_bytes(raw)
            } else {
                i32::from_be_bytes(raw)
            };
            if v == 0x7fff_ffff {
                None
            } else {
                Some(v as f64)
            }
        }
        6 => {
            let raw = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
            let v = if le {
                u32::from_le_bytes(raw)
            } else {
                u32::from_be_bytes(raw)
            };
            if v == 0xffff_ffff {
                None
            } else {
                Some(v as f64)
            }
        }
        12 => {
            let raw = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
            let v = if le {
                u32::from_le_bytes(raw)
            } else {
                u32::from_be_bytes(raw)
            };
            if v == 0x0000_0000 {
                None
            } else {
                Some(v as f64)
            }
        }
        8 => {
            let raw = [bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]];
            let bits = if le {
                u32::from_le_bytes(raw)
            } else {
                u32::from_be_bytes(raw)
            };
            if bits == 0xffff_ffff {
                return None;
            }
            let v = f32::from_bits(bits) as f64;
            if v.is_finite() {
                Some(v)
            } else {
                None
            }
        }
        9 => {
            let raw = [
                bytes[pos],
                bytes[pos + 1],
                bytes[pos + 2],
                bytes[pos + 3],
                bytes[pos + 4],
                bytes[pos + 5],
                bytes[pos + 6],
                bytes[pos + 7],
            ];
            let bits = if le {
                u64::from_le_bytes(raw)
            } else {
                u64::from_be_bytes(raw)
            };
            if bits == 0xffff_ffff_ffff_ffff {
                return None;
            }
            let v = f64::from_bits(bits);
            if v.is_finite() {
                Some(v)
            } else {
                None
            }
        }
        14 => {
            let raw = [
                bytes[pos],
                bytes[pos + 1],
                bytes[pos + 2],
                bytes[pos + 3],
                bytes[pos + 4],
                bytes[pos + 5],
                bytes[pos + 6],
                bytes[pos + 7],
            ];
            let v = if le {
                i64::from_le_bytes(raw)
            } else {
                i64::from_be_bytes(raw)
            };
            if v == 0x7fff_ffff_ffff_ffff {
                None
            } else {
                Some(v as f64)
            }
        }
        15 => {
            let raw = [
                bytes[pos],
                bytes[pos + 1],
                bytes[pos + 2],
                bytes[pos + 3],
                bytes[pos + 4],
                bytes[pos + 5],
                bytes[pos + 6],
                bytes[pos + 7],
            ];
            let v = if le {
                u64::from_le_bytes(raw)
            } else {
                u64::from_be_bytes(raw)
            };
            if v == 0xffff_ffff_ffff_ffff {
                None
            } else {
                Some(v as f64)
            }
        }
        16 => {
            let raw = [
                bytes[pos],
                bytes[pos + 1],
                bytes[pos + 2],
                bytes[pos + 3],
                bytes[pos + 4],
                bytes[pos + 5],
                bytes[pos + 6],
                bytes[pos + 7],
            ];
            let v = if le {
                u64::from_le_bytes(raw)
            } else {
                u64::from_be_bytes(raw)
            };
            if v == 0 {
                None
            } else {
                Some(v as f64)
            }
        }
        _ => None,
    }
}

/// Read a scalar numeric value from a FIT field (returns `None` for strings, arrays, or invalid values).
#[inline]
fn read_scalar_num(
    bytes: &[u8],
    offset: usize,
    size: usize,
    base_type: u8,
    le: bool,
) -> Option<f64> {
    let base_num = base_type & 0x1f;
    if base_num == 7 || size == 0 {
        return None;
    }
    let elem_size = base_type_elem_size(base_num);
    if elem_size == 0 || size < elem_size {
        return None;
    }
    if size / elem_size != 1 {
        return None;
    }
    read_single_numeric(bytes, offset, base_num, le)
}

#[inline]
fn fit_integer_field_meta(mesg_num: u16, field_num: u8) -> Option<(&'static str, &'static str)> {
    match mesg_num {
        MESG_RECORD => match field_num {
            3 => Some(("hr", "heart rate")),
            4 => Some(("cad", "cadence")),
            7 => Some(("power", "power")),
            33 => Some(("calories", "calories")),
            _ => None,
        },
        MESG_LAP => match field_num {
            11 => Some(("calories", "lap calories")),
            15 => Some(("avgHr", "average heart rate")),
            16 => Some(("maxHr", "maximum heart rate")),
            17 => Some(("avgCad", "average cadence")),
            18 => Some(("maxCad", "maximum cadence")),
            19 => Some(("avgPower", "average power")),
            20 => Some(("maxPower", "maximum power")),
            21 => Some(("totalAscent", "total ascent")),
            22 => Some(("totalDescent", "total descent")),
            254 => Some(("messageIndex", "lap index")),
            _ => None,
        },
        MESG_SESSION => match field_num {
            11 => Some(("calories", "total calories")),
            16 => Some(("avgHr", "average heart rate")),
            17 => Some(("maxHr", "maximum heart rate")),
            18 => Some(("avgCad", "average cadence")),
            19 => Some(("maxCad", "maximum cadence")),
            20 => Some(("avgPower", "average power")),
            21 => Some(("maxPower", "maximum power")),
            22 => Some(("totalAscent", "total ascent")),
            23 => Some(("totalDescent", "total descent")),
            25 => Some(("firstLapIndex", "first lap index")),
            26 => Some(("numLaps", "lap count")),
            _ => None,
        },
        MESG_ACTIVITY => match field_num {
            1 => Some(("numSessions", "session count")),
            _ => None,
        },
        _ => None,
    }
}

fn format_sample_float(v: f64) -> String {
    let rounded = (v * 1000.0).round() / 1000.0;
    if rounded.fract() == 0.0 && rounded.abs() < 9_007_199_254_740_992.0 {
        format!("{}", rounded as i64)
    } else {
        let s = format!("{rounded:.3}");
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        trimmed.to_string()
    }
}

#[inline]
fn map_lap_trigger(v: Option<u32>) -> &'static str {
    match v {
        Some(1) => "Time",
        Some(2) => "Distance",
        Some(3..=6) => "Location",
        _ => "Manual",
    }
}

#[derive(Clone, Copy)]
struct FieldDef {
    num: u8,
    size: u8,
    base_type: u8,
    offset: usize,
}

#[derive(Clone, Copy)]
struct DevFieldDef {
    num: u8,
    size: u8,
    dev_data_index: u8,
    offset: usize,
}

struct LocalDef {
    global_msg_num: u16,
    little_endian: bool,
    fields: Vec<FieldDef>,
    dev_fields: Vec<DevFieldDef>,
    total_size: usize,
}

struct DevFieldDesc {
    base_type: Option<u8>,
    native_mesg_num: Option<u16>,
    native_field_num: Option<u8>,
}

struct FileIdInfo {
    file_type: Option<u32>,
    manufacturer: Option<f64>,
    product: Option<f64>,
    serial_number: Option<f64>,
    time_created: Option<f64>,
}

struct DeviceInfo {
    device_index: Option<u32>,
    manufacturer: Option<f64>,
    serial_number: Option<f64>,
    product: Option<f64>,
}

struct SessionInfo {
    sport: u16,
    sub_sport: u16,
    total_timer_time: Option<f64>,
    total_calories: Option<f64>,
    raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

struct ActivityInfo {
    total_timer_time: Option<f64>,
    local_offset_sec: f64,
    raw_floats: BTreeMap<&'static str, RawFloatVal>,
}

pub fn parse_fit(
    bytes: &[u8],
    filename: &str,
    id: &str,
    points_buf: &mut Vec<f64>,
    meta_out: &mut Vec<u8>,
) -> Result<(), String> {
    if bytes.len() < 14 {
        return Err(format!(
            "Couldn't open {filename}. The file is too small to be a valid FIT file."
        ));
    }

    points_buf.clear();
    // Estimate record capacity from file size (~32 bytes/record on average)
    let est_points = bytes.len() / 28;
    if points_buf.capacity() < est_points * POINT_STRIDE {
        points_buf.reserve(est_points * POINT_STRIDE);
    }

    let mut laps: Vec<Lap> = Vec::new();
    let mut sessions: Vec<SessionInfo> = Vec::new();
    let mut file_ids: Vec<FileIdInfo> = Vec::new();
    let mut device_infos: Vec<DeviceInfo> = Vec::new();
    let mut activities: Vec<ActivityInfo> = Vec::new();
    let mut dev_field_descs: HashMap<(u8, u8), DevFieldDesc> = HashMap::new();
    let mut float_findings: Vec<FloatFinding> = Vec::new();
    let mut float_finding_idx: HashMap<(u16, u8), usize> = HashMap::new();
    let mut point_raw_floats: Vec<(usize, BTreeMap<&'static str, RawFloatVal>)> = Vec::new();

    let mut record_float_finding = |scope: &'static str,
                                    mesg_num: u16,
                                    field_num: u8,
                                    field: &'static str,
                                    label: &'static str,
                                    val: f64| {
        let key = (mesg_num, field_num);
        if let Some(&idx) = float_finding_idx.get(&key) {
            float_findings[idx].count += 1;
        } else {
            let idx = float_findings.len();
            float_finding_idx.insert(key, idx);
            float_findings.push(FloatFinding {
                scope,
                mesg_num: Some(mesg_num),
                field_num: Some(field_num),
                field,
                label,
                sample_value: format_sample_float(val),
                count: 1,
            });
        }
    };

    let mut offset = 0usize;
    let mut seg_index = 0usize;
    let mut timer_stopped = false;
    let mut chain_count = 0usize;

    while offset < bytes.len() {
        if offset + 12 > bytes.len() {
            if chain_count > 0 {
                break;
            }
            return Err(format!(
                "Couldn't open {filename}. The file header is truncated."
            ));
        }

        let header_size = bytes[offset] as usize;
        if header_size < 12 || offset + header_size > bytes.len() {
            return Err(format!(
                "Couldn't open {filename}. The FIT header size is invalid."
            ));
        }

        if &bytes[offset + 8..offset + 12] != b".FIT" {
            return Err(format!(
                "Couldn't open {filename}. It does not appear to be a valid FIT file."
            ));
        }

        if header_size >= 14 {
            let header_crc = u16::from_le_bytes([bytes[offset + 12], bytes[offset + 13]]);
            if header_crc != 0 {
                let computed = fit_crc16(&bytes[offset..offset + 12]);
                if header_crc != computed {
                    return Err(format!(
                        "Couldn't open {filename}. The file header checksum does not match."
                    ));
                }
            }
        }

        let data_size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        let data_start = offset + header_size;
        let data_end = data_start
            .checked_add(data_size)
            .ok_or_else(|| {
                format!(
                    "Couldn't open {filename}. The file ends early. Try exporting it again from your device."
                )
            })?;

        if data_size == 0 || data_end + 2 > bytes.len() {
            return Err(format!(
                "Couldn't open {filename}. The file ends early. Try exporting it again from your device."
            ));
        }

        let stored_crc = u16::from_le_bytes([bytes[data_end], bytes[data_end + 1]]);
        let crc_full = fit_crc16(&bytes[offset..data_end]);
        if stored_crc != crc_full {
            let crc_data_only = fit_crc16(&bytes[data_start..data_end]);
            if stored_crc != crc_data_only {
                return Err(format!(
                    "Couldn't open {filename}. The file appears damaged (checksum mismatch). Try exporting it again from your device."
                ));
            }
        }

        let mut local_defs: [Option<LocalDef>; 16] = Default::default();
        let mut pos = data_start;
        let mut last_timestamp: u32 = 0;

        while pos < data_end {
            let record_header = bytes[pos];
            pos += 1;
            let is_compressed_ts = (record_header & 0x80) != 0;

            let (local_msg_type, compressed_ts) = if is_compressed_ts {
                let lmt = ((record_header >> 5) & 0x03) as usize;
                let time_offset = (record_header & 0x1f) as u32;
                let prev_low = last_timestamp & 0x1f;
                if time_offset >= prev_low {
                    last_timestamp = (last_timestamp & 0xffff_ffe0).wrapping_add(time_offset);
                } else {
                    last_timestamp = (last_timestamp & 0xffff_ffe0)
                        .wrapping_add(time_offset)
                        .wrapping_add(0x20);
                }
                (lmt, Some(last_timestamp))
            } else {
                let is_definition = (record_header & 0x40) != 0;
                let has_dev_data = (record_header & 0x20) != 0;
                let lmt = (record_header & 0x0f) as usize;

                if is_definition {
                    if pos + 5 > data_end {
                        return Err(format!(
                            "Couldn't open {filename}. The file ends early inside a definition record."
                        ));
                    }
                    pos += 1; // reserved
                    let arch = bytes[pos];
                    pos += 1;
                    let little_endian = arch == 0;
                    let global_msg_num = if little_endian {
                        u16::from_le_bytes([bytes[pos], bytes[pos + 1]])
                    } else {
                        u16::from_be_bytes([bytes[pos], bytes[pos + 1]])
                    };
                    pos += 2;
                    let num_fields = bytes[pos] as usize;
                    pos += 1;

                    if pos + num_fields * 3 > data_end {
                        return Err(format!(
                            "Couldn't open {filename}. The file ends early inside field definitions."
                        ));
                    }

                    let mut fields = Vec::with_capacity(num_fields);
                    let mut total_size = 0usize;
                    for _ in 0..num_fields {
                        let num = bytes[pos];
                        let size = bytes[pos + 1];
                        let base_type = bytes[pos + 2];
                        pos += 3;
                        fields.push(FieldDef {
                            num,
                            size,
                            base_type,
                            offset: total_size,
                        });
                        total_size += size as usize;
                    }

                    let mut dev_fields = Vec::new();
                    if has_dev_data {
                        if pos + 1 > data_end {
                            return Err(format!(
                                "Couldn't open {filename}. Truncated developer field definitions."
                            ));
                        }
                        let num_dev = bytes[pos] as usize;
                        pos += 1;
                        if pos + num_dev * 3 > data_end {
                            return Err(format!(
                                "Couldn't open {filename}. Truncated developer field definitions."
                            ));
                        }
                        dev_fields.reserve(num_dev);
                        for _ in 0..num_dev {
                            let num = bytes[pos];
                            let size = bytes[pos + 1];
                            let dev_data_index = bytes[pos + 2];
                            pos += 3;
                            dev_fields.push(DevFieldDef {
                                num,
                                size,
                                dev_data_index,
                                offset: total_size,
                            });
                            total_size += size as usize;
                        }
                    }

                    local_defs[lmt] = Some(LocalDef {
                        global_msg_num,
                        little_endian,
                        fields,
                        dev_fields,
                        total_size,
                    });
                    continue;
                }
                (lmt, None)
            };

            let def = match &local_defs[local_msg_type] {
                Some(d) => d,
                None => {
                    return Err(format!(
                        "Couldn't open {filename}. The file contains an undefined FIT data record."
                    ));
                }
            };

            if pos + def.total_size > data_end {
                return Err(format!(
                    "Couldn't open {filename}. The file ends early inside a data record."
                ));
            }

            let msg_start = pos;
            pos += def.total_size;
            let g = def.global_msg_num;
            let le = def.little_endian;

            // Fast zero-allocation path for RECORD (global 20) — 99% of all messages in a FIT file!
            if g == MESG_RECORD {
                let mut f_ts: Option<u32> = None;
                let mut f_lat: Option<f64> = None;
                let mut f_lon: Option<f64> = None;
                let mut f_alt: Option<f64> = None;
                let mut f_enh_alt: Option<f64> = None;
                let mut f_spd: Option<f64> = None;
                let mut f_enh_spd: Option<f64> = None;
                let mut f_dist: Option<f64> = None;
                let mut f_hr: Option<f64> = None;
                let mut f_cad: Option<f64> = None;
                let mut f_pwr: Option<f64> = None;
                let mut f_temp: Option<f64> = None;
                let mut raw_floats: Option<BTreeMap<&'static str, RawFloatVal>> = None;

                for f in &def.fields {
                    let fnum = f.num;
                    let base_num = f.base_type & 0x1f;
                    // Only decode fields we use (or float-checked field 33)
                    let interested = matches!(
                        fnum,
                        253 | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 13 | 33 | 73 | 78
                    );
                    if !interested {
                        continue;
                    }
                    if let Some(val) = read_scalar_num(
                        bytes,
                        msg_start + f.offset,
                        f.size as usize,
                        f.base_type,
                        le,
                    ) {
                        if (base_num == 8 || base_num == 9) && matches!(fnum, 3 | 4 | 7 | 33) {
                            if let Some((fname, flabel)) = fit_integer_field_meta(MESG_RECORD, fnum)
                            {
                                record_float_finding(
                                    "trackpoint",
                                    MESG_RECORD,
                                    fnum,
                                    fname,
                                    flabel,
                                    val,
                                );
                                raw_floats
                                    .get_or_insert_with(BTreeMap::new)
                                    .insert(fname, RawFloatVal::Num(val));
                            }
                        }
                        match fnum {
                            253 => f_ts = Some(val as u32),
                            0 => f_lat = Some(val * SEMICIRCLE_TO_DEG),
                            1 => f_lon = Some(val * SEMICIRCLE_TO_DEG),
                            2 => f_alt = Some(val / 5.0 - 500.0),
                            3 => f_hr = Some(val),
                            4 => f_cad = Some(val),
                            5 => f_dist = Some(val / 100.0),
                            6 => f_spd = Some(val / 1000.0),
                            7 => f_pwr = Some(val),
                            13 => f_temp = Some(val),
                            73 => f_enh_spd = Some(val / 1000.0),
                            78 => f_enh_alt = Some(val / 5.0 - 500.0),
                            _ => {}
                        }
                    }
                }

                if !def.dev_fields.is_empty() {
                    for df in &def.dev_fields {
                        if let Some(desc) = dev_field_descs.get(&(df.dev_data_index, df.num)) {
                            if desc.native_mesg_num == Some(MESG_RECORD) {
                                if let (Some(bt), Some(nfn)) =
                                    (desc.base_type, desc.native_field_num)
                                {
                                    if let Some(val) = read_scalar_num(
                                        bytes,
                                        msg_start + df.offset,
                                        df.size as usize,
                                        bt,
                                        le,
                                    ) {
                                        let base_num = bt & 0x1f;
                                        if (base_num == 8 || base_num == 9)
                                            && matches!(nfn, 3 | 4 | 7 | 33)
                                        {
                                            if let Some((fname, flabel)) =
                                                fit_integer_field_meta(MESG_RECORD, nfn)
                                            {
                                                record_float_finding(
                                                    "trackpoint",
                                                    MESG_RECORD,
                                                    nfn,
                                                    fname,
                                                    flabel,
                                                    val,
                                                );
                                                raw_floats
                                                    .get_or_insert_with(BTreeMap::new)
                                                    .insert(fname, RawFloatVal::Num(val));
                                            }
                                        }
                                        match nfn {
                                            253 if f_ts.is_none() => f_ts = Some(val as u32),
                                            0 if f_lat.is_none() => {
                                                f_lat = Some(val * SEMICIRCLE_TO_DEG)
                                            }
                                            1 if f_lon.is_none() => {
                                                f_lon = Some(val * SEMICIRCLE_TO_DEG)
                                            }
                                            2 if f_alt.is_none() => f_alt = Some(val / 5.0 - 500.0),
                                            3 if f_hr.is_none() => f_hr = Some(val),
                                            4 if f_cad.is_none() => f_cad = Some(val),
                                            5 if f_dist.is_none() => f_dist = Some(val / 100.0),
                                            6 if f_spd.is_none() => f_spd = Some(val / 1000.0),
                                            7 if f_pwr.is_none() => f_pwr = Some(val),
                                            13 if f_temp.is_none() => f_temp = Some(val),
                                            73 if f_enh_spd.is_none() => {
                                                f_enh_spd = Some(val / 1000.0)
                                            }
                                            78 if f_enh_alt.is_none() => {
                                                f_enh_alt = Some(val / 5.0 - 500.0)
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if let Some(ts) = f_ts {
                    last_timestamp = ts;
                }
                let ts_val = compressed_ts.or(f_ts);
                let time = fit_timestamp_to_ms(ts_val);
                let ele = f_enh_alt.or(f_alt);
                let speed = f_enh_spd.or(f_spd);

                if time.is_none()
                    && f_lat.is_none()
                    && f_lon.is_none()
                    && ele.is_none()
                    && f_dist.is_none()
                    && f_hr.is_none()
                    && f_cad.is_none()
                    && f_pwr.is_none()
                {
                    continue;
                }

                let pt_idx = points_buf.len() / POINT_STRIDE;
                points_buf.extend_from_slice(&[
                    opt_f64(time),
                    opt_f64(f_lat),
                    opt_f64(f_lon),
                    opt_f64(ele),
                    opt_f64(f_dist),
                    opt_f64(f_hr),
                    opt_f64(f_cad),
                    opt_f64(f_pwr),
                    opt_f64(speed),
                    opt_f64(f_temp),
                    seg_index as f64,
                ]);
                if let Some(rf) = raw_floats {
                    point_raw_floats.push((pt_idx, rf));
                }
                continue;
            }

            // General path for rare non-RECORD messages (FILE_ID, EVENT, LAP, SESSION, ACTIVITY, DEVICE_INFO, FIELD_DESCRIPTION)
            let is_known_msg = matches!(
                g,
                MESG_FILE_ID
                    | MESG_SESSION
                    | MESG_LAP
                    | MESG_EVENT
                    | MESG_DEVICE_INFO
                    | MESG_ACTIVITY
                    | MESG_FIELD_DESCRIPTION
            );

            // Even for unknown messages, field 253 updates last_timestamp!
            if !is_known_msg {
                for f in &def.fields {
                    if f.num == 253 {
                        if let Some(val) = read_scalar_num(
                            bytes,
                            msg_start + f.offset,
                            f.size as usize,
                            f.base_type,
                            le,
                        ) {
                            last_timestamp = val as u32;
                        }
                        break;
                    }
                }
                continue;
            }

            // Decode numeric fields into a dynamically sized Vec (real Garmin SESSION/LAP
            // definitions routinely contain 40-100+ fields).
            let mut raw_nums: Vec<(u8, f64)> =
                Vec::with_capacity(def.fields.len() + def.dev_fields.len());
            let mut raw_floats: BTreeMap<&'static str, RawFloatVal> = BTreeMap::new();
            let scope = match g {
                MESG_LAP => "lap",
                MESG_SESSION => "session",
                _ => "activity",
            };

            let mut set_raw = |num: u8, val: f64, overwrite: bool| {
                for entry in raw_nums.iter_mut() {
                    if entry.0 == num {
                        if overwrite {
                            entry.1 = val;
                        }
                        return;
                    }
                }
                raw_nums.push((num, val));
            };

            for f in &def.fields {
                if let Some(val) = read_scalar_num(
                    bytes,
                    msg_start + f.offset,
                    f.size as usize,
                    f.base_type,
                    le,
                ) {
                    set_raw(f.num, val, true);
                    let base_num = f.base_type & 0x1f;
                    if base_num == 8 || base_num == 9 {
                        if let Some((fname, flabel)) = fit_integer_field_meta(g, f.num) {
                            record_float_finding(scope, g, f.num, fname, flabel, val);
                            raw_floats.insert(fname, RawFloatVal::Num(val));
                        }
                    }
                }
            }

            for df in &def.dev_fields {
                if let Some(desc) = dev_field_descs.get(&(df.dev_data_index, df.num)) {
                    if desc.native_mesg_num == Some(g) {
                        if let (Some(bt), Some(nfn)) = (desc.base_type, desc.native_field_num) {
                            if let Some(val) = read_scalar_num(
                                bytes,
                                msg_start + df.offset,
                                df.size as usize,
                                bt,
                                le,
                            ) {
                                set_raw(nfn, val, false);
                                let base_num = bt & 0x1f;
                                if base_num == 8 || base_num == 9 {
                                    if let Some((fname, flabel)) = fit_integer_field_meta(g, nfn) {
                                        record_float_finding(scope, g, nfn, fname, flabel, val);
                                        raw_floats.insert(fname, RawFloatVal::Num(val));
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let get_raw = |num: u8| -> Option<f64> {
                for &(k, v) in &raw_nums {
                    if k == num {
                        return Some(v);
                    }
                }
                None
            };

            let raw_253 = get_raw(253).map(|v| v as u32);
            if let Some(ts) = raw_253 {
                last_timestamp = ts;
            }
            let ts_val = compressed_ts.or(raw_253);

            match g {
                MESG_FIELD_DESCRIPTION => {
                    if let (Some(dev_idx), Some(fdef_num)) = (get_raw(0), get_raw(1)) {
                        dev_field_descs.insert(
                            (dev_idx as u8, fdef_num as u8),
                            DevFieldDesc {
                                base_type: get_raw(2).map(|v| v as u8),
                                native_mesg_num: get_raw(14).map(|v| v as u16),
                                native_field_num: get_raw(15).map(|v| v as u8),
                            },
                        );
                    }
                }
                MESG_FILE_ID => {
                    file_ids.push(FileIdInfo {
                        file_type: get_raw(0).map(|v| v as u32),
                        manufacturer: get_raw(1),
                        product: get_raw(2),
                        serial_number: get_raw(3),
                        time_created: fit_timestamp_to_ms(get_raw(4).map(|v| v as u32)),
                    });
                }
                MESG_DEVICE_INFO => {
                    device_infos.push(DeviceInfo {
                        device_index: get_raw(0).map(|v| v as u32),
                        manufacturer: get_raw(2),
                        serial_number: get_raw(3),
                        product: get_raw(4),
                    });
                }
                MESG_EVENT => {
                    if get_raw(0) == Some(0.0) {
                        let ev_type = get_raw(1).map(|v| v as u32);
                        if ev_type == Some(1) || ev_type == Some(4) {
                            timer_stopped = true;
                        } else if ev_type == Some(0) && timer_stopped && !points_buf.is_empty() {
                            seg_index += 1;
                            timer_stopped = false;
                        }
                    }
                }
                MESG_LAP => {
                    let lap_start = fit_timestamp_to_ms(get_raw(2).map(|v| v as u32));
                    let lap_end = fit_timestamp_to_ms(ts_val);
                    let total_elapsed_time = get_raw(7).map(|v| v / 1000.0);
                    let total_timer_time = get_raw(8).map(|v| v / 1000.0);
                    let total_distance = get_raw(9).map(|v| v / 100.0);
                    let max_speed = get_raw(111)
                        .map(|v| v / 1000.0)
                        .or_else(|| get_raw(14).map(|v| v / 1000.0));
                    let end_time = lap_end.or_else(|| match (lap_start, total_elapsed_time) {
                        (Some(s), Some(e)) => Some(s + (e * 1000.0).round()),
                        _ => None,
                    });
                    laps.push(Lap {
                        start_time: lap_start,
                        end_time,
                        total_elapsed_time,
                        total_timer_time,
                        total_distance,
                        calories: get_raw(11),
                        avg_hr: get_raw(15),
                        max_hr: get_raw(16),
                        avg_cad: get_raw(17),
                        max_cad: get_raw(18),
                        avg_power: get_raw(19),
                        max_power: get_raw(20),
                        max_speed,
                        intensity: if get_raw(23) == Some(1.0) {
                            "Resting"
                        } else {
                            "Active"
                        },
                        trigger: map_lap_trigger(get_raw(24).map(|v| v as u32)),
                        raw_floats,
                    });
                }
                MESG_SESSION => {
                    sessions.push(SessionInfo {
                        sport: get_raw(5).map(|v| v as u16).unwrap_or(0),
                        sub_sport: get_raw(6).map(|v| v as u16).unwrap_or(0),
                        total_timer_time: get_raw(8).map(|v| v / 1000.0),
                        total_calories: get_raw(11),
                        raw_floats,
                    });
                }
                MESG_ACTIVITY => {
                    let local_ts = get_raw(5).map(|v| v as u32);
                    let local_offset_sec = match (raw_253, local_ts) {
                        (Some(t), Some(lt)) if t != 0xffff_ffff && lt != 0xffff_ffff => {
                            (lt as i64 - t as i64) as f64
                        }
                        _ => 0.0,
                    };
                    activities.push(ActivityInfo {
                        total_timer_time: get_raw(0).map(|v| v / 1000.0),
                        local_offset_sec,
                        raw_floats,
                    });
                }
                _ => {}
            }
        }

        offset = data_end + 2;
        chain_count += 1;
    }

    let primary_file_id = file_ids.first();
    if let Some(fid) = primary_file_id {
        if let Some(ft) = fid.file_type {
            if ft != 4 {
                return Err(format!(
                    "Couldn't open {filename}. This FIT file is not an activity recording (file type {ft})."
                ));
            }
        }
    }

    if points_buf.is_empty() && laps.is_empty() && sessions.is_empty() {
        return Err(format!(
            "Couldn't open {filename}. No activity trackpoints were found in this FIT file."
        ));
    }

    let fit_sport = sessions.first().map(|s| s.sport).unwrap_or(0);
    let fit_sub_sport = sessions.first().map(|s| s.sub_sport).unwrap_or(0);

    let total_calories = if !sessions.is_empty() {
        let sum_cal: f64 = sessions
            .iter()
            .map(|s| s.total_calories.unwrap_or(0.0))
            .sum();
        if sum_cal > 0.0 {
            Some(sum_cal)
        } else {
            None
        }
    } else {
        None
    };

    let session_timer_ms = if !sessions.is_empty() {
        let sum_timer: f64 = sessions
            .iter()
            .map(|s| s.total_timer_time.unwrap_or(0.0))
            .sum();
        if sum_timer > 0.0 {
            Some((sum_timer * 1000.0).round())
        } else {
            None
        }
    } else if let Some(tt) = activities.first().and_then(|a| a.total_timer_time) {
        if tt > 0.0 {
            Some((tt * 1000.0).round())
        } else {
            None
        }
    } else {
        None
    };

    let creator_device = device_infos
        .iter()
        .find(|d| d.device_index == Some(0))
        .or_else(|| device_infos.first());

    let had_explicit_laps = !laps.is_empty();
    let source_meta = SourceMeta {
        manufacturer: primary_file_id
            .and_then(|f| f.manufacturer)
            .or_else(|| creator_device.and_then(|d| d.manufacturer)),
        product: primary_file_id
            .and_then(|f| f.product)
            .or_else(|| creator_device.and_then(|d| d.product)),
        serial_number: primary_file_id
            .and_then(|f| f.serial_number)
            .or_else(|| creator_device.and_then(|d| d.serial_number)),
        time_created: primary_file_id.and_then(|f| f.time_created),
        has_time_created_field: true,
        local_offset_sec: Some(
            activities
                .first()
                .map(|a| a.local_offset_sec)
                .unwrap_or(0.0),
        ),
        creator: None,
        had_explicit_laps,
        track_raw_number: None,
        has_track_raw_number_field: false,
        session_raw_floats: sessions
            .into_iter()
            .next()
            .map(|s| s.raw_floats)
            .unwrap_or_default(),
        activity_raw_floats: activities
            .into_iter()
            .next()
            .map(|a| a.raw_floats)
            .unwrap_or_default(),
    };

    let raw = RawActivity {
        format: "FIT",
        file_size: bytes.len(),
        name: None,
        sport: map_fit_sport_to_canonical(fit_sport),
        fit_sport,
        fit_sub_sport,
        laps,
        total_calories,
        session_timer_ms,
        float_findings,
        point_raw_floats,
        source_meta,
    };

    finalize_and_serialize(&raw, filename, id, points_buf, meta_out);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nibble_crc16(bytes: &[u8]) -> u16 {
        let mut crc = 0u16;
        for &byte in bytes {
            let tmp = NIBBLE_CRC[(crc & 0xf) as usize];
            crc = (crc >> 4) & 0x0fff;
            crc = crc ^ tmp ^ NIBBLE_CRC[(byte & 0xf) as usize];

            let tmp = NIBBLE_CRC[(crc & 0xf) as usize];
            crc = (crc >> 4) & 0x0fff;
            crc = crc ^ tmp ^ NIBBLE_CRC[((byte >> 4) & 0xf) as usize];
        }
        crc
    }

    #[test]
    fn test_byte_crc_matches_nibble_crc() {
        let sample: Vec<u8> = (0..1024).map(|i| ((i * 37 + 13) & 0xff) as u8).collect();
        assert_eq!(fit_crc16(&sample), nibble_crc16(&sample));
        assert_eq!(fit_crc16(b".FIT123456789"), nibble_crc16(b".FIT123456789"));
    }
}
