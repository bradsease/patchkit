// Fast ISO-8601 timestamp parsing, ASCII float parsing, and nonstandard float detection.

/// Check if a raw numeric byte slice from XML represents a non-integer decimal
/// where the format specification expects an integer (e.g. "142.5" or "42.0" or "1e2").
/// Matches `isNonStandardFloatText` in `src/model/activity.js`.
pub fn is_non_standard_float_text(raw: &[u8]) -> bool {
    let s = trim_ascii(raw);
    if s.is_empty() {
        return false;
    }

    // Valid integer: optional leading +/-, ASCII digits only
    let start = if s[0] == b'+' || s[0] == b'-' { 1 } else { 0 };
    if start < s.len() && s[start..].iter().all(|b| b.is_ascii_digit()) {
        return false;
    }

    // Must contain '.' or 'e'/'E' and parse as a finite float
    let has_float_marker = s.iter().any(|&b| b == b'.' || b == b'e' || b == b'E');
    if !has_float_marker {
        return false;
    }
    parse_finite_f64(s).is_some()
}

#[inline]
pub fn trim_ascii(bytes: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = bytes.len();
    while start < end && bytes[start].is_ascii_whitespace() {
        start += 1;
    }
    while end > start && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    &bytes[start..end]
}

#[inline]
pub fn parse_finite_f64(raw: &[u8]) -> Option<f64> {
    let s = trim_ascii(raw);
    if s.is_empty() {
        return None;
    }
    // Fast path for common decimal numbers without exponent: [-+]?\d+(\.\d+)?
    // Handles 99.9% of lat/lon/ele/hr/cad/dist values in GPX & TCX without str/UTF-8 overhead.
    if let Some(v) = parse_simple_decimal_fast(s) {
        return if v.is_finite() { Some(v) } else { None };
    }
    let text = core::str::from_utf8(s).ok()?;
    let n = text.parse::<f64>().ok()?;
    if n.is_finite() { Some(n) } else { None }
}

const POW10: [f64; 19] = [
    1.0,
    1e1,
    1e2,
    1e3,
    1e4,
    1e5,
    1e6,
    1e7,
    1e8,
    1e9,
    1e10,
    1e11,
    1e12,
    1e13,
    1e14,
    1e15,
    1e16,
    1e17,
    1e18,
];

/// Fast exact parser for simple ASCII decimals with <= 15 significant digits (fits exact in f64).
/// Falls back to Rust stdlib Eisel-Lemire `str::parse::<f64>` for anything else (exponents, >15 digits, etc.).
#[inline]
fn parse_simple_decimal_fast(s: &[u8]) -> Option<f64> {
    let len = s.len();
    let mut i = 0;
    let neg = if s[0] == b'-' {
        i = 1;
        true
    } else if s[0] == b'+' {
        i = 1;
        false
    } else {
        false
    };
    if i >= len {
        return None;
    }

    let mut mantissa: u64 = 0;
    let mut digits: usize = 0;
    let mut frac_digits: usize = 0;
    let mut seen_dot = false;
    let mut any_digit = false;

    while i < len {
        let b = s[i];
        if b.is_ascii_digit() {
            any_digit = true;
            if digits < 15 {
                let d = (b - b'0') as u64;
                if mantissa != 0 || d != 0 {
                    digits += 1;
                }
                mantissa = mantissa * 10 + d;
                if seen_dot {
                    frac_digits += 1;
                }
            } else {
                // Too many digits for simple fast path; let stdlib handle exact rounding
                return None;
            }
        } else if b == b'.' && !seen_dot {
            seen_dot = true;
        } else {
            return None;
        }
        i += 1;
    }

    if !any_digit || frac_digits >= POW10.len() {
        return None;
    }

    let mut val = mantissa as f64;
    if frac_digits > 0 {
        val /= POW10[frac_digits];
    }
    if neg {
        val = -val;
    }
    Some(val)
}

#[inline]
fn parse_2_digits(b: &[u8], off: usize) -> Option<i32> {
    let d0 = b.get(off)?.wrapping_sub(b'0');
    let d1 = b.get(off + 1)?.wrapping_sub(b'0');
    if d0 <= 9 && d1 <= 9 {
        Some((d0 as i32) * 10 + (d1 as i32))
    } else {
        None
    }
}

#[inline]
fn parse_4_digits(b: &[u8], off: usize) -> Option<i32> {
    let hi = parse_2_digits(b, off)?;
    let lo = parse_2_digits(b, off + 2)?;
    Some(hi * 100 + lo)
}

/// Howard Hinnant's civil-from-days inverse: days since 1970-01-01.
#[inline]
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400; // [0, 399]
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1; // [0, 365]
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy; // [0, 146096]
    era * 146_097 + doe - 719_468
}

