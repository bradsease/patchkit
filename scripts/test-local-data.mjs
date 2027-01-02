#!/usr/bin/env node
// Optional smoke test runner for local gitignored activity files placed in data/.
// Usage: npm run test:local-data

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  encodeActivityFile,
  parseActivityFile,
  parseFit,
  parseGpx,
  parseTcx,
} from '../src/formats/index.ts';
import { detectIssues } from '../src/engine/repairs.ts';
import { computePipeline } from '../src/engine/pipeline.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const dataDir = path.join(repoRoot, 'data');

const SUPPORTED_EXT = new Set(['.fit', '.gpx', '.tcx']);

function walk(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walk(full));
    } else if (SUPPORTED_EXT.has(path.extname(entry.name).toLowerCase())) {
      found.push(full);
    }
  }
  return found.sort();
}

if (!fs.existsSync(dataDir)) {
  console.log('No local data/ directory found (gitignored). Nothing to run.');
  process.exit(0);
}

const files = walk(dataDir);
if (files.length === 0) {
  console.log('No .fit, .gpx, or .tcx files found under data/.');
  process.exit(0);
}

let passed = 0;
let failed = 0;
const t0 = performance.now();

for (const filePath of files) {
  const rel = path.relative(repoRoot, filePath);
  const name = path.basename(filePath);
  try {
    const buf = fs.readFileSync(filePath);
    const act = parseActivityFile(buf, name, rel);
    const issues = detectIssues(act);
    const pipe = computePipeline({
      loadedFiles: [{ raw: act, issues }],
      selectedRepairIds: new Set(issues.map((i) => i.id)),
      disabledStreams: new Set(),
      activities: [
        {
          id: 'activity-1',
          slices: [
            { id: 's1', fileId: act.id, trimStart: 0, trimEnd: Infinity },
          ],
        },
      ],
      exportFormat: act.format,
    });

    const exportActivity = pipe.nonEmptyActivities[0]?.exportActivity;
    const enabledStreams = new Set(pipe.activeStreams);
    const enc = encodeActivityFile(exportActivity, act.format, {
      enabledStreams,
    });
    const rt =
      act.format === 'FIT'
        ? parseFit(enc.content, 'rt.fit', 'rt')
        : act.format === 'TCX'
          ? parseTcx(enc.content, 'rt.tcx', 'rt')
          : parseGpx(enc.content, 'rt.gpx', 'rt');

    if (rt.points.length !== exportActivity.points.length) {
      throw new Error(
        `Round-trip point mismatch: ${rt.points.length} !== ${exportActivity.points.length}`,
      );
    }
    passed++;
    console.log(
      `PASS ${rel} (${act.format}, ${act.points.length} pts, ${Math.round(act.totalDistance)}m, issues=${issues.length})`,
    );
  } catch (err) {
    failed++;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`FAIL ${rel}: ${msg}`);
  }
}

const ms = Math.round(performance.now() - t0);
console.log(
  `\nLocal data/ corpus: ${passed} passed, ${failed} failed (${files.length} total in ${ms} ms)`,
);
if (failed > 0) process.exit(1);
