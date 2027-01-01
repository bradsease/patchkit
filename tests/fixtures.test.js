import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
import { fitCrc16 } from '../src/formats/fit-constants.ts';
import { detectIssues } from '../src/engine/repairs.ts';
import { computePipeline } from '../src/engine/pipeline.ts';
import { childElements, firstChild, parseXmlRoot } from './xml-test-util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(__dirname, 'fixtures');
const manifestPath = path.join(fixturesDir, 'manifest.json');
const attributionPath = path.join(fixturesDir, 'ATTRIBUTION.md');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const attributionText = fs.readFileSync(attributionPath, 'utf8');

const ALLOWED_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'CC0-1.0',
]);

const EXPECTED_TCX_LAP_ORDER = [
  'TotalTimeSeconds',
  'DistanceMeters',
  'MaximumSpeed',
  'Calories',
  'AverageHeartRateBpm',
  'MaximumHeartRateBpm',
  'Intensity',
  'Cadence',
  'TriggerMethod',
  'Track',
];

function listFixtureFilesOnDisk() {
  const results = [];
  for (const sub of ['fit', 'gpx', 'tcx']) {
    const dir = path.join(fixturesDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      results.push(`${sub}/${entry}`);
    }
  }
  return results.sort();
}

function assertValidFitBinary(fitBytes, label) {
  assert.ok(
    fitBytes instanceof Uint8Array && fitBytes.length >= 16,
    `${label}: FIT output too short`,
  );
  assert.equal(fitBytes[0], 14, `${label}: FIT header size must be 14`);
  assert.equal(
    String.fromCharCode(fitBytes[8], fitBytes[9], fitBytes[10], fitBytes[11]),
    '.FIT',
    `${label}: missing .FIT signature`,
  );
  const view = new DataView(
    fitBytes.buffer,
    fitBytes.byteOffset,
    fitBytes.byteLength,
  );
  assert.equal(
    view.getUint16(12, true),
    fitCrc16(fitBytes, 0, 12),
    `${label}: FIT header CRC mismatch`,
  );
  assert.equal(
    view.getUint16(fitBytes.length - 2, true),
    fitCrc16(fitBytes, 0, fitBytes.length - 2),
    `${label}: FIT file CRC mismatch`,
  );
}

function assertValidTcxXml(tcxXml, label) {
  assert.ok(
    !tcxXml.includes('>NaN<') && !tcxXml.includes('Infinity'),
    `${label}: TCX contains NaN/Infinity`,
  );
  const root = parseXmlRoot(tcxXml);
  assert.equal(
    root.localName,
    'TrainingCenterDatabase',
    `${label}: TCX root must be TrainingCenterDatabase`,
  );
  const act = firstChild(firstChild(root, 'Activities'), 'Activity');
  assert.ok(
    ['Running', 'Biking', 'Other'].includes(act.getAttribute('Sport')),
    `${label}: TCX Sport attribute must be Running, Biking, or Other`,
  );
  const laps = childElements(act).filter((el) => el.localName === 'Lap');
  assert.ok(laps.length >= 1, `${label}: TCX must contain at least one Lap`);
  for (const lap of laps) {
    let lastPos = -1;
    for (const child of childElements(lap)) {
      const idx = EXPECTED_TCX_LAP_ORDER.indexOf(child.localName);
      assert.ok(
        idx >= 0,
        `${label}: unexpected TCX Lap child ${child.localName}`,
      );
      assert.ok(
        idx >= lastPos,
        `${label}: TCX Lap child out of XSD sequence order: ${child.localName}`,
      );
      lastPos = idx;
    }
  }
}

function assertValidGpxXml(gpxXml, label) {
  assert.ok(
    !gpxXml.includes('>NaN<') &&
      !gpxXml.includes('"NaN"') &&
      !gpxXml.includes('Infinity'),
    `${label}: GPX contains NaN/Infinity`,
  );
  const root = parseXmlRoot(gpxXml);
  assert.equal(root.localName, 'gpx', `${label}: GPX root must be gpx`);
  assert.equal(root.getAttribute('version'), '1.1', `${label}: GPX version`);
  assert.ok(root.getAttribute('creator'), `${label}: GPX creator required`);
}

