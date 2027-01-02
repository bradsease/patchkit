# Patch Kit

Patch Kit is a browser-based editor for repairing, trimming, joining and converting FIT, GPX and TCX activity files. Files stay on your device. No account is required, and zero network requests are made while loading, processing, or exporting files.

## Run locally

Open [index.html](index.html) directly in a browser, or serve the repository root with any static HTTP server (for example `python3 -m http.server`).

## Workflow

1. **Files** — Add one or more `.fit`, `.gpx`, or `.tcx` recordings and check their distance, duration, health, and any gaps or timing conflicts between them.
2. **Repair** — Review and toggle plain-English fixes for GPS jumps, repeated trackpoints, and decimal values saved in whole-number fields.
3. **Trim & Join** — Adjust start and end cut positions on the distance scale or numeric inputs, preserve pauses between joined files, and choose which sensor streams to include.
4. **Export** — Choose `.fit`, `.tcx`, or `.gpx` (defaulting to the first input format), review any data loss warnings with confirmation before downloading, and download a spec-compliant file.

## Development

- Install development dependencies (requires Node.js 24+): `npm ci`
- Typecheck and rebuild the standalone browser bundle (`app.js` and `styles.css` from `src/`): `npm run build:js`
- Rebuild both the Rust/WASM parsers (`wasm-parsers/`) and browser bundle: `npm run build` (requires Rust with `wasm32-unknown-unknown` target)
- Rebuild only the Rust/WASM parsers: `npm run build:wasm`
- Run strict quality checks (typecheck, ESLint rejecting type/non-null/definite-assignment assertions, Prettier, rustfmt, and Clippy): `npm run typecheck && npm run lint && npm run format:check && cargo fmt --manifest-path wasm-parsers/Cargo.toml --check && cargo clippy --manifest-path wasm-parsers/Cargo.toml --all-targets -- -D warnings`
- Run the automated test suite: `npm test` (and `cargo test --manifest-path wasm-parsers/Cargo.toml` for Rust unit tests)
- Curated, attributed automated test fixtures (`FIT`, `GPX`, `TCX`): [tests/fixtures/ATTRIBUTION.md](tests/fixtures/ATTRIBUTION.md) (local private or large recordings can stay in the gitignored `data/` folder and be smoke-tested with `npm run test:local-data`)
- [Contour design study](design/minimal-motion-mockups.html#dir=contour&theme=light) · [Earlier studies](design/mockups.html)
- Product specification: [SPEC.md](SPEC.md) · Design specification: [DESIGN.md](DESIGN.md)
