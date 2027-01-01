// Patch Kit Rust/WASM activity file parsers (FIT, GPX, TCX).
// Zero external dependencies; exposes a minimal flat-memory C ABI for synchronous
// high-throughput invocation from both browsers and Node.js.

pub mod fit;
pub mod gpx;
pub mod model;
pub mod tcx;
pub mod time;
pub mod xml;

use model::POINT_STRIDE;
use std::cell::UnsafeCell;

struct ScratchBuffers {
    input: Vec<u8>,
    args: Vec<u8>,
    points: Vec<f64>,
    meta: Vec<u8>,
}

struct SyncCell<T>(UnsafeCell<T>);
// WASM linear memory is single-threaded.
unsafe impl<T> Sync for SyncCell<T> {}

static SCRATCH: SyncCell<ScratchBuffers> = SyncCell(UnsafeCell::new(ScratchBuffers {
    input: Vec::new(),
    args: Vec::new(),
    points: Vec::new(),
    meta: Vec::new(),
}));

#[inline]
fn with_scratch<R>(f: impl FnOnce(&mut ScratchBuffers) -> R) -> R {
    // SAFETY: WASM execution is single-threaded and calls are non-reentrant.
    let buf = unsafe { &mut *SCRATCH.0.get() };
    f(buf)
}

/// Ensure the reusable input byte buffer has at least `len` bytes and return its pointer.
#[no_mangle]
pub extern "C" fn alloc_input(len: usize) -> *mut u8 {
    with_scratch(|s| {
        if s.input.len() < len {
            s.input.resize(len, 0);
        }
        s.input.as_mut_ptr()
    })
}

/// Ensure the reusable argument buffer (for `filename` + `id` UTF-8 strings) has `len` bytes.
#[no_mangle]
pub extern "C" fn alloc_args(len: usize) -> *mut u8 {
    with_scratch(|s| {
        if s.args.len() < len {
            s.args.resize(len, 0);
        }
        s.args.as_mut_ptr()
    })
}

fn dispatch_parse(format: u32, input_len: usize, filename_len: usize, id_len: usize) -> i32 {
    with_scratch(|s| {
        let input_len = input_len.min(s.input.len());
        let args_len = (filename_len + id_len).min(s.args.len());
        let fn_end = filename_len.min(args_len);
        let filename = core::str::from_utf8(&s.args[..fn_end]).unwrap_or("activity");
        let id = core::str::from_utf8(&s.args[fn_end..args_len]).unwrap_or("act-1");

        let input = &s.input[..input_len];
        let res = match format {
            0 => fit::parse_fit(input, filename, id, &mut s.points, &mut s.meta),
            1 => gpx::parse_gpx(input, filename, id, &mut s.points, &mut s.meta),
            2 => tcx::parse_tcx(input, filename, id, &mut s.points, &mut s.meta),
            _ => Err("Unsupported parser format".to_string()),
        };

        match res {
            Ok(()) => 0,
            Err(msg) => {
                s.points.clear();
                s.meta.clear();
                s.meta.extend_from_slice(msg.as_bytes());
                1
            }
        }
    })
}

/// Parse FIT bytes written to `alloc_input`. Returns 0 on success, 1 on error.
#[no_mangle]
pub extern "C" fn parse_fit(input_len: usize, filename_len: usize, id_len: usize) -> i32 {
    dispatch_parse(0, input_len, filename_len, id_len)
}

/// Parse GPX UTF-8 bytes written to `alloc_input`. Returns 0 on success, 1 on error.
#[no_mangle]
pub extern "C" fn parse_gpx(input_len: usize, filename_len: usize, id_len: usize) -> i32 {
    dispatch_parse(1, input_len, filename_len, id_len)
}

/// Parse TCX UTF-8 bytes written to `alloc_input`. Returns 0 on success, 1 on error.
#[no_mangle]
pub extern "C" fn parse_tcx(input_len: usize, filename_len: usize, id_len: usize) -> i32 {
    dispatch_parse(2, input_len, filename_len, id_len)
}

/// Pointer to flat `f64` array of parsed points (`count * 11` elements).
#[no_mangle]
pub extern "C" fn get_points_ptr() -> *const f64 {
    with_scratch(|s| s.points.as_ptr())
}

/// Number of parsed trackpoints.
#[no_mangle]
pub extern "C" fn get_points_count() -> usize {
    with_scratch(|s| s.points.len() / POINT_STRIDE)
}