/// Fast ISO-8601 timestamp parser returning Unix epoch milliseconds as f64.
/// Supports:
/// - `YYYY-MM-DDTHH:MM:SSZ`
/// - `YYYY-MM-DDTHH:MM:SS.sssZ` (1..9 fractional digits)
/// - `YYYY-MM-DDTHH:MM:SS+HH:MM` / `-HH:MM` / `+HHMM` / `-HHMM`
/// - Space separator `YYYY-MM-DD HH:MM:SS...`
/// - Date-only `YYYY-MM-DD` (interpreted as UTC midnight, matching JS `Date.parse`)
pub fn parse_iso_time(raw: &[u8]) -> Option<f64> {
    let s = trim_ascii(raw);
    if s.len() < 10 {
        return None;
    }

    let year = parse_4_digits(s, 0)? as i64;
    if s[4] != b'-' || s[7] != b'-' {
        return None;
    }
    let month = parse_2_digits(s, 5)? as i64;
    let day = parse_2_digits(s, 8)? as i64;

    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let days = days_from_civil(year, month, day);
    if s.len() == 10 {
        return Some((days * 86_400_000) as f64);
    }

    let sep = s[10];
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    if s.len() < 19 || s[13] != b':' || s[16] != b':' {
        return None;
    }

    let hour = parse_2_digits(s, 11)? as i64;
    let minute = parse_2_digits(s, 14)? as i64;
    let second = parse_2_digits(s, 17)? as i64;

    if hour > 24 || minute > 59 || second > 60 {
        return None;
    }

    let mut pos = 19;
    let mut millis: i64 = 0;

    // Optional fractional seconds (.sss...)
    if pos < s.len() && (s[pos] == b'.' || s[pos] == b',') {
        pos += 1;
        let frac_start = pos;
        let mut mul = 100i64;
        while pos < s.len() && s[pos].is_ascii_digit() {
            if mul > 0 {
                millis += ((s[pos] - b'0') as i64) * mul;
                mul /= 10;
            }
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }

    // Optional timezone suffix: Z / z / +HH:MM / -HH:MM / +HHMM / -HHMM
    let mut tz_offset_sec: i64 = 0;
    if pos < s.len() {
        match s[pos] {
            b'Z' | b'z' => {
                pos += 1;
                if pos != s.len() {
                    return None;
                }
            }
            b'+' | b'-' => {
                let sign = if s[pos] == b'+' { 1i64 } else { -1i64 };
                pos += 1;
                let tz_h = parse_2_digits(s, pos)? as i64;
                pos += 2;
                let tz_m = if pos < s.len() {
                    if s[pos] == b':' {
                        pos += 1;
                    }
                    let m = parse_2_digits(s, pos)? as i64;
                    pos += 2;
                    m
                } else {
                    0
                };
                if pos != s.len() || tz_h > 23 || tz_m > 59 {
                    return None;
                }
                tz_offset_sec = sign * (tz_h * 3600 + tz_m * 60);
            }
            _ => return None,
        }
    }

    let total_sec = days * 86_400 + hour * 3600 + minute * 60 + second - tz_offset_sec;
    Some((total_sec * 1000 + millis) as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_iso_time_parsing() {
        assert_eq!(parse_iso_time(b"1970-01-01T00:00:00Z"), Some(0.0));
        assert_eq!(
            parse_iso_time(b"2026-06-01T08:00:00Z"),
            Some(1780300800000.0)
        );
        assert_eq!(
            parse_iso_time(b"2026-06-01T08:00:00.5Z"),
            Some(1780300800500.0)
        );
        assert_eq!(
            parse_iso_time(b"2026-06-01T08:00:00.123456Z"),
            Some(1780300800123.0)
        );
        assert_eq!(
            parse_iso_time(b"2026-06-01T10:00:00+02:00"),
            Some(1780300800000.0)
        );
        assert_eq!(
            parse_iso_time(b"2026-06-01T03:00:00-05:00"),
            Some(1780300800000.0)
        );
        assert_eq!(parse_iso_time(b"not-a-date"), None);
    }

    #[test]
    fn test_non_standard_float() {
        assert!(!is_non_standard_float_text(b"142"));
        assert!(!is_non_standard_float_text(b"-5"));
        assert!(is_non_standard_float_text(b"142.5"));
        assert!(is_non_standard_float_text(b"42.0"));
        assert!(is_non_standard_float_text(b"1e2"));
        assert!(!is_non_standard_float_text(b"abc"));
        assert!(!is_non_standard_float_text(b""));
    }
}
