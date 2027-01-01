# Trailhead

A lightweight, client-side web app concept for ingesting **`.fit`**, **`.gpx`**, and **`.tcx`** activity files to run simple repairs, conversions, trimming, and merging — all locally in the browser.

## Status

Early UI exploration. This repository currently contains only the initial interactive **guided pipeline mockup** (`index.html`) with working light and dark mode. File processing and exports are currently mocked.

## Preview

Open [`index.html`](index.html) directly in any browser (no build step or external dependencies required).

## Planned Features

- **Ingest:** Drag-and-drop `.fit`, `.gpx`, and `.tcx` files locally (no uploads)
- **Repair:** Detect and fix GPS teleport spikes, paused timestamp gaps, duplicate trackpoints, and noisy elevation
- **Trim & Privacy:** Crop start/end points and optionally trim a privacy zone around start/home
- **Merge:** Combine split activities with configurable gap handling
- **Convert & Export:** Save clean `.gpx`, `.tcx`, or `.fit` output while preserving supported sensor streams (HR, cadence, power, laps)