/// Pointer to UTF-8 JSON metadata (on success) or UTF-8 error message (on failure).
#[no_mangle]
pub extern "C" fn get_meta_ptr() -> *const u8 {
    with_scratch(|s| s.meta.as_ptr())
}

/// Byte length of metadata / error message buffer.
#[no_mangle]
pub extern "C" fn get_meta_len() -> usize {
    with_scratch(|s| s.meta.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_sdk_activity_fit() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../specs/fit/sdk/examples/Activity.fit"
        );
        let bytes = std::fs::read(path).expect("read Activity.fit");
        let mut pts = Vec::new();
        let mut meta = Vec::new();
        fit::parse_fit(&bytes, "Activity.fit", "sdk", &mut pts, &mut meta)
            .expect("parse Activity.fit");

        assert_eq!(pts.len() / POINT_STRIDE, 3601);
        assert_eq!(pts[model::IDX_HR], 126.0);
        assert_eq!(pts[model::IDX_CAD], 0.0);
        assert_eq!(pts[model::IDX_POWER], 150.0);
        assert_eq!(pts[model::IDX_ELE], 127.0);
        let last = 3600 * POINT_STRIDE;
        assert_eq!(pts[last + model::IDX_DIST], 3600.0);
        assert_eq!(pts[last + model::IDX_ELE], 97.0);
        assert_eq!(pts[last + model::IDX_HR], 126.0);

        let meta_str = std::str::from_utf8(&meta).unwrap();
        assert!(meta_str.contains("\"format\":\"FIT\""));
        assert!(meta_str.contains("\"durationMs\":3601000"));
    }

    #[test]
    fn test_parse_gpx_and_errors() {
        let gpx = br#"<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Test">
  <trk>
    <name>Morning &amp; Run</name>
    <type>running</type>
    <trkseg>
      <trkpt lat="37.7749" lon="-122.4194">
        <ele>20.5</ele>
        <time>2026-06-01T08:00:00Z</time>
        <extensions>
          <gpxtpx:TrackPointExtension>
            <gpxtpx:hr>142.5</gpxtpx:hr>
            <gpxtpx:cad>85</gpxtpx:cad>
          </gpxtpx:TrackPointExtension>
        </extensions>
      </trkpt>
      <trkpt lat="37.7759" lon="-122.4194">
        <ele>25</ele>
        <time>2026-06-01T08:01:00Z</time>
      </trkpt>
    </trkseg>
  </trk>
</gpx>"#;
        let mut pts = Vec::new();
        let mut meta = Vec::new();
        gpx::parse_gpx(gpx, "morning.gpx", "g1", &mut pts, &mut meta).expect("parse gpx");
        assert_eq!(pts.len() / POINT_STRIDE, 2);
        assert_eq!(pts[model::IDX_HR], 142.5);
        let meta_str = std::str::from_utf8(&meta).unwrap();
        assert!(meta_str.contains("\"name\":\"Morning & Run\""));
        assert!(meta_str.contains("\"sport\":\"Running\""));
        assert!(meta_str.contains("\"sampleValue\":\"142.5\""));

        // Broken XML error
        let err = gpx::parse_gpx(b"<gpx><trk><trkpt", "broken.gpx", "b", &mut pts, &mut meta)
            .unwrap_err();
        assert!(err.contains("Couldn't open broken.gpx"));
    }

    #[test]
    fn test_parse_tcx_indoor_and_floats() {
        let tcx = br#"<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase>
  <Activities>
    <Activity Sport="Biking">
      <Lap StartTime="2026-06-01T08:00:00Z">
        <TotalTimeSeconds>180</TotalTimeSeconds>
        <DistanceMeters>1500</DistanceMeters>
        <Calories>42.5</Calories>
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
        <Track>
          <Trackpoint>
            <Time>2026-06-01T08:00:00Z</Time>
            <DistanceMeters>0</DistanceMeters>
            <HeartRateBpm><Value>145.4</Value></HeartRateBpm>
          </Trackpoint>
          <Trackpoint>
            <Time>2026-06-01T08:03:00Z</Time>
            <DistanceMeters>1500</DistanceMeters>
            <HeartRateBpm><Value>152</Value></HeartRateBpm>
          </Trackpoint>
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>"#;
        let mut pts = Vec::new();
        let mut meta = Vec::new();
        tcx::parse_tcx(tcx, "indoor.tcx", "t1", &mut pts, &mut meta).expect("parse tcx");
        assert_eq!(pts.len() / POINT_STRIDE, 2);
        let meta_str = std::str::from_utf8(&meta).unwrap();
        assert!(meta_str.contains("\"hasGps\":false"));
        assert!(meta_str.contains("\"totalDistance\":1500"));
        assert!(meta_str.contains("\"sampleValue\":\"42.5\""));
        assert!(meta_str.contains("\"sampleValue\":\"145.4\""));
    }

    #[test]
    fn test_parse_all_attributed_fixtures() {
        let fixtures_dir =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures");
        let manifest = std::fs::read_to_string(fixtures_dir.join("manifest.json"))
            .expect("read tests/fixtures/manifest.json");

        // Parse fixture entries from manifest.json without adding external crate deps
        let mut pts = Vec::new();
        let mut meta = Vec::new();
        let mut checked = 0usize;
        let mut valid_count = 0usize;
        let mut error_count = 0usize;

        let fixtures_section = manifest
            .split("\"fixtures\"")
            .nth(1)
            .expect("manifest must contain fixtures array");

        for block in fixtures_section.split("\n    {") {
            let path_val = match block.split("\"path\": \"").nth(1) {
                Some(rest) => rest.split('"').next().unwrap_or(""),
                None => continue,
            };
            if !(path_val.starts_with("fit/")
                || path_val.starts_with("gpx/")
                || path_val.starts_with("tcx/"))
            {
                continue;
            }
            let status_val = block
                .split("\"status\": \"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .expect("fixture entry must contain expect.status");

            let full_path = fixtures_dir.join(path_val);
            let bytes = std::fs::read(&full_path)
                .unwrap_or_else(|e| panic!("failed to read {}: {}", full_path.display(), e));
            let filename = full_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(path_val);

            let res = if path_val.starts_with("fit/") {
                fit::parse_fit(&bytes, filename, path_val, &mut pts, &mut meta)
            } else if path_val.starts_with("gpx/") {
                gpx::parse_gpx(&bytes, filename, path_val, &mut pts, &mut meta)
            } else {
                tcx::parse_tcx(&bytes, filename, path_val, &mut pts, &mut meta)
            };

            checked += 1;
            if status_val == "valid" {
                res.unwrap_or_else(|e| {
                    panic!("expected {} to parse cleanly, got: {}", path_val, e)
                });
                let meta_str = std::str::from_utf8(&meta)
                    .unwrap_or_else(|e| panic!("{}: invalid UTF-8 meta JSON: {}", path_val, e));
                assert!(
                    meta_str.starts_with('{') && meta_str.ends_with('}'),
                    "{}: meta must be JSON object",
                    path_val
                );
                if let Some(expected_pts_str) = block
                    .split("\"points\": ")
                    .nth(1)
                    .and_then(|r| r.split([',', '\n', '}']).next())
                {
                    let expected_pts: usize = expected_pts_str.trim().parse().unwrap();
                    assert_eq!(
                        pts.len() / POINT_STRIDE,
                        expected_pts,
                        "{}: Rust parser point count mismatch",
                        path_val
                    );
                }
                if block.contains("\"salvageReasons\"") {
                    assert!(
                        meta_str.contains("\"salvage\":"),
                        "{}: expected salvage metadata in JSON",
                        path_val
                    );
                } else {
                    assert!(
                        !meta_str.contains("\"salvage\":"),
                        "{}: non-corrupt fixture must not trigger salvage mode",
                        path_val
                    );
                }
                valid_count += 1;
            } else {
                let err = res.expect_err(&format!("expected {} to return error", path_val));
                if let Some(needle) = block
                    .split("\"errorIncludes\": \"")
                    .nth(1)
                    .and_then(|r| r.split('"').next())
                {
                    assert!(
                        err.contains(needle),
                        "{}: expected error containing {:?}, got {:?}",
                        path_val,
                        needle,
                        err
                    );
                }
                error_count += 1;
            }
        }

        assert!(
            checked >= 60,
            "expected >=60 fixtures checked, got {}",
            checked
        );
        assert!(
            valid_count >= 55,
            "expected >=55 valid fixtures, got {}",
            valid_count
        );
        assert!(
            error_count >= 5,
            "expected >=5 error fixtures, got {}",
            error_count
        );
    }
}
