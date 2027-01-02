# Patch Kit Spec

## 1. Purpose & Constraints

Patch Kit is a lightweight, client-side web app for cleaning up, trimming, merging, and converting **`.fit`**, **`.gpx`**, and **`.tcx`** activity files directly in the browser.

### Constraints

- All file reading, inspection, repair, trimming, merging, and export happen locally in the browser.
- User files are never uploaded to a server.
- No account or login is required.
- Output files must be compliant with the official specifications for their format (`.fit`, `.gpx`, `.tcx`).

### Out of Scope (v1)

- Cloud storage, sharing links, or direct platform uploads (OAuth/API sync).
- Manual editing of individual trackpoints.
- Route map visualization, interactive basemap tiles, or turn-by-turn route planning.
- Editing unrelated activity metadata (such as gear, notes, or social details).
- Preloaded/built-in example activity files.
- Reordering individual files in the queue.

## 2. Core Workflow

The app guides users through four steps: **Files → Repair → Trim & Join → Export**.

### 1. Files (Ingest)

- The app starts empty with no built-in example files.
- Users can add one or more `.fit`, `.gpx`, or `.tcx` files via drag-and-drop or a file picker.
- After loading, each file displays its filename, format, total distance, duration, and health status (ready or number of issues found).
- A combined summary shows the file count and total distance.
- Patch Kit shows the time gap between consecutive loaded files; when **2 or more files** are loaded, they are merged into a single activity on export (not automatically on upload).
- Users can remove individual files from the queue, though files cannot be reordered.
- Unsupported file types or unreadable files are rejected with a clear, plain-English error without discarding already loaded files.

### 2. Repair (Automatic Health Check)

- Patch Kit inspects loaded files and lists detected issues in plain English, explaining what was found and why it matters.
- Supported repair types:
  - **Nonstandard float fields that should be integers** — values encoded as floating-point numbers where the format specification expects integers.
  - **GPS jump spikes** — sudden unrealistic location jumps caused by poor signal.
  - **Duplicate trackpoints** — redundant consecutive points.
  - **Invalid heart rate readings** — sensor dropouts (`0 bpm` or `< 30 bpm`) and impossible spikes (`> 250 bpm`).
  - **Elevation spikes and cold-start altitude glitches** — short vertical excursions from the local elevation trend and unstable leading/trailing altimeter settling bursts.
  - **Damaged or truncated FIT files** — salvages complete, structurally valid activity records from FIT files with bad checksums, early EOF, or corrupt chained headers and rebuilds a clean, spec-compliant file on export (always applied).
- Users can toggle each repair on or off individually, or apply all detected fixes at once.
- The repair summary, file status badges, trim summary, and export summary update immediately to reflect the active selection.
- When no issues are detected, the user sees a clear confirmation that the file is ready for export.

### 3. Trim & Join

- Patch Kit does **not** visualize the route on a map.
- Users build one or more **output activities**, where each activity can pull in one or more sections from any loaded input file and independently adjust **start** and **end** trim controls with live distance readouts.
- Users cannot collapse any trimmed section past a usable minimum length.
- Overlapping files pulled into the same activity highlight the overlap span and offer quick handoff snaps (trim first, trim second, or meet at midpoint) in addition to independent manual trimming.
- A single input file can be pulled into multiple output activities (to split one recording into multiple exported files) or pulled multiple times into the same activity (to cut out an unwanted middle section while preserving the pause).
- Users can toggle individual portions/streams of data on or off (for example, heart rate, cadence, power, or elevation) to control what is included in the exported file(s).

### 4. Export

- Users can choose one output format:
  - **`.gpx`** — broadest compatibility across mapping and activity apps.
  - **`.tcx`** — preserves heart rate, cadence, calories, and lap splits.
  - **`.fit`** — compact Garmin-native format preserving full supported sensor data (including power, heart rate, cadence, and laps).
