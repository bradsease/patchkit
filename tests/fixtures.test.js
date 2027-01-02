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
import { runSinglePipeline } from './pipeline-test-util.js';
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

    if (f.expect.salvageReasons) {
      assert.ok(act.salvage, `${f.path}: expected salvage metadata`);
      assert.deepEqual(
        act.salvage.reasons,
        f.expect.salvageReasons,
        `${f.path}: salvage reasons`,
      );
      assert.equal(
        act.salvage.recoveredPoints,
        f.expect.points,
        `${f.path}: salvage recoveredPoints`,
      );
    } else {
      assert.equal(
        act.salvage,
        undefined,
        `${f.path}: non-corrupt fixture must not trigger salvage`,
      );
    }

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

    const pipe = runSinglePipeline({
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
    assert.equal(
      reparsedFit.salvage,
      undefined,
      `${f.path}: re-exported FIT must parse strictly without salvage`,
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

  const mmrOff = runSinglePipeline({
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

  const mmrOn = runSinglePipeline({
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
  const deadFixed = runSinglePipeline({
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
  const edgeFixed = runSinglePipeline({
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
  const zeroHrOff = runSinglePipeline({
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
  const zeroHrOn = runSinglePipeline({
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

  // 5. Real-world FIT with early 3-point elevation spike (garmin-fenix-2-run.fit: 55 -> 142.4 -> 56 m)
  const fenix2Buf = fs.readFileSync(
    path.join(fixturesDir, 'fit/garmin-fenix-2-run.fit'),
  );
  const fenix2Act = parseActivityFile(
    fenix2Buf,
    'garmin-fenix-2-run.fit',
    'f2-ele',
  );
  const fenix2Issues = detectIssues(fenix2Act);
  assert.deepEqual(
    fenix2Issues.map((i) => i.type),
    ['elevation'],
  );
  assert.equal(fenix2Issues[0].spikeCount, 1);
  assert.equal(fenix2Issues[0].pointCount, 3);
  assert.match(fenix2Issues[0].describe(false), /86 m of fake elevation gain/);
  assert.match(fenix2Issues[0].describe(true), /283 ft of fake elevation gain/);

  // Toggle OFF -> preserves raw 142.4 m spike
  const fenix2Off = runSinglePipeline({
    loadedFiles: [{ raw: fenix2Act, issues: fenix2Issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(fenix2Off.keptPoints[1].ele, fenix2Act.points[1].ele);
  assert.ok(Math.abs(fenix2Off.keptPoints[1].ele - 142.4) < 0.01);
  assert.ok(fenix2Off.elevationProfile.maxEle >= 142);

  // Toggle ON -> smoothly interpolates indices 1..3 while keeping all 2809 points & sensors
  const fenix2On = runSinglePipeline({
    loadedFiles: [{ raw: fenix2Act, issues: fenix2Issues }],
    selectedRepairIds: new Set([fenix2Issues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(fenix2On.keptPoints.length, 2809);
  assert.ok(
    fenix2On.keptPoints[1].ele > 55 && fenix2On.keptPoints[1].ele < 56,
    `Expected interpolated ele in (55, 56), got ${fenix2On.keptPoints[1].ele}`,
  );
  assert.ok(fenix2On.keptPoints[2].ele > 55 && fenix2On.keptPoints[2].ele < 56);
  assert.ok(fenix2On.keptPoints[3].ele > 55 && fenix2On.keptPoints[3].ele < 56);
  assert.equal(fenix2On.keptPoints[1].lat, fenix2Act.points[1].lat);
  assert.equal(fenix2On.keptPoints[1].lon, fenix2Act.points[1].lon);
  assert.equal(fenix2On.keptPoints[1].time, fenix2Act.points[1].time);
  assert.equal(fenix2On.keptPoints[1].hr, fenix2Act.points[1].hr);
  assert.ok(
    fenix2On.elevationProfile.maxEle < fenix2Off.elevationProfile.maxEle,
    'Elevation profile maxEle should drop when spike is repaired',
  );

  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(fenix2On.exportActivity, fmt, {
      enabledStreams: new Set(fenix2On.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'fixed.fit', 'f2-fit')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'fixed.tcx', 'f2-tcx')
          : parseGpx(out.content, 'fixed.gpx', 'f2-gpx');
    assert.equal(rt.points.length, 2809, `${fmt}: preserves all trackpoints`);
    assert.ok(
      rt.points[1].ele > 54.9 && rt.points[1].ele < 56.1,
      `${fmt}: repaired elevation persists`,
    );
    assert.equal(detectIssues(rt).length, 0, `${fmt}: zero issues after fix`);
  }

  // 6. Real-world TCX with leading cold-start altitude lock-in (cross-country-skiing.tcx: 1257.6 -> 2250.6 m)
  const skiBuf = fs.readFileSync(
    path.join(fixturesDir, 'tcx/cross-country-skiing.tcx'),
  );
  const skiAct = parseActivityFile(skiBuf, 'cross-country-skiing.tcx', 'ski');
  const skiIssues = detectIssues(skiAct);
  assert.deepEqual(
    skiIssues.map((i) => i.type),
    ['elevation'],
  );
  assert.equal(skiIssues[0].spikeCount, 1);
  assert.equal(skiIssues[0].pointCount, 7);
  assert.match(skiIssues[0].describe(false), /993 m of fake elevation gain/);
  assert.match(skiIssues[0].describe(true), /3258 ft of fake elevation gain/);

  // Toggle OFF -> preserves raw 1257.6 m cold-start
  const skiOff = runSinglePipeline({
    loadedFiles: [{ raw: skiAct, issues: skiIssues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.equal(skiOff.keptPoints[0].ele, skiAct.points[0].ele);
  assert.ok(Math.abs(skiOff.keptPoints[0].ele - 1257.6) < 0.01);
  assert.ok(skiOff.elevationProfile.minEle < 1300);

  // Toggle ON -> flattens indices 0..6 to 2250.6 m while keeping all 486 trackpoints & sensors
  const skiOn = runSinglePipeline({
    loadedFiles: [{ raw: skiAct, issues: skiIssues }],
    selectedRepairIds: new Set([skiIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.equal(skiOn.keptPoints.length, 486);
  for (let i = 0; i < 7; i++) {
    assert.equal(skiOn.keptPoints[i].ele, 2250.6);
    assert.equal(skiOn.keptPoints[i].lat, skiAct.points[i].lat);
    assert.equal(skiOn.keptPoints[i].lon, skiAct.points[i].lon);
    assert.equal(skiOn.keptPoints[i].time, skiAct.points[i].time);
    assert.equal(skiOn.keptPoints[i].hr, skiAct.points[i].hr);
  }
  assert.ok(skiOn.elevationProfile.minEle > 2200);

  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(skiOn.exportActivity, fmt, {
      enabledStreams: new Set(skiOn.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'fixed.fit', 'ski-fit')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'fixed.tcx', 'ski-tcx')
          : parseGpx(out.content, 'fixed.gpx', 'ski-gpx');
    assert.equal(rt.points.length, 486, `${fmt}: preserves all trackpoints`);
    assert.ok(
      Math.abs(rt.points[0].ele - 2250.6) <= 0.2,
      `${fmt}: flattened cold-start altitude persists`,
    );
    assert.equal(detectIssues(rt).length, 0, `${fmt}: zero issues after fix`);
  }

  // 7. Real-world sparse alpine route (outdooractive-export.gpx, Kilimanjaro) & non-advancing
  // timestamps alpine hike (pre-1970-timestamps.gpx, Mojstrovka) must NOT trigger elevation false positives
  const kiliAct = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'gpx/outdooractive-export.gpx')),
    'outdooractive-export.gpx',
    'kili',
  );
  assert.equal(
    detectIssues(kiliAct).filter((i) => i.type === 'elevation').length,
    0,
    'Kilimanjaro sparse waypoints should not trigger elevation spike false positives',
  );

  const pre1970Act = parseActivityFile(
    fs.readFileSync(path.join(fixturesDir, 'gpx/pre-1970-timestamps.gpx')),
    'pre-1970-timestamps.gpx',
    'pre1970',
  );
  assert.equal(
    detectIssues(pre1970Act).filter((i) => i.type === 'elevation').length,
    0,
    'Identical pre-1970 timestamps should not trigger vertical speed false positives',
  );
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
    activities: [
      {
        id: 'activity-1',
        slices: [
          { id: 's1', fileId: 'm1', trimStart: 500, trimEnd: 8500 },
          { id: 's2', fileId: 'm2', trimStart: 0, trimEnd: f2.totalDistance },
        ],
      },
    ],
    exportFormat: 'FIT',
  });
  assert.ok(!merged.activeStreams.includes('heart'));
  assert.equal(merged.keptDistance, 8000 + f2.totalDistance);

  const fitOut = encodeActivityFile(
    merged.nonEmptyActivities[0].exportActivity,
    'FIT',
    {
      enabledStreams: new Set(merged.activeStreams),
    },
  );
  assertValidFitBinary(fitOut.content, 'merged-real-fit');
  const reparsed = parseFit(fitOut.content, 'merged.fit', 'merged-rt');
  assert.ok(!reparsed.availableStreams.includes('heart'));
  assert.ok(reparsed.points.length > 0);
});

test('salvages damaged and truncated FIT fixtures, exports spec-compliant files, and still rejects non-activity FIT files', () => {
  const salvageFixtures = [
    {
      rel: 'fit/corrupt-file-crc.fit',
      expectedPoints: 14,
      reasons: ['bad-file-crc'],
      descMatch: /Recovered 14 points from a file that had a bad checksum/,
    },
    {
      rel: 'fit/corrupt-unexpected-eof.fit',
      expectedPoints: 14,
      reasons: ['unexpected-eof'],
      descMatch: /Recovered 14 points before this file ended early/,
    },
    {
      rel: 'fit/corrupt-chained-crc.fit',
      expectedPoints: 28,
      reasons: ['bad-file-crc'],
      descMatch: /Recovered 28 points from a file that had a bad checksum/,
    },
    {
      rel: 'fit/corrupt-chained-header.fit',
      expectedPoints: 14,
      reasons: ['corrupt-chained-header'],
      descMatch:
        /Recovered 14 points before this file had a damaged chained section/,
    },
    {
      rel: 'fit/corrupt-chained-nodata.fit',
      expectedPoints: 14,
      reasons: ['unexpected-eof'],
      descMatch: /Recovered 14 points before this file ended early/,
    },
    {
      rel: 'fit/strava-android-truncated.fit',
      expectedPoints: 472,
      reasons: ['unexpected-eof', 'corrupt-record'],
      descMatch:
        /Recovered 472 points before this file ended early and hit damaged data/,
    },
  ];

  for (const fx of salvageFixtures) {
    const buf = fs.readFileSync(path.join(fixturesDir, fx.rel));
    const act = parseActivityFile(buf, path.basename(fx.rel), fx.rel);
    assert.equal(act.points.length, fx.expectedPoints, fx.rel);
    assert.ok(act.salvage, `${fx.rel}: missing salvage metadata`);
    assert.deepEqual(act.salvage.reasons, fx.reasons, fx.rel);
    assert.equal(act.salvage.recoveredPoints, fx.expectedPoints, fx.rel);

    const issues = detectIssues(act);
    const salvageIssue = issues.find((i) => i.type === 'salvage');
    assert.ok(salvageIssue, `${fx.rel}: missing salvage repair issue`);
    assert.equal(salvageIssue.title, 'Rebuild damaged FIT file');
    assert.equal(salvageIssue.required, true);
    assert.match(salvageIssue.describe(false), fx.descMatch);

    // Salvage fix is always selected even when selectedRepairIds is empty
    const pipe = runSinglePipeline({
      loadedFiles: [{ raw: act, issues }],
      selectedRepairIds: new Set(),
      disabledStreams: new Set(),
      trimStart: 0,
      trimEnd: Infinity,
      exportFormat: 'FIT',
    });
    assert.ok(pipe.selectedFixCount >= 1);
    assert.ok(!pipe.files[0].remainingIssues.some((i) => i.type === 'salvage'));

    // Re-export to FIT, TCX, and GPX and verify clean strict re-parse
    const fitOut = encodeActivityFile(pipe.exportActivity, 'FIT', {
      enabledStreams: new Set(pipe.activeStreams),
    });
    assertValidFitBinary(fitOut.content, `${fx.rel} -> rebuilt FIT`);
    const rtFit = parseFit(fitOut.content, 'rebuilt.fit', 'rt-fit');
    assert.equal(rtFit.salvage, undefined, `${fx.rel}: no salvage on re-parse`);
    assert.equal(rtFit.points.length, fx.expectedPoints);
    assert.equal(
      detectIssues(rtFit).filter((i) => i.type === 'salvage').length,
      0,
    );

    const tcxOut = encodeActivityFile(pipe.exportActivity, 'TCX', {
      enabledStreams: new Set(pipe.activeStreams),
    });
    assertValidTcxXml(tcxOut.content, `${fx.rel} -> rebuilt TCX`);
    assert.equal(
      parseTcx(tcxOut.content, 'rebuilt.tcx', 'rt-tcx').points.length,
      fx.expectedPoints,
    );

    const gpxOut = encodeActivityFile(pipe.exportActivity, 'GPX', {
      enabledStreams: new Set(pipe.activeStreams),
    });
    assertValidGpxXml(gpxOut.content, `${fx.rel} -> rebuilt GPX`);
    assert.equal(
      parseGpx(gpxOut.content, 'rebuilt.gpx', 'rt-gpx').points.length,
      fx.expectedPoints,
    );
  }

  // Non-activity FIT file must continue failing cleanly with a readable error
  const sramBuf = fs.readFileSync(
    path.join(fixturesDir, 'fit/non-activity-sram-settings.fit'),
  );
  assert.throws(
    () =>
      parseActivityFile(
        sramBuf,
        'non-activity-sram-settings.fit',
        'non-activity',
      ),
    /not an activity recording/i,
  );
});