test('every fixture has verified attribution, SHA-256 digest, and permissive license', () => {
  const onDisk = listFixtureFilesOnDisk();
  const inManifest = manifest.fixtures.map((f) => f.path).sort();
  assert.deepEqual(
    inManifest,
    onDisk,
    'Every fixture on disk must match manifest.json exactly',
  );
  assert.ok(
    manifest.fixtures.length >= 60,
    `Expected a wide variety of fixtures (>=60), found ${manifest.fixtures.length}`,
  );

  // Verify total committed size stays compact (<10 MB)
  let totalBytes = 0;

  for (const [repo, src] of Object.entries(manifest.sources)) {
    assert.ok(
      ALLOWED_LICENSES.has(src.license),
      `Source ${repo} uses unapproved license ${src.license}`,
    );
    assert.match(
      src.commit,
      /^[0-9a-f]{40}$/,
      `Source ${repo} must be pinned to a full 40-char commit SHA`,
    );
    assert.ok(
      src.copyright && src.copyright.length > 0,
      `${repo}: missing copyright`,
    );
    const licPath = path.join(fixturesDir, src.licenseFile);
    assert.ok(
      fs.existsSync(licPath) && fs.statSync(licPath).size > 100,
      `${repo}: license file missing or empty at ${src.licenseFile}`,
    );
    if (src.noticeFile) {
      const noticePath = path.join(fixturesDir, src.noticeFile);
      assert.ok(
        fs.existsSync(noticePath) && fs.statSync(noticePath).size > 10,
        `${repo}: notice file missing at ${src.noticeFile}`,
      );
    }
  }

  const seenPaths = new Set();
  for (const f of manifest.fixtures) {
    assert.ok(!seenPaths.has(f.path), `Duplicate manifest path ${f.path}`);
    seenPaths.add(f.path);

    const fullPath = path.join(fixturesDir, f.path);
    const buf = fs.readFileSync(fullPath);
    totalBytes += buf.length;
    assert.equal(buf.length, f.sizeBytes, `${f.path}: sizeBytes mismatch`);

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    assert.equal(sha256, f.sha256, `${f.path}: sha256 digest mismatch`);

    assert.ok(
      ALLOWED_LICENSES.has(f.license),
      `${f.path}: unapproved license ${f.license}`,
    );
    assert.ok(
      manifest.sources[f.source.repo],
      `${f.path}: source repo ${f.source.repo} not listed in manifest.sources`,
    );
    assert.equal(
      f.source.commit,
      manifest.sources[f.source.repo].commit,
      `${f.path}: commit mismatch with manifest.sources`,
    );
    assert.ok(
      f.source.url.startsWith(`https://github.com/${f.source.repo}/blob/`),
      `${f.path}: invalid upstream blob URL`,
    );
    assert.ok(
      fs.existsSync(path.join(fixturesDir, f.licenseFile)),
      `${f.path}: licenseFile missing`,
    );
    assert.ok(
      attributionText.includes(f.path),
      `${f.path}: missing from ATTRIBUTION.md`,
    );
  }

  assert.ok(
    totalBytes < 10 * 1024 * 1024,
    `Fixture corpus should stay compact (<10 MB), got ${totalBytes} bytes`,
  );
});

test('parses all valid fixtures accurately and rejects all corrupt/non-activity fixtures gracefully', () => {
  for (const f of manifest.fixtures) {
    const fullPath = path.join(fixturesDir, f.path);
    const buf = fs.readFileSync(fullPath);
    const name = path.basename(f.path);

    if (f.expect.status === 'error') {
      assert.throws(
        () => parseActivityFile(buf, name, f.path),
        (err) =>
          err instanceof Error && err.message.includes(f.expect.errorIncludes),
        `${f.path}: expected error containing "${f.expect.errorIncludes}"`,
      );
      continue;
    }

    const act = parseActivityFile(buf, name, f.path);
    assert.equal(act.format, f.format, `${f.path}: format`);
    assert.equal(act.points.length, f.expect.points, `${f.path}: points`);
    assert.equal(act.hasGps, f.expect.hasGps, `${f.path}: hasGps`);
    assert.equal(
      act.hasTimestamps,
      f.expect.hasTimestamps,
      `${f.path}: hasTimestamps`,
    );
    assert.equal(act.laps.length, f.expect.laps, `${f.path}: laps`);
    assert.equal(act.sport, f.expect.sport, `${f.path}: sport`);
    assert.deepEqual(
      act.availableStreams,
      f.expect.streams,
      `${f.path}: availableStreams`,
    );

    const issues = detectIssues(act);
    assert.deepEqual(
      issues.map((i) => i.type),
      f.expect.issues,
      `${f.path}: detected issue types`,
    );
  }
});

