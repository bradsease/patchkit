# Format Specifications

Local reference copies of the official TCX, GPX, and FIT specifications for Patch Kit development. Downloaded on 2027-01-01 (with tracking query parameters removed from source URLs).

## TCX — Training Center XML (`specs/tcx/`)

Maintained by Garmin. All three schemas parsed as well-formed XML with no external schema imports.

| File | Description | Source |
| --- | --- | --- |
| [TrainingCenterDatabasev2.xsd](tcx/TrainingCenterDatabasev2.xsd) | TCX v2 Core XML Schema (`http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2`) | https://www8.garmin.com/xmlschemas/TrainingCenterDatabasev2.xsd |
| [ActivityExtensionv2.xsd](tcx/ActivityExtensionv2.xsd) | Activity Extension v2 XML Schema (`http://www.garmin.com/xmlschemas/ActivityExtension/v2`) | https://www8.garmin.com/xmlschemas/ActivityExtensionv2.xsd |
| [ActivityExtensionv1.xsd](tcx/ActivityExtensionv1.xsd) | Activity Extension v1 XML Schema (`http://www.garmin.com/xmlschemas/ActivityExtension/v1`) | https://www8.garmin.com/xmlschemas/ActivityExtensionv1.xsd |

## GPX — GPS Exchange Format (`specs/gpx/`)

Maintained by TopoGrafix, with fitness extensions by Garmin. All four schemas parsed as well-formed XML with no external schema imports.

| File | Description | Source |
| --- | --- | --- |
| [gpx-1.1-spec.html](gpx/gpx-1.1-spec.html) | GPX 1.1 Schema Documentation (inline styles, no images) | https://www.topografix.com/GPX/1/1/ |
| [gpx-1.1.xsd](gpx/gpx-1.1.xsd) | GPX 1.1 XML Schema (`http://www.topografix.com/GPX/1/1`) | https://www.topografix.com/GPX/1/1/gpx.xsd |
| [gpx-1.0.xsd](gpx/gpx-1.0.xsd) | GPX 1.0 XML Schema (`http://www.topografix.com/GPX/1/0`) | https://www.topografix.com/GPX/1/0/gpx.xsd |
| [TrackPointExtensionv1.xsd](gpx/TrackPointExtensionv1.xsd) | Garmin TrackPoint Extension v1 (`http://www.garmin.com/xmlschemas/TrackPointExtension/v1`) | https://www8.garmin.com/xmlschemas/TrackPointExtensionv1.xsd |
| [TrackPointExtensionv2.xsd](gpx/TrackPointExtensionv2.xsd) | Garmin TrackPoint Extension v2 (`http://www.garmin.com/xmlschemas/TrackPointExtension/v2`) | https://www8.garmin.com/xmlschemas/TrackPointExtensionv2.xsd |

## FIT — Flexible and Interoperable Data Transfer (`specs/fit/`)

Maintained by Garmin.

> **Note on Garmin URLs:** The `developer.garmin.com/fit/*` pages are client-rendered Gatsby shells, so the underlying static article HTML files were fetched directly via each page's `page-data.json` manifest. Image paths in `protocol.html` were rewritten from `/fit/resources/` to `resources/` for offline viewing.
>
> Both `https://developer.garmin.com/fit/profile/` and `https://developer.garmin.com/fit/download/` returned HTTP 404. Garmin moved standalone FIT SDK downloads and tools to separate GitHub repositories (see [get-the-sdk.html](fit/get-the-sdk.html)), so `Profile.xlsx`, the validation/repair tools, and an official sample activity were downloaded from [`garmin/fit-sdk-tools`](https://github.com/garmin/fit-sdk-tools) release **`21.225.0`** (published 2026-12-29).

### Documentation

| File | Description | Source |
| --- | --- | --- |
| [protocol.html](fit/protocol.html) | FIT Protocol specification (binary encoding, data types, messages, CRCs) | https://developer.garmin.com/fit/protocol/ (article: `.../fit/articles/fit-protocol/fit_protocol.html`) |
| [resources/](fit/resources/) | 23 diagram PNGs (`fitprotocol_figure01.png`–`fitprotocol_figure23.png`) referenced by `protocol.html` | https://developer.garmin.com/fit/resources/ |
| [file-types.html](fit/file-types.html) | FIT file types overview | https://developer.garmin.com/fit/file-types/ (article: `.../fit/articles/file-types/file_types.html`) |
| [activity-file-type.html](fit/activity-file-type.html) | FIT Activity file specification | https://developer.garmin.com/fit/file-types/activity/ (article: `.../fit/articles/file-types/activity.html`) |
| [get-the-sdk.html](fit/get-the-sdk.html) | Current official index of language-specific FIT SDK repos and tools | https://developer.garmin.com/fit/get-the-sdk/ (article: `.../fit/articles/get-the-sdk/get_the_sdk.html`) |

### SDK Profile, Tools & Sample (`specs/fit/sdk/`)

From [`garmin/fit-sdk-tools` v21.225.0](https://github.com/garmin/fit-sdk-tools/releases/tag/21.225.0) and the repository's `main` branch.

| File | Description | Source |
| --- | --- | --- |
| [Profile.xlsx](fit/sdk/Profile.xlsx) | FIT Profile spreadsheet (`Types` and `Messages` sheets) | https://github.com/garmin/fit-sdk-tools/releases/download/21.225.0/Profile.xlsx |
| [FitCSVTool.jar](fit/sdk/FitCSVTool.jar) | Official Java CLI tool to decode/encode FIT ↔ CSV (requires JRE 8+) | https://github.com/garmin/fit-sdk-tools/releases/download/21.225.0/FitCSVTool.jar |
| [ActivityRepairTool.jar](fit/sdk/ActivityRepairTool.jar) | Official Java CLI tool for repairing FIT activity files (requires JRE 8+) | https://github.com/garmin/fit-sdk-tools/releases/download/21.225.0/ActivityRepairTool.jar |
| [LICENSE.txt](fit/sdk/LICENSE.txt) | FIT SDK Tools license | https://raw.githubusercontent.com/garmin/fit-sdk-tools/main/LICENSE.txt |
| [examples/Activity.fit](fit/sdk/examples/Activity.fit) | Official sample binary FIT activity (94,096 bytes) | https://github.com/garmin/fit-sdk-tools/blob/main/examples/Activity.fit |
| [examples/Activity.csv](fit/sdk/examples/Activity.csv) | Decoded CSV corresponding to `examples/Activity.fit` | https://raw.githubusercontent.com/garmin/fit-sdk-tools/main/examples/Activity.csv |

For language-specific reference implementations (not vendored here), Garmin publishes:
- JavaScript/TypeScript: [`garmin/fit-javascript-sdk`](https://github.com/garmin/fit-javascript-sdk) (`@garmin/fitsdk`)
- Python (decode only): [`garmin/fit-python-sdk`](https://github.com/garmin/fit-python-sdk) (`garmin-fit-sdk`)
- C, C++, C#, Java, Objective-C++, Swift: listed in [get-the-sdk.html](fit/get-the-sdk.html).