- The default output format matches the **first loaded input file's format**.
- Output filenames are generated automatically by default; users can edit each activity's base name inline on the Export step while preserving the selected format extension (`.fit`, `.gpx`, `.tcx`) automatically. Invalid filename characters are sanitized, empty or all-invalid edits revert to the previous name, colliding filenames in multi-activity `.zip` exports are deduplicated automatically, and the `.zip` archive filename remains automatic.
- Before downloading, the user sees the output filename(s), approximate file size, and count of applied fixes.
- When **1 output activity** is configured, downloading saves that single file directly; when **2 or more output activities** are configured, **Download all (.zip)** bundles all exported files into a client-side `.zip` archive (with individual per-activity download buttons also available).
- If exporting to the chosen format would drop data present in the input (and still enabled for export), Patch Kit displays a clear warning explaining what will be lost before download.
- Downloaded files reflect every currently selected repair, per-section trim, data-stream toggle, join, and split.
- Supported sensor streams (heart rate, cadence, power, calories, laps) are preserved whenever enabled and supported by the target format.
- A **Start over** action resets the workflow back to the initial empty **Files** step so users can begin a new session with fresh files.

## 3. UI & Experience Expectations

- Supports **light and dark mode** with a clear toggle.
- Supports both **metric (`km`/`m`)** and **imperial (`mi`/`ft`)** units.
- Presents all issue descriptions, actions, and errors in plain English rather than raw format jargon.
- Clearly communicates that processing runs locally (no uploads).
- Usable on both desktop and mobile viewports.
- Core controls are keyboard-accessible and visually distinguishable in both themes.
- Provides quick, non-blocking confirmation feedback after key actions (e.g., adding files, applying all fixes, preparing a download).

## 4. Edge Cases

- **Corrupt, truncated, or empty files:** Salvage complete records from damaged or truncated FIT activity files when possible; otherwise fail gracefully with a readable message and keep the app usable and existing files intact.
- **Indoor or no-GPS activities:** Load and export without crashing, clearly indicating that no GPS/location data is present.
- **Missing sensor or elevation data:** Skip inapplicable repairs/toggles and omit absent streams cleanly on export.
- **Missing timestamps:** Allow basic viewing, trimming, and export where supported, or explain clearly why time-based behavior is unavailable.
- **Out-of-order or overlapping files on merge:** Handle predictably without producing invalid timestamps; inform the user if files overlap or have unexpected order.
- **Large files:** Stay responsive and give feedback while processing rather than freezing silently.
- **Lossy format conversions:** Require confirmation before downloading when the target format cannot preserve data present in the input (e.g., dropping power data or laps).

## 5. Done When (v1)

- [ ] The app starts empty and lets a user drop real `.fit`, `.gpx`, and `.tcx` files to see accurate filename, format, distance, and duration summaries.
- [ ] Each supported issue type (nonstandard float fields that should be integers, GPS jump spikes, duplicate trackpoints, invalid heart rate readings, elevation spikes, damaged/truncated FIT salvage) can be detected, toggled on/off (or always applied for FIT salvage), and reflected in the exported file.
- [ ] Start/end trimming removes the expected portions from the exported file and updates the kept distance.
- [ ] Users can toggle individual data streams (e.g., heart rate) on or off and see the choice reflected in the exported file.
- [ ] Users can remove individual files from the queue before exporting.
- [ ] When 2 or more files are loaded, exporting merges them into a single spec-compliant downloadable file (not automatically on upload) while preserving paused gaps between them.
- [ ] Default export format matches the first loaded input file, generates default filenames that can be edited inline (preserving the format extension), and preserves all enabled sensor streams supported by the target format.
- [ ] Lossy format conversions display a confirmation step explaining what data will be dropped before download.
- [ ] Users can switch between metric (`km`/`m`) and imperial (`mi`/`ft`) units.
- [ ] Output `.fit`, `.gpx`, and `.tcx` files comply with their respective format specifications.
- [ ] Invalid or unsupported files display clear error messages without breaking the session.
- [ ] Zero network requests are made while loading, processing, or exporting files.
- [ ] The workflow works cleanly in both light and dark mode on desktop and mobile widths.