test('round-trips every valid fixture through the repair pipeline to FIT, TCX, and GPX with spec compliance', () => {
  const validFixtures = manifest.fixtures.filter(
    (f) => f.expect.status === 'valid',
  );

  for (const f of validFixtures) {
    const buf = fs.readFileSync(path.join(fixturesDir, f.path));
    const act = parseActivityFile(buf, path.basename(f.path), f.path);
    const issues = detectIssues(act);

    const pipe = computePipeline({
      loadedFiles: [{ raw: act, issues }],
      selectedRepairIds: new Set(issues.map((i) => i.id)),
      disabledStreams: new Set(),
      trimStart: 0,
      trimEnd: Infinity,
      exportFormat: act.format,
    });

    const enabledStreams = new Set(pipe.activeStreams);
    const expectedPts = pipe.exportActivity.points.length;

    // FIT round-trip
    const fitOut = encodeActivityFile(pipe.exportActivity, 'FIT', {
      enabledStreams,
    });
    assertValidFitBinary(fitOut.content, `${f.path} -> FIT`);
    const reparsedFit = parseFit(fitOut.content, 'rt.fit', 'rt-fit');
    assert.equal(
      reparsedFit.points.length,
      expectedPts,
      `${f.path}: FIT round-trip point count`,
    );

    // TCX round-trip
    const tcxOut = encodeActivityFile(pipe.exportActivity, 'TCX', {
      enabledStreams,
    });
    assertValidTcxXml(tcxOut.content, `${f.path} -> TCX`);
    const reparsedTcx = parseTcx(tcxOut.content, 'rt.tcx', 'rt-tcx');
    assert.equal(
      reparsedTcx.points.length,
      expectedPts,
      `${f.path}: TCX round-trip point count`,
    );

    // GPX round-trip
    const gpxOut = encodeActivityFile(pipe.exportActivity, 'GPX', {
      enabledStreams,
    });
    assertValidGpxXml(gpxOut.content, `${f.path} -> GPX`);
    const reparsedGpx = parseGpx(gpxOut.content, 'rt.gpx', 'rt-gpx');
    assert.equal(
      reparsedGpx.points.length,
      expectedPts,
      `${f.path}: GPX round-trip point count`,
    );
  }
});

