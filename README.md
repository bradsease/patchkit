# Patch Kit

Patch Kit is a browser-based editor for repairing, trimming, joining and converting FIT, GPX and TCX activity files. Files stay on your device. No account is required.

## Preview the design

Open [the interactive mockup](design/mockups.html) directly in a browser. It starts with **A · Field guide**, the selected design. Choose a scenario to explore a split recording, review repairs or see a warning before a conversion drops data.

The mockup simulates file processing and downloads. It needs no build step or external dependencies. The [original mockup](index.html) is available for reference.

## Planned workflow

1. **Files** — Add recordings and check their distance, duration, health and any gaps between them.
2. **Repair** — Fix GPS jumps, duplicate points and values that should be whole numbers.
3. **Trim & Join** — Adjust the start and end, then choose which data to keep.
4. **Export** — Review the output format and any data loss. Multiple recordings become one file on export, with pauses preserved.

See the [design document](DESIGN.md) for interface decisions and the [product spec](SPEC.md) for v1 requirements.