test('real-world repair fixtures toggle float, GPS jump, and duplicate fixes accurately', () => {
  // 1. Real-world MapMyRide TCX decimal calories (457.99999973619197 -> 458)
  const mmrBuf = fs.readFileSync(
    path.join(fixturesDir, 'tcx/mapmyride-biking.tcx'),
  );
  const mmrAct = parseActivityFile(mmrBuf, 'mapmyride-biking.tcx', 'mmr');
  const mmrIssues = detectIssues(mmrAct);
  assert.deepEqual(
    mmrIssues.map((i) => i.type),
    ['number'],
  );

  const mmrOff = computePipeline({
    loadedFiles: [{ raw: mmrAct, issues: mmrIssues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  const mmrOffOut = encodeActivityFile(mmrOff.exportActivity, 'TCX', {
    enabledStreams: new Set(mmrOff.activeStreams),
    keepUnrepairedFloats: mmrOff.hasUnrepairedFloats,
  });
  assert.ok(
    mmrOffOut.content.includes('<Calories>457.99999973619197</Calories>'),
  );

  const mmrOn = computePipeline({
    loadedFiles: [{ raw: mmrAct, issues: mmrIssues }],
    selectedRepairIds: new Set(mmrIssues.map((i) => i.id)),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  const mmrOnOut = encodeActivityFile(mmrOn.exportActivity, 'TCX', {
    enabledStreams: new Set(mmrOn.activeStreams),
    keepUnrepairedFloats: mmrOn.hasUnrepairedFloats,
  });
  assert.ok(mmrOnOut.content.includes('<Calories>458</Calories>'));
  const mmrReparsed = parseTcx(mmrOnOut.content, 'fixed.tcx', 'mmr-fixed');
  assert.equal(detectIssues(mmrReparsed).length, 0);

  // 2. Real-world TCX with GPS jump spike + duplicate points (dead-end.tcx)
  const deadBuf = fs.readFileSync(path.join(fixturesDir, 'tcx/dead-end.tcx'));
  const deadAct = parseActivityFile(deadBuf, 'dead-end.tcx', 'dead');
  const deadIssues = detectIssues(deadAct);
  assert.deepEqual(
    deadIssues.map((i) => i.type),
    ['jump', 'repeat'],
  );
  const deadFixed = computePipeline({
    loadedFiles: [{ raw: deadAct, issues: deadIssues }],
    selectedRepairIds: new Set(deadIssues.map((i) => i.id)),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.ok(
    deadFixed.keptPoints.length < deadAct.points.length,
    'Repairs should remove spike and duplicate points',
  );
  assert.ok(
    deadFixed.totalDistance < deadAct.totalDistance,
    'Removing GPS jump should reduce total distance',
  );

  // 3. Real-world Garmin Edge 500 FIT with duplicate points
  const edgeBuf = fs.readFileSync(
    path.join(fixturesDir, 'fit/garmin-edge-500-cycling.fit'),
  );
  const edgeAct = parseActivityFile(
    edgeBuf,
    'garmin-edge-500-cycling.fit',
    'e500',
  );
  const edgeIssues = detectIssues(edgeAct);
  assert.deepEqual(
    edgeIssues.map((i) => i.type),
    ['repeat'],
  );
  const edgeFixed = computePipeline({
    loadedFiles: [{ raw: edgeAct, issues: edgeIssues }],
    selectedRepairIds: new Set(edgeIssues.map((i) => i.id)),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(edgeFixed.keptPoints.length, edgeAct.points.length - 15);
  const edgeOut = encodeActivityFile(edgeFixed.exportActivity, 'FIT', {
    enabledStreams: new Set(edgeFixed.activeStreams),
  });
  const edgeReparsed = parseFit(edgeOut.content, 'fixed.fit', 'e500-fixed');
  assert.equal(
    detectIssues(edgeReparsed).filter((i) => i.type === 'repeat').length,
    0,
  );

  // 4. Real-world FIT with all-zero HR stream (null-compressed-speed-dist.fit)
  const zeroHrBuf = fs.readFileSync(
    path.join(fixturesDir, 'fit/null-compressed-speed-dist.fit'),
  );
  const zeroHrAct = parseActivityFile(
    zeroHrBuf,
    'null-compressed-speed-dist.fit',
    'zhr',
  );
  assert.ok(zeroHrAct.availableStreams.includes('heart'));
  const zeroHrIssues = detectIssues(zeroHrAct);
  assert.deepEqual(
    zeroHrIssues.map((i) => i.type),
    ['heart'],
  );
  assert.equal(zeroHrIssues[0].allInvalid, true);
  assert.equal(zeroHrIssues[0].invalidCount, 1808);

  // Toggle OFF -> raw 0 bpm values and heart stream preserved
  const zeroHrOff = computePipeline({
    loadedFiles: [{ raw: zeroHrAct, issues: zeroHrIssues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.ok(zeroHrOff.availableStreams.includes('heart'));
  assert.ok(zeroHrOff.keptPoints.every((p) => p.hr === 0));
  const zeroHrOffFit = parseFit(
    encodeActivityFile(zeroHrOff.exportActivity, 'FIT', {
      enabledStreams: new Set(zeroHrOff.activeStreams),
    }).content,
    'off.fit',
    'zhr-off',
  );
  assert.ok(zeroHrOffFit.availableStreams.includes('heart'));
  assert.ok(zeroHrOffFit.points.every((p) => p.hr === 0));

  // Toggle ON -> trackpoints preserved, HR cleared, availableStreams drops heart across FIT, TCX, GPX
  const zeroHrOn = computePipeline({
    loadedFiles: [{ raw: zeroHrAct, issues: zeroHrIssues }],
    selectedRepairIds: new Set([zeroHrIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(zeroHrOn.keptPoints.length, 1808);
  assert.ok(zeroHrOn.keptPoints.every((p) => p.hr === null));
  assert.ok(!zeroHrOn.availableStreams.includes('heart'));
  assert.ok(!zeroHrOn.activeStreams.includes('heart'));

  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(zeroHrOn.exportActivity, fmt, {
      enabledStreams: new Set(zeroHrOn.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'fixed.fit', 'zhr-fit')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'fixed.tcx', 'zhr-tcx')
          : parseGpx(out.content, 'fixed.gpx', 'zhr-gpx');
    assert.equal(rt.points.length, 1808, `${fmt}: preserves all trackpoints`);
    assert.ok(
      rt.points.every((p) => p.hr === null),
      `${fmt}: omits all zero HR values`,
    );
    assert.ok(
      !rt.availableStreams.includes('heart'),
      `${fmt}: drops empty heart stream`,
    );
    assert.equal(detectIssues(rt).length, 0, `${fmt}: zero issues after fix`);
  }
});

test('cross-format paired 5K activity agrees across GPX and TCX, and real files merge and trim cleanly', () => {
  // Paired real-world 5K track run in both GPX and TCX
  const gpx5k = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'gpx/dav-track-5k.gpx')),
    'dav-track-5k.gpx',
    'g5k',
  );
  const tcx5k = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'tcx/dav-track-5k.tcx')),
    'dav-track-5k.tcx',
    't5k',
  );
  assert.equal(gpx5k.points.length, tcx5k.points.length);
  assert.ok(
    Math.abs(gpx5k.totalDistance - tcx5k.totalDistance) < 50,
    `Paired GPX (${gpx5k.totalDistance}m) and TCX (${tcx5k.totalDistance}m) distances should closely match`,
  );

  // Paired 601-point running activity in both FIT and TCX (avlisodraude/stride)
  const strideFit = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'fit/stride-sample-run.fit')),
    'stride-sample-run.fit',
    'sfit',
  );
  const strideTcx = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'tcx/stride-sample-run.tcx')),
    'stride-sample-run.tcx',
    'stcx',
  );
  assert.equal(strideFit.points.length, strideTcx.points.length);
  assert.ok(
    Math.abs(strideFit.totalDistance - strideTcx.totalDistance) < 50,
    `Paired FIT (${strideFit.totalDistance}m) and TCX (${strideTcx.totalDistance}m) distances should closely match`,
  );

  // Merge two real multi-vendor FIT files (Garmin Fenix 2 run + Wahoo ELEMNT ride) with trimming + stream disable
  const f1 = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'fit/garmin-fenix-2-run.fit')),
    'garmin-fenix-2-run.fit',
    'm1',
  );
  const f2 = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'fit/garmin-fenix-5-run.fit')),
    'garmin-fenix-5-run.fit',
    'm2',
  );
  const merged = computePipeline({
    loadedFiles: [
      { raw: f1, issues: detectIssues(f1) },
      { raw: f2, issues: detectIssues(f2) },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(['heart']),
    trimStart: 500,
    trimEnd: 8500,
    exportFormat: 'FIT',
  });
  assert.ok(!merged.activeStreams.includes('heart'));
  assert.equal(merged.keptDistance, 8000);

  const fitOut = encodeActivityFile(merged.exportActivity, 'FIT', {
    enabledStreams: new Set(merged.activeStreams),
  });
  assertValidFitBinary(fitOut.content, 'merged-real-fit');
  const reparsed = parseFit(fitOut.content, 'merged.fit', 'merged-rt');
  assert.ok(!reparsed.availableStreams.includes('heart'));
  assert.ok(reparsed.points.length > 0);
});
