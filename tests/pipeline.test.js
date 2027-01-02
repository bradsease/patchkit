import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deduplicateFilename,
  sanitizeExportBaseName,
} from '../src/model/activity.ts';
import {
  createZipArchive,
  encodeActivityFile,
  parseGpx,
  parseTcx,
  parseFit,
} from '../src/formats/index.ts';
import { detectIssues } from '../src/engine/repairs.ts';
import {
  computePipeline,
  findLargestUnusedRange,
  snapTrimDistance,
} from '../src/engine/pipeline.ts';
import { runSinglePipeline } from './pipeline-test-util.js';

function makeGpx({
  startIso = '2026-06-01T08:00:00Z',
  count = 40,
  stepMeters = 25,
  stepSec = 5,
  startLat = 37.7749,
  lon = -122.4194,
  spikeAt = -1,
  duplicateAt = [],
  floatHr = false,
  withPower = false,
}) {
  const startMs = Date.parse(startIso);
  // 1 degree latitude ~= 111,195 m
  const degPerStep = stepMeters / 111195;
  const pts = [];

  for (let i = 0; i < count; i++) {
    const lat = startLat + i * degPerStep;
    let curLon = lon;
    if (i === spikeAt) {
      // Inject a ~1.1 km lateral GPS jump spike
      curLon = lon + 0.0125;
    }
    const time = new Date(startMs + i * stepSec * 1000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const ele = (100 + Math.sin(i / 5) * 20).toFixed(1);
    const hrVal = floatHr ? `${140 + (i % 10)}.5` : `${140 + (i % 10)}`;
    const cadVal = `${82 + (i % 5)}`;
    const pwrTag = withPower ? `<power>220</power>` : '';

    const ptXml = `      <trkpt lat="${lat.toFixed(7)}" lon="${curLon.toFixed(7)}">
        <ele>${ele}</ele>
        <time>${time}</time>
        <extensions>
          <gpxtpx:TrackPointExtension>
            <gpxtpx:hr>${hrVal}</gpxtpx:hr>
            <gpxtpx:cad>${cadVal}</gpxtpx:cad>
          </gpxtpx:TrackPointExtension>
          ${pwrTag}
        </extensions>
      </trkpt>`;
    pts.push(ptXml);
    if (duplicateAt.includes(i)) {
      pts.push(ptXml);
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk>
    <name>Test Ride</name>
    <trkseg>
${pts.join('\n')}
    </trkseg>
  </trk>
</gpx>`;
}

test('detects and toggles all 3 repair types and reflects each in exported file', () => {
  const xml = makeGpx({
    count: 40,
    stepMeters: 25,
    spikeAt: 15,
    duplicateAt: [5, 10, 20, 25],
    floatHr: true,
    withPower: true,
  });

  const raw = parseGpx(xml, 'glitchy-ride.gpx', 'f1');
  const issues = detectIssues(raw);

  const jumpIssue = issues.find((i) => i.type === 'jump');
  const dupIssue = issues.find((i) => i.type === 'repeat');
  const floatIssue = issues.find((i) => i.type === 'number');

  assert.ok(jumpIssue, 'Should detect GPS jump spike');
  assert.equal(jumpIssue.spikeCount, 1);
  assert.ok(
    jumpIssue.extraMeters > 1500,
    `Expected >1500m extra distance, got ${jumpIssue.extraMeters}`,
  );

  assert.ok(dupIssue, 'Should detect duplicate trackpoints');
  assert.equal(dupIssue.duplicateCount, 4);

  assert.ok(floatIssue, 'Should detect nonstandard float HR fields');

  // 1. All repairs OFF
  const pipeOff = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.equal(pipeOff.selectedFixCount, 0);
  assert.equal(pipeOff.keptPoints.length, 44); // 40 + 4 duplicates
  const distOff = pipeOff.totalDistance;
  assert.ok(
    distOff > 2500,
    `Unrepaired distance should include spike, got ${distOff}`,
  );

  const exportedOff = encodeActivityFile(pipeOff.exportActivity, 'GPX', {
    enabledStreams: new Set(pipeOff.activeStreams),
    keepUnrepairedFloats: pipeOff.hasUnrepairedFloats,
  });
  assert.ok(
    exportedOff.content.includes('.5</gpxtpx:hr>'),
    'Unrepaired export preserves raw float',
  );

  // 2. Toggle all 3 repairs ON
  const allIds = new Set(issues.map((i) => i.id));
  const pipeOn = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: allIds,
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  // Count each repair once even though duplicate removes 4 points!
  assert.equal(pipeOn.selectedFixCount, 3);
  assert.equal(pipeOn.keptPoints.length, 39); // 40 - 1 spike
  assert.ok(
    pipeOn.totalDistance < 1050 && pipeOn.totalDistance > 900,
    `Repaired distance ~975m, got ${pipeOn.totalDistance}`,
  );

  const exportedOn = encodeActivityFile(pipeOn.exportActivity, 'GPX', {
    enabledStreams: new Set(pipeOn.activeStreams),
    keepUnrepairedFloats: pipeOn.hasUnrepairedFloats,
  });
  assert.ok(
    !exportedOn.content.includes('.5</gpxtpx:hr>'),
    'Repaired export outputs whole integers',
  );
  const reparsed = parseGpx(exportedOn.content, 'repaired.gpx', 'r1');
  assert.equal(
    detectIssues(reparsed).length,
    0,
    'Repaired GPX should have zero remaining issues',
  );
});

test('trims start and end accurately, respects minimum retained range, and toggles data streams', () => {
  const xml = makeGpx({ count: 100, stepMeters: 50, withPower: true }); // ~4950 m
  const raw = parseGpx(xml, 'long-ride.gpx', 'f1');
  const issues = detectIssues(raw);

  // Trim from 1000 m to 3500 m (2500 m kept)
  const pipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(['heart']), // Disable heart rate!
    trimStart: 1000,
    trimEnd: 3500,
    exportFormat: 'GPX',
  });

  assert.equal(pipe.trimStart, 1000);
  assert.equal(pipe.trimEnd, 3500);
  assert.equal(pipe.keptDistance, 2500);
  assert.ok(!pipe.activeStreams.includes('heart'));
  assert.ok(pipe.activeStreams.includes('cadence'));
  assert.ok(pipe.activeStreams.includes('elevation'));

  const out = encodeActivityFile(pipe.exportActivity, 'GPX', {
    enabledStreams: new Set(pipe.activeStreams),
  });
  assert.ok(
    !out.content.includes('gpxtpx:hr'),
    'Disabled HR stream must be excluded from GPX',
  );
  assert.ok(
    out.content.includes('gpxtpx:cad'),
    'Enabled cadence stream must be kept in GPX',
  );

  const reparsed = parseGpx(out.content, 'trimmed.gpx', 't1');
  assert.ok(
    Math.abs(reparsed.totalDistance - 2500) <= 100,
    `Exported trimmed distance should be ~2500m, got ${reparsed.totalDistance}`,
  );

  // Attempting to collapse trim below minimum retained range clamps to >= 100 m
  const clamped = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 2490,
    trimEnd: 2500,
    exportFormat: 'GPX',
  });
  assert.ok(
    clamped.keptDistance >= 100,
    `Kept distance must not collapse below 100m, got ${clamped.keptDistance}`,
  );
});

test('merges 2 files while preserving paused gap across GPX, TCX, and FIT exports', () => {
  // File 1: 08:00:00 -> 08:04:55 (60 pts * 5s, 25m each = ~1475m)
  const f1Raw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:00:00Z',
      count: 60,
      stepMeters: 25,
      stepSec: 5,
    }),
    'part1.gpx',
    'f1',
  );
  // 8 min coffee stop -> File 2 starts at 08:12:55 (480s pause!)
  const f2Raw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:12:55Z',
      count: 40,
      stepMeters: 25,
      stepSec: 5,
      startLat: 37.7885,
    }),
    'part2.gpx',
    'f2',
  );

  const pipe = runSinglePipeline({
    loadedFiles: [
      { raw: f1Raw, issues: detectIssues(f1Raw) },
      { raw: f2Raw, issues: detectIssues(f2Raw) },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });

  assert.equal(pipe.pairs.length, 1);
  assert.equal(pipe.pairs[0].type, 'pause');
  assert.equal(pipe.pairs[0].gapMs, 480000);
  assert.equal(pipe.pairs[0].label, '8 min pause');
  assert.equal(pipe.outputFilename, 'part1_joined.fit');

  // GPX export preserves 2 <trkseg> elements
  const gpxOut = encodeActivityFile(pipe.exportActivity, 'GPX', {
    enabledStreams: new Set(pipe.activeStreams),
  });
  const trksegCount = (gpxOut.content.match(/<trkseg>/g) || []).length;
  assert.equal(
    trksegCount,
    2,
    'Merged GPX should have 2 <trkseg> segments preserving the pause',
  );

  // TCX export preserves pause via 2 <Track> or 2 <Lap> elements
  const tcxOut = encodeActivityFile(pipe.exportActivity, 'TCX', {
    enabledStreams: new Set(pipe.activeStreams),
  });
  const reparsedTcx = parseTcx(tcxOut.content, 'part1_joined.tcx', 'm-tcx');
  assert.equal(reparsedTcx.points.length, 100);
  assert.ok(
    reparsedTcx.elapsedMs - reparsedTcx.durationMs >= 470000,
    'TCX should preserve 8 min pause gap',
  );

  // FIT export emits timer stop/start events and preserves elapsed > timer time
  const fitOut = encodeActivityFile(pipe.exportActivity, 'FIT', {
    enabledStreams: new Set(pipe.activeStreams),
  });
  const reparsedFit = parseFit(fitOut.content, 'part1_joined.fit', 'm-fit');
  assert.equal(reparsedFit.points.length, 100);
  assert.ok(
    reparsedFit.elapsedMs - reparsedFit.durationMs >= 470000,
    `FIT should preserve 8 min pause (elapsed=${reparsedFit.elapsedMs}, timer=${reparsedFit.durationMs})`,
  );
});

test('lossy conversion warnings respond immediately to stream toggles', () => {
  const f1Raw = parseGpx(
    makeGpx({ count: 20, withPower: true }),
    'power-ride.gpx',
    'p1',
  );
  // Add calories + laps to simulate full FIT input
  f1Raw.totalCalories = 320;
  f1Raw.availableStreams = [
    'heart',
    'cadence',
    'power',
    'elevation',
    'calories',
    'laps',
  ];

  // Choosing TCX warns about power
  const toTcx = runSinglePipeline({
    loadedFiles: [{ raw: f1Raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.deepEqual(toTcx.lostStreams, ['power']);

  // Disabling power clears TCX warning completely
  const toTcxNoPower = runSinglePipeline({
    loadedFiles: [{ raw: f1Raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(['power']),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.deepEqual(toTcxNoPower.lostStreams, []);

  // Choosing GPX warns about power, calories, laps
  const toGpx = runSinglePipeline({
    loadedFiles: [{ raw: f1Raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(toGpx.lostStreams, ['power', 'calories', 'laps']);
});

test('handles overlapping and out-of-order files predictably without invalid timestamps', () => {
  const f1Raw = parseGpx(
    makeGpx({ startIso: '2026-06-01T08:00:00Z', count: 30, stepSec: 10 }), // 08:00:00..08:04:50
    'first.gpx',
    'o1',
  );
  const f2Raw = parseGpx(
    makeGpx({ startIso: '2026-06-01T08:02:00Z', count: 30, stepSec: 10 }), // overlaps 2m50s!
    'overlap.gpx',
    'o2',
  );

  const pipe = runSinglePipeline({
    loadedFiles: [
      { raw: f1Raw, issues: [] },
      { raw: f2Raw, issues: [] },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });

  assert.equal(pipe.conflicts.length, 1);
  assert.equal(pipe.conflicts[0].type, 'overlap');

  // Verify exported timestamps are strictly non-decreasing
  const pts = pipe.exportActivity.points;
  for (let i = 1; i < pts.length; i++) {
    assert.ok(
      pts[i].time > pts[i - 1].time,
      `Timestamps must strictly increase at index ${i}`,
    );
  }
  // Export distance reflects deduplicated overlap distance rather than raw sum
  assert.ok(
    pipe.exportDistance < pipe.keptDistance,
    `Expected exportDistance (${pipe.exportDistance}) < pre-dedup keptDistance (${pipe.keptDistance})`,
  );

  // Verify out-of-order TCX files with Laps enabled emit strictly monotonic timestamps in TCX & FIT
  const laterTcx = encodeActivityFile(
    parseGpx(
      makeGpx({ startIso: '2026-06-01T08:00:00Z', count: 20, stepSec: 10 }),
      'later.gpx',
      'l1',
    ),
    'TCX',
  ).content;
  const earlierTcx = encodeActivityFile(
    parseGpx(
      makeGpx({ startIso: '2026-06-01T07:00:00Z', count: 20, stepSec: 10 }),
      'earlier.gpx',
      'e1',
    ),
    'TCX',
  ).content;
  const rLater = parseTcx(laterTcx, 'later.tcx', 'tl1');
  const rEarlier = parseTcx(earlierTcx, 'earlier.tcx', 'te1');
  const oooPipe = runSinglePipeline({
    loadedFiles: [
      { raw: rLater, issues: [] },
      { raw: rEarlier, issues: [] },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  const oooTcxOut = encodeActivityFile(oooPipe.exportActivity, 'TCX', {
    enabledStreams: new Set(oooPipe.activeStreams),
  });
  const oooReparsed = parseTcx(oooTcxOut.content, 'merged.tcx', 'om1');
  assert.equal(oooReparsed.points.length, 40);
  for (let i = 1; i < oooReparsed.points.length; i++) {
    assert.ok(
      oooReparsed.points[i].time > oooReparsed.points[i - 1].time,
      `Out-of-order merged TCX timestamps must strictly increase at index ${i}`,
    );
  }
});

test('detects and repairs nonstandard floats in TCX calories and heart rate', () => {
  const tcxXml = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2026-06-02T07:00:00Z</Id>
      <Lap StartTime="2026-06-02T07:00:00Z">
        <TotalTimeSeconds>120</TotalTimeSeconds>
        <DistanceMeters>400</DistanceMeters>
        <Calories>42.5</Calories>
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
        <Track>
          <Trackpoint>
            <Time>2026-06-02T07:00:00Z</Time>
            <DistanceMeters>0</DistanceMeters>
            <HeartRateBpm><Value>145.4</Value></HeartRateBpm>
          </Trackpoint>
          <Trackpoint>
            <Time>2026-06-02T07:02:00Z</Time>
            <DistanceMeters>400</DistanceMeters>
            <HeartRateBpm><Value>152.6</Value></HeartRateBpm>
          </Trackpoint>
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;

  const raw = parseTcx(tcxXml, 'float-run.tcx', 'tf1');
  const issues = detectIssues(raw);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].type, 'number');
  assert.ok(
    /^[A-Z]/.test(issues[0].describe(false)),
    'Repair description should start with a capital letter',
  );

  // Off -> preserves raw floats
  const offPipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  const offOut = encodeActivityFile(offPipe.exportActivity, 'TCX', {
    enabledStreams: new Set(offPipe.activeStreams),
    keepUnrepairedFloats: offPipe.hasUnrepairedFloats,
  });
  assert.ok(offOut.content.includes('<Calories>42.5</Calories>'));
  assert.ok(offOut.content.includes('<Value>145.4</Value>'));

  // On -> rounds to whole integers
  const onPipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([issues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  const onOut = encodeActivityFile(onPipe.exportActivity, 'TCX', {
    enabledStreams: new Set(onPipe.activeStreams),
    keepUnrepairedFloats: onPipe.hasUnrepairedFloats,
  });
  assert.ok(onOut.content.includes('<Calories>43</Calories>'));
  assert.ok(onOut.content.includes('<Value>145</Value>'));
  assert.ok(onOut.content.includes('<Value>153</Value>'));
  const reparsed = parseTcx(onOut.content, 'fixed.tcx', 'tf2');
  assert.equal(detectIssues(reparsed).length, 0);
});

test('handles large 10,000-point activity quickly and cleanly', () => {
  const xml = makeGpx({
    count: 10000,
    stepMeters: 5,
    stepSec: 1,
    spikeAt: 5000,
    duplicateAt: [100, 200],
  });
  const t0 = performance.now();
  const raw = parseGpx(xml, 'century.gpx', 'big1');
  const issues = detectIssues(raw);
  const pipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(issues.map((i) => i.id)),
    disabledStreams: new Set(),
    trimStart: 5000,
    trimEnd: 45000,
    exportFormat: 'FIT',
  });
  const fitOut = encodeActivityFile(pipe.exportActivity, 'FIT', {
    enabledStreams: new Set(pipe.activeStreams),
  });
  const elapsed = performance.now() - t0;
  assert.ok(
    elapsed < 3000,
    `Expected <3s for 10k points, took ${elapsed.toFixed(0)}ms`,
  );
  const reparsed = parseFit(fitOut.content, 'century_edited.fit', 'big-out');
  assert.ok(reparsed.points.length > 7500 && reparsed.points.length < 8500);
});

function makeTcxWithHr(hrValues, lapSplits = null) {
  const startMs = Date.parse('2026-06-05T08:00:00Z');
  const groups = lapSplits ?? [
    {
      startIdx: 0,
      endIdx: hrValues.length,
    },
  ];
  const lapXmls = groups.map(({ startIdx, endIdx }) => {
    const slice = hrValues.slice(startIdx, endIdx);
    const nonNull = slice.filter((h) => h !== null);
    const rawAvg =
      nonNull.length > 0
        ? Math.round(nonNull.reduce((a, b) => a + b, 0) / nonNull.length)
        : null;
    const rawMax = nonNull.length > 0 ? Math.max(...nonNull) : null;
    const lapStart = new Date(startMs + startIdx * 5000)
      .toISOString()
      .replace(/\.\d{3}Z$/, 'Z');
    const tpXmls = slice.map((hr, offset) => {
      const idx = startIdx + offset;
      const t = new Date(startMs + idx * 5000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      const lat = (37.7749 + idx * 0.0002).toFixed(7);
      const hrXml =
        hr !== null
          ? `\n            <HeartRateBpm><Value>${hr}</Value></HeartRateBpm>`
          : '';
      return `          <Trackpoint>
            <Time>${t}</Time>
            <Position>
              <LatitudeDegrees>${lat}</LatitudeDegrees>
              <LongitudeDegrees>-122.4194000</LongitudeDegrees>
            </Position>
            <AltitudeMeters>100.0</AltitudeMeters>
            <DistanceMeters>${(idx * 25).toFixed(2)}</DistanceMeters>${hrXml}
            <Cadence>85</Cadence>
          </Trackpoint>`;
    });
    const avgXml =
      rawAvg !== null
        ? `\n        <AverageHeartRateBpm><Value>${rawAvg}</Value></AverageHeartRateBpm>`
        : '';
    const maxXml =
      rawMax !== null
        ? `\n        <MaximumHeartRateBpm><Value>${rawMax}</Value></MaximumHeartRateBpm>`
        : '';
    return `      <Lap StartTime="${lapStart}">
        <TotalTimeSeconds>${(slice.length * 5).toFixed(2)}</TotalTimeSeconds>
        <DistanceMeters>${(slice.length * 25).toFixed(2)}</DistanceMeters>
        <Calories>20</Calories>${avgXml}${maxXml}
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
        <Track>
${tpXmls.join('\n')}
        </Track>
      </Lap>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2026-06-05T08:00:00Z</Id>
${lapXmls.join('\n')}
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;
}

test('preserves valid high heart rate readings in 221-250 bpm (including boundaries 221 and 250) without flagging or modifying them', () => {
  const hrSeries = [145, 221, 235, 250, 169];
  const raw = parseTcx(makeTcxWithHr(hrSeries), 'high-valid-hr.tcx', 'hr-hi');
  const issues = detectIssues(raw);

  assert.equal(issues.length, 0);

  const pipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.deepEqual(
    pipe.keptPoints.map((p) => p.hr),
    hrSeries,
  );
  assert.equal(pipe.keptLaps[0].avgHr, 204);
  assert.equal(pipe.keptLaps[0].maxHr, 250);

  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(pipe.exportActivity, fmt, {
      enabledStreams: new Set(pipe.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'hi.fit', 'hi-fit')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'hi.tcx', 'hi-tcx')
          : parseGpx(out.content, 'hi.gpx', 'hi-gpx');
    assert.deepEqual(
      rt.points.map((p) => p.hr),
      hrSeries,
      `${fmt}: preserves 221-250 bpm readings`,
    );
    if (fmt !== 'GPX') {
      assert.equal(rt.laps[0].avgHr, 204, `${fmt}: avgHr preserved`);
      assert.equal(rt.laps[0].maxHr, 250, `${fmt}: maxHr preserved`);
    }
    assert.equal(detectIssues(rt).length, 0, `${fmt}: no issues detected`);
  }
});

test('detects isolated HR dropouts (0 and <30 bpm) and extreme spikes (>250 bpm), preserves trackpoints, and recalculates averages across FIT, TCX, and GPX', () => {
  // Boundary values 30, 221, and 250 must be treated as valid; 0, 15, 29, 251, 255 are invalid
  const hrSeries = [140, 0, 15, 29, 30, 150, 221, 250, 251, 255, 169];
  const raw = parseTcx(makeTcxWithHr(hrSeries), 'hr-glitches.tcx', 'hr1');
  const issues = detectIssues(raw);

  assert.equal(issues.length, 1);
  assert.equal(issues[0].type, 'heart');
  assert.equal(issues[0].invalidCount, 5);
  assert.equal(issues[0].allInvalid, false);
  assert.equal(issues[0].zeroCount, 1);
  assert.equal(issues[0].lowCount, 2);
  assert.equal(issues[0].highCount, 2);
  assert.match(
    issues[0].describe(false),
    /^5 heart rate readings fall outside 30–250 bpm\./,
  );

  // Valid remaining values: [140, 30, 150, 221, 250, 169] -> avg = 160, max = 250
  const pipeOn = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([issues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });

  // Trackpoints are preserved; only invalid HR values become null
  assert.equal(pipeOn.keptPoints.length, hrSeries.length);
  assert.deepEqual(
    pipeOn.keptPoints.map((p) => p.hr),
    [140, null, null, null, 30, 150, 221, 250, null, null, 169],
  );
  assert.ok(
    pipeOn.availableStreams.includes('heart'),
    'Heart stream remains available when valid readings remain',
  );
  assert.equal(pipeOn.keptLaps[0].avgHr, 160);
  assert.equal(pipeOn.keptLaps[0].maxHr, 250);

  // Round-trip FIT
  const fitOut = encodeActivityFile(pipeOn.exportActivity, 'FIT', {
    enabledStreams: new Set(pipeOn.activeStreams),
  });
  const rtFit = parseFit(fitOut.content, 'rt.fit', 'rt-fit');
  assert.equal(rtFit.points.length, hrSeries.length);
  assert.deepEqual(
    rtFit.points.map((p) => p.hr),
    [140, null, null, null, 30, 150, 221, 250, null, null, 169],
  );
  assert.equal(rtFit.laps[0].avgHr, 160);
  assert.equal(rtFit.laps[0].maxHr, 250);
  assert.ok(rtFit.availableStreams.includes('heart'));
  assert.equal(detectIssues(rtFit).length, 0);

  // Round-trip TCX
  const tcxOut = encodeActivityFile(pipeOn.exportActivity, 'TCX', {
    enabledStreams: new Set(pipeOn.activeStreams),
  });
  const rtTcx = parseTcx(tcxOut.content, 'rt.tcx', 'rt-tcx');
  assert.equal(rtTcx.points.length, hrSeries.length);
  assert.deepEqual(
    rtTcx.points.map((p) => p.hr),
    [140, null, null, null, 30, 150, 221, 250, null, null, 169],
  );
  assert.equal(rtTcx.laps[0].avgHr, 160);
  assert.equal(rtTcx.laps[0].maxHr, 250);
  assert.ok(rtTcx.availableStreams.includes('heart'));
  assert.equal(detectIssues(rtTcx).length, 0);

  // Round-trip GPX
  const gpxOut = encodeActivityFile(pipeOn.exportActivity, 'GPX', {
    enabledStreams: new Set(pipeOn.activeStreams),
  });
  const rtGpx = parseGpx(gpxOut.content, 'rt.gpx', 'rt-gpx');
  assert.equal(rtGpx.points.length, hrSeries.length);
  assert.deepEqual(
    rtGpx.points.map((p) => p.hr),
    [140, null, null, null, 30, 150, 221, 250, null, null, 169],
  );
  assert.ok(rtGpx.availableStreams.includes('heart'));
  assert.equal(detectIssues(rtGpx).length, 0);

  // Toggle OFF preserves raw values and streams across FIT, TCX, and GPX
  const pipeOff = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.deepEqual(
    pipeOff.keptPoints.map((p) => p.hr),
    hrSeries,
  );
  assert.ok(pipeOff.availableStreams.includes('heart'));

  const fitOff = parseFit(
    encodeActivityFile(pipeOff.exportActivity, 'FIT', {
      enabledStreams: new Set(pipeOff.activeStreams),
    }).content,
    'off.fit',
    'off-fit',
  );
  // FIT UINT8 reserves 0xFF (255) as invalid sentinel, so 255 clamps to 254 on FIT encode
  assert.deepEqual(
    fitOff.points.map((p) => p.hr),
    [140, 0, 15, 29, 30, 150, 221, 250, 251, 254, 169],
  );
  assert.equal(fitOff.laps[0].maxHr, 254);

  const tcxOff = parseTcx(
    encodeActivityFile(pipeOff.exportActivity, 'TCX', {
      enabledStreams: new Set(pipeOff.activeStreams),
    }).content,
    'off.tcx',
    'off-tcx',
  );
  assert.equal(tcxOff.points[2].hr, 15);
  assert.equal(tcxOff.points[8].hr, 251);
  assert.equal(tcxOff.points[9].hr, 255);
  assert.equal(tcxOff.laps[0].maxHr, 255);

  const gpxOff = parseGpx(
    encodeActivityFile(pipeOff.exportActivity, 'GPX', {
      enabledStreams: new Set(pipeOff.activeStreams),
    }).content,
    'off.gpx',
    'off-gpx',
  );
  assert.equal(gpxOff.points[2].hr, 15);
  assert.equal(gpxOff.points[8].hr, 251);
  assert.equal(gpxOff.points[9].hr, 255);
});

test('all-zero and fully invalid HR streams drop heart from availableStreams and omit HR across FIT, TCX, and GPX', () => {
  // Multi-lap activity where lap 1 is all 0 bpm and lap 2 is all impossible spikes (255 bpm)
  const hrSeries = [0, 0, 0, 0, 255, 255, 255, 255];
  const raw = parseTcx(
    makeTcxWithHr(hrSeries, [
      { startIdx: 0, endIdx: 4 },
      { startIdx: 4, endIdx: 8 },
    ]),
    'all-bad-hr.tcx',
    'hr-all',
  );
  assert.ok(raw.availableStreams.includes('heart'));

  const issues = detectIssues(raw);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].type, 'heart');
  assert.equal(issues[0].allInvalid, true);
  assert.equal(issues[0].invalidCount, 8);
  assert.match(issues[0].describe(false), /outside 30–250 bpm/);

  // Repair ON -> availableStreams drops 'heart', laps clear avgHr/maxHr
  const pipeOn = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([issues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.ok(!pipeOn.availableStreams.includes('heart'));
  assert.ok(!pipeOn.activeStreams.includes('heart'));
  assert.equal(pipeOn.keptPoints.length, 8);
  assert.ok(pipeOn.keptPoints.every((p) => p.hr === null));
  assert.ok(pipeOn.keptLaps.every((l) => l.avgHr === null && l.maxHr === null));

  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(pipeOn.exportActivity, fmt, {
      enabledStreams: new Set(pipeOn.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'rt.fit', 'rt-f')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'rt.tcx', 'rt-t')
          : parseGpx(out.content, 'rt.gpx', 'rt-g');
    assert.equal(rt.points.length, 8, `${fmt}: trackpoints preserved`);
    assert.ok(
      rt.points.every((p) => p.hr === null),
      `${fmt}: all HR values omitted`,
    );
    assert.ok(
      !rt.availableStreams.includes('heart'),
      `${fmt}: availableStreams drops heart`,
    );
    assert.equal(detectIssues(rt).length, 0, `${fmt}: no remaining issues`);
  }

  // Toggle OFF -> heart stream and raw values stay intact
  const pipeOff = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.ok(pipeOff.availableStreams.includes('heart'));
  assert.deepEqual(
    pipeOff.keptPoints.map((p) => p.hr),
    hrSeries,
  );
});

test('does not backfill cleared invalid HR from duplicate points or leak raw float HR when float repair is off', () => {
  const gpxXml = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk>
    <name>Combined HR Test</name>
    <trkseg>
      <trkpt lat="37.7749" lon="-122.4194">
        <time>2026-06-05T08:00:00Z</time>
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>145</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>
      </trkpt>
      <trkpt lat="37.7751" lon="-122.4194">
        <time>2026-06-05T08:00:05Z</time>
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>255.5</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>
      </trkpt>
      <trkpt lat="37.7751" lon="-122.4194">
        <time>2026-06-05T08:00:05Z</time>
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>255.5</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>
      </trkpt>
      <trkpt lat="37.7753" lon="-122.4194">
        <time>2026-06-05T08:00:10Z</time>
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>155</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>
      </trkpt>
    </trkseg>
  </trk>
</gpx>`;

  const raw = parseGpx(gpxXml, 'combo.gpx', 'combo');
  const issues = detectIssues(raw);
  const repeatIssue = issues.find((i) => i.type === 'repeat');
  const heartIssue = issues.find((i) => i.type === 'heart');
  const numberIssue = issues.find((i) => i.type === 'number');
  assert.ok(repeatIssue && heartIssue && numberIssue);
  assert.match(
    heartIssue.describe(false),
    /^2 heart rate readings spike above 250 bpm\./,
  );

  // Enable repeat + heart, keep number OFF -> cleared point must stay null even on FIT export
  const pipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([repeatIssue.id, heartIssue.id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.deepEqual(
    pipe.keptPoints.map((p) => p.hr),
    [145, null, 155],
  );
  const fitOut = encodeActivityFile(pipe.exportActivity, 'FIT', {
    enabledStreams: new Set(pipe.activeStreams),
    keepUnrepairedFloats: pipe.hasUnrepairedFloats,
  });
  const rtFit = parseFit(fitOut.content, 'combo.fit', 'combo-rt');
  assert.deepEqual(
    rtFit.points.map((p) => p.hr),
    [145, null, 155],
  );
});

test('recalculates per-lap avg/max HR cleanly across multi-lap FIT and TCX exports when one lap has spikes and another has all-zero dropouts', () => {
  // Lap 1: [140, 255, 160] -> valid [140, 160] => avg 150, max 160
  // Lap 2: [0, 0, 0] -> all cleared => avg null, max null
  const hrSeries = [140, 255, 160, 0, 0, 0];
  const raw = parseTcx(
    makeTcxWithHr(hrSeries, [
      { startIdx: 0, endIdx: 3 },
      { startIdx: 3, endIdx: 6 },
    ]),
    'multi-lap-hr.tcx',
    'ml-hr',
  );
  const issues = detectIssues(raw);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].type, 'heart');

  const pipe = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([issues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.ok(pipe.availableStreams.includes('heart'));
  assert.equal(pipe.keptLaps[0].avgHr, 150);
  assert.equal(pipe.keptLaps[0].maxHr, 160);
  assert.equal(pipe.keptLaps[1].avgHr, null);
  assert.equal(pipe.keptLaps[1].maxHr, null);

  for (const fmt of ['FIT', 'TCX']) {
    const out = encodeActivityFile(pipe.exportActivity, fmt, {
      enabledStreams: new Set(pipe.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'ml.fit', 'ml-f')
        : parseTcx(out.content, 'ml.tcx', 'ml-t');
    assert.equal(rt.laps.length, 2, `${fmt}: preserves 2 laps`);
    assert.equal(rt.laps[0].avgHr, 150, `${fmt}: lap 1 avgHr`);
    assert.equal(rt.laps[0].maxHr, 160, `${fmt}: lap 1 maxHr`);
    assert.equal(rt.laps[1].avgHr, null, `${fmt}: lap 2 avgHr cleared`);
    assert.equal(rt.laps[1].maxHr, null, `${fmt}: lap 2 maxHr cleared`);
    assert.deepEqual(
      rt.points.map((p) => p.hr),
      [140, null, 160, null, null, null],
      `${fmt}: point HR values`,
    );
  }
});

test('multi-activity pipeline independently trims overlapping files and computes exact handoff targets', () => {
  // File 1: 08:00:00 -> 08:09:50 (60 pts * 10s, 40m each = ~2360m)
  const f1Raw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:00:00Z',
      count: 60,
      stepMeters: 40,
      stepSec: 10,
    }),
    'edge-ride.gpx',
    'f1',
  );
  // File 2: 08:06:00 -> 08:15:50 (overlaps File 1 by 3m50s!)
  const f2Raw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:06:00Z',
      count: 60,
      stepMeters: 40,
      stepSec: 10,
      startLat: 37.79,
    }),
    'watch-backup.gpx',
    'f2',
  );

  const loadedFiles = [
    { raw: f1Raw, issues: [] },
    { raw: f2Raw, issues: [] },
  ];

  // Initial pull-in: both files full range in Activity 1 -> overlap detected
  const initial = computePipeline({
    loadedFiles,
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [
          {
            id: 's1',
            fileId: 'f1',
            trimStart: 0,
            trimEnd: f1Raw.totalDistance,
          },
          {
            id: 's2',
            fileId: 'f2',
            trimStart: 0,
            trimEnd: f2Raw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'FIT',
  });

  assert.equal(initial.nonEmptyActivities.length, 1);
  assert.equal(
    initial.nonEmptyActivities.some((a) => a.overlaps.length > 0),
    true,
  );
  const act0 = initial.nonEmptyActivities[0];
  assert.equal(act0.overlaps.length, 1);
  const ov = act0.overlaps[0];
  assert.equal(ov.type, 'overlap');
  assert.ok(ov.overlapPrevEndDist !== null && ov.overlapPrevEndDist > 0);
  assert.ok(ov.overlapNextStartDist !== null && ov.overlapNextStartDist > 0);
  assert.ok(ov.midpointPrevDist !== null && ov.midpointNextDist !== null);
  assert.equal(act0.slices[0].overlapSpans.length, 1);
  assert.equal(act0.slices[1].overlapSpans.length, 1);

  // Test all 3 handoff snap resolutions eliminate the overlap completely
  const cases = [
    {
      name: 'trimA',
      s1End: ov.overlapPrevEndDist,
      s2Start: 0,
    },
    {
      name: 'trimB',
      s1End: f1Raw.totalDistance,
      s2Start: ov.overlapNextStartDist,
    },
    {
      name: 'mid',
      s1End: ov.midpointPrevDist,
      s2Start: ov.midpointNextDist,
    },
  ];

  for (const c of cases) {
    const resolved = computePipeline({
      loadedFiles,
      selectedRepairIds: new Set(),
      disabledStreams: new Set(),
      activities: [
        {
          id: 'act-1',
          slices: [
            { id: 's1', fileId: 'f1', trimStart: 0, trimEnd: c.s1End },
            {
              id: 's2',
              fileId: 'f2',
              trimStart: c.s2Start,
              trimEnd: f2Raw.totalDistance,
            },
          ],
        },
      ],
      exportFormat: 'FIT',
    });
    assert.equal(
      resolved.nonEmptyActivities.some((a) => a.overlaps.length > 0),
      false,
      `${c.name}: overlap should be resolved`,
    );
    const pts = resolved.nonEmptyActivities[0].exportActivity.points;
    for (let i = 1; i < pts.length; i++) {
      assert.ok(
        pts[i].time > pts[i - 1].time,
        `${c.name}: strictly increasing timestamps at ${i}`,
      );
    }
    const fitOut = encodeActivityFile(
      resolved.nonEmptyActivities[0].exportActivity,
      'FIT',
      { enabledStreams: new Set(resolved.activeStreams) },
    );
    const reparsed = parseFit(fitOut.content, 'handoff.fit', 'ho');
    assert.equal(reparsed.points.length, pts.length);
  }
});

test('splits 1 input file across multiple output activities and supports cutting out a middle section', () => {
  const epicRaw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:00:00Z',
      count: 100,
      stepMeters: 50,
      stepSec: 10,
    }),
    'saturday-epic.gpx',
    'f1',
  );
  const loadedFiles = [{ raw: epicRaw, issues: [] }];

  // 1. Split across 2 output activities (0..2000m and 2600..4950m)
  const splitPipe = computePipeline({
    loadedFiles,
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 2000 }],
      },
      {
        id: 'act-2',
        slices: [
          {
            id: 's2',
            fileId: 'f1',
            trimStart: 2600,
            trimEnd: epicRaw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'GPX',
  });

  assert.equal(splitPipe.nonEmptyActivities.length, 2);
  assert.equal(
    splitPipe.nonEmptyActivities[0].outputFilename,
    'saturday-epic_activity1.gpx',
  );
  assert.equal(
    splitPipe.nonEmptyActivities[1].outputFilename,
    'saturday-epic_activity2.gpx',
  );
  assert.equal(splitPipe.zipFilename, 'saturday-epic_activities.zip');
  assert.equal(splitPipe.nonEmptyActivities[0].keptDistance, 2000);
  assert.ok(splitPipe.nonEmptyActivities[1].keptDistance > 2300);

  // findLargestUnusedRange detects the 2000..2600m unused gap
  const unused = findLargestUnusedRange('f1', epicRaw.totalDistance, [
    {
      id: 'act-1',
      slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 2000 }],
    },
    {
      id: 'act-2',
      slices: [
        {
          id: 's2',
          fileId: 'f1',
          trimStart: 2600,
          trimEnd: epicRaw.totalDistance,
        },
      ],
    },
  ]);
  assert.equal(unused.trimStart, 2000);
  assert.equal(unused.trimEnd, 2600);

  // 2. Pull the same file twice into 1 activity to drop a bad middle section
  const cutoutPipe = computePipeline({
    loadedFiles,
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [
          { id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 1500 },
          {
            id: 's2',
            fileId: 'f1',
            trimStart: 3000,
            trimEnd: epicRaw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'GPX',
  });
  assert.equal(cutoutPipe.nonEmptyActivities.length, 1);
  assert.equal(cutoutPipe.nonEmptyActivities[0].transitions.length, 1);
  assert.equal(cutoutPipe.nonEmptyActivities[0].transitions[0].type, 'pause');
  const gpxOut = encodeActivityFile(
    cutoutPipe.nonEmptyActivities[0].exportActivity,
    'GPX',
    { enabledStreams: new Set(cutoutPipe.activeStreams) },
  );
  assert.equal((gpxOut.content.match(/<trkseg>/g) || []).length, 2);
});

test('createZipArchive creates a valid PKZIP 2.0 archive with deduplicated filenames and intact entries', () => {
  const bytesA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const textB = '<gpx version="1.1"><trk><name>Ride 2</name></trk></gpx>';
  const zip = createZipArchive([
    { filename: 'ride_activity1.fit', data: bytesA },
    { filename: 'ride_activity2.gpx', data: textB },
    { filename: 'ride_activity1.fit', data: bytesA },
  ]);

  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // Check local header signature at offset 0
  assert.equal(view.getUint32(0, true), 0x04034b50);

  // Locate EOCD at end of archive (no comment => last 22 bytes)
  const eocdPos = zip.byteLength - 22;
  assert.equal(view.getUint32(eocdPos, true), 0x06054b50);
  assert.equal(view.getUint16(eocdPos + 10, true), 3, '3 entries in EOCD');

  // Parse local entries back and verify filenames & exact bytes
  const decoder = new TextDecoder();
  const parsedNames = [];
  const parsedPayloads = [];
  let pos = 0;
  for (let i = 0; i < 3; i++) {
    assert.equal(view.getUint32(pos, true), 0x04034b50);
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    parsedNames.push(
      decoder.decode(zip.subarray(nameStart, nameStart + nameLen)),
    );
    parsedPayloads.push(zip.subarray(dataStart, dataStart + compSize));
    pos = dataStart + compSize;
  }

  assert.deepEqual(parsedNames, [
    'ride_activity1.fit',
    'ride_activity2.gpx',
    'ride_activity1_2.fit',
  ]);
  assert.deepEqual(Array.from(parsedPayloads[0]), Array.from(bytesA));
  assert.equal(decoder.decode(parsedPayloads[1]), textB);
  assert.equal(
    view.getUint32(pos, true),
    0x02014b50,
    'Central directory starts right after local entries',
  );
});

test('computes snap targets for overlaid same-file slices and overlapping handoff boundaries and snaps cleanly', () => {
  // 1. Same-file unequal split across 2 activities: Activity 1 ends at 1800m
  const epicRaw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:00:00Z',
      count: 100,
      stepMeters: 50,
      stepSec: 10,
    }),
    'epic.gpx',
    'f1',
  );
  const splitPipe = computePipeline({
    loadedFiles: [{ raw: epicRaw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 1800 }],
      },
      {
        id: 'act-2',
        slices: [
          {
            id: 's2',
            fileId: 'f1',
            trimStart: 2500,
            trimEnd: epicRaw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'GPX',
  });

  const act2Slice = splitPipe.nonEmptyActivities[1].slices[0];
  assert.ok(
    act2Slice.snapTargets.some(
      (t) => t.kind === 'same-file' && Math.abs(t.meters - 1800) < 0.01,
    ),
    'Activity 2 slice should expose Activity 1 end (1800m) as a snap target',
  );

  // Dragging Activity 2 start to 1845m within 80m threshold snaps directly to 1800m
  const snapped = snapTrimDistance(
    1845,
    'start',
    act2Slice.totalDistance,
    act2Slice.minRetainedMeters,
    act2Slice.trimEnd,
    act2Slice.snapTargets,
    80,
  );
  assert.equal(snapped.meters, 1800);
  assert.equal(snapped.snappedTo?.kind, 'same-file');

  // Pulling further away (1950m > 80m threshold) releases the snap cleanly
  const unsnapped = snapTrimDistance(
    1950,
    'start',
    act2Slice.totalDistance,
    act2Slice.minRetainedMeters,
    act2Slice.trimEnd,
    act2Slice.snapTargets,
    80,
  );
  assert.equal(unsnapped.meters, 1950);
  assert.equal(unsnapped.snappedTo, null);

  // 2. Overlapping files in the same activity expose time-aligned handoff snap targets
  const f1Raw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:00:00Z',
      count: 60,
      stepMeters: 40,
      stepSec: 10,
    }),
    'edge.gpx',
    'o1',
  );
  const f2Raw = parseGpx(
    makeGpx({
      startIso: '2026-06-01T08:06:00Z',
      count: 60,
      stepMeters: 40,
      stepSec: 10,
      startLat: 37.79,
    }),
    'watch.gpx',
    'o2',
  );
  const ovPipe = computePipeline({
    loadedFiles: [
      { raw: f1Raw, issues: [] },
      { raw: f2Raw, issues: [] },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [
          {
            id: 's1',
            fileId: 'o1',
            trimStart: 0,
            trimEnd: f1Raw.totalDistance,
          },
          {
            id: 's2',
            fileId: 'o2',
            trimStart: 0,
            trimEnd: f2Raw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'GPX',
  });

  const s1 = ovPipe.nonEmptyActivities[0].slices[0];
  const s2 = ovPipe.nonEmptyActivities[0].slices[1];
  const s1Handoff = s1.snapTargets.find(
    (t) => t.kind === 'handoff' && t.side === 'end',
  );
  const s2Handoff = s2.snapTargets.find(
    (t) => t.kind === 'handoff' && t.side === 'start',
  );
  assert.ok(
    s1Handoff,
    'Earlier overlapping file should have end handoff snap target',
  );
  assert.ok(
    s2Handoff,
    'Later overlapping file should have start handoff snap target',
  );

  // Applying s1 end snap resolves the overlap cleanly
  const snappedOv = computePipeline({
    loadedFiles: [
      { raw: f1Raw, issues: [] },
      { raw: f2Raw, issues: [] },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [
          { id: 's1', fileId: 'o1', trimStart: 0, trimEnd: s1Handoff.meters },
          {
            id: 's2',
            fileId: 'o2',
            trimStart: 0,
            trimEnd: f2Raw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'GPX',
  });
  assert.equal(
    snappedOv.nonEmptyActivities.some((a) => a.overlaps.length > 0),
    false,
  );

  // 3. 100%-overlapping files suppress degenerate trimA/trimB buttons while keeping midpoint handoff
  const fullOvPipe = computePipeline({
    loadedFiles: [
      { raw: f1Raw, issues: [] },
      { raw: { ...f1Raw, id: 'o1-dup', filename: 'edge-dup.gpx' }, issues: [] },
    ],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [
          {
            id: 's1',
            fileId: 'o1',
            trimStart: 0,
            trimEnd: f1Raw.totalDistance,
          },
          {
            id: 's2',
            fileId: 'o1-dup',
            trimStart: 0,
            trimEnd: f1Raw.totalDistance,
          },
        ],
      },
    ],
    exportFormat: 'GPX',
  });
  const fullOv = fullOvPipe.nonEmptyActivities[0].overlaps[0];
  assert.equal(fullOv.overlapPrevEndDist, null);
  assert.equal(fullOv.overlapNextStartDist, null);
  assert.ok(
    fullOv.midpointPrevDist !== null && fullOv.midpointNextDist !== null,
  );
});

function makeGpxWithElevations(
  elevations,
  {
    stepSec = 1,
    stepMeters = 5,
    withTimestamps = true,
    segments = null,
    gpsSpikeAt = -1,
    duplicateAt = [],
  } = {},
) {
  const startMs = Date.parse('2026-06-06T08:00:00Z');
  const degPerStep = stepMeters / 111195;
  const dupSet = new Set(duplicateAt);
  const segBounds = segments ?? [{ start: 0, end: elevations.length }];

  const segXmls = segBounds.map(({ start, end }) => {
    const pts = [];
    for (let i = start; i < end; i++) {
      const lat =
        i === gpsSpikeAt
          ? (37.7749 + 0.05).toFixed(7)
          : (37.7749 + i * degPerStep).toFixed(7);
      const ele = elevations[i];
      const eleXml = ele !== null ? `\n        <ele>${ele}</ele>` : '';
      const timeXml = withTimestamps
        ? `\n        <time>${new Date(startMs + i * stepSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')}</time>`
        : '';
      const ptXml = `      <trkpt lat="${lat}" lon="-122.4194000">${eleXml}${timeXml}
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>148</gpxtpx:hr><gpxtpx:cad>86</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions>
      </trkpt>`;
      pts.push(ptXml);
      if (dupSet.has(i)) {
        pts.push(ptXml);
      }
    }
    return `    <trkseg>\n${pts.join('\n')}\n    </trkseg>`;
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk>
    <name>Elevation Test</name>
${segXmls.join('\n')}
  </trk>
</gpx>`;
}

test('detects and interpolates mid-track single and multi-point elevation spikes across FIT, TCX, and GPX without dropping GPS or sensors', () => {
  // Single upward spike at idx 2 (+150 m), multi-point plateau spike at idx 5..7 (+200 m),
  // and downward dropout at idx 11 (-90 m)
  const eles = [
    100, 101, 252, 103, 104, 305, 306, 305, 108, 109, 110, 20, 112, 113,
  ];
  const raw = parseGpx(
    makeGpxWithElevations(eles, { stepSec: 1 }),
    'ele-spikes.gpx',
    'ele-mid',
  );
  const issues = detectIssues(raw);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].type, 'elevation');
  assert.equal(issues[0].spikeCount, 3);
  assert.equal(issues[0].pointCount, 5);
  assert.equal(issues[0].title, 'Fix 3 elevation spikes');
  assert.match(
    issues[0].describe(false),
    /^3 sudden altitude jumps add \d+ m of fake elevation gain\.$/,
  );
  assert.match(
    issues[0].describe(true),
    /^3 sudden altitude jumps add \d+ ft of fake elevation gain\.$/,
  );

  // Toggle ON -> interpolates only elevation values, preserving all 14 trackpoints & sensors
  const pipeOn = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([issues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(pipeOn.keptPoints.length, eles.length);
  for (let i = 0; i < eles.length; i++) {
    assert.equal(pipeOn.keptPoints[i].ele, 100 + i, `index ${i} interpolated`);
    assert.equal(pipeOn.keptPoints[i].lat, raw.points[i].lat);
    assert.equal(pipeOn.keptPoints[i].lon, raw.points[i].lon);
    assert.equal(pipeOn.keptPoints[i].time, raw.points[i].time);
    assert.equal(pipeOn.keptPoints[i].hr, 148);
    assert.equal(pipeOn.keptPoints[i].cad, 86);
  }

  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(pipeOn.exportActivity, fmt, {
      enabledStreams: new Set(pipeOn.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'rt.fit', 'rt-f')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'rt.tcx', 'rt-t')
          : parseGpx(out.content, 'rt.gpx', 'rt-g');
    assert.equal(rt.points.length, eles.length, `${fmt}: keeps all points`);
    for (let i = 0; i < eles.length; i++) {
      assert.ok(
        Math.abs(rt.points[i].ele - (100 + i)) <= 0.2,
        `${fmt}: idx ${i} ele=${rt.points[i].ele}`,
      );
    }
    assert.equal(detectIssues(rt).length, 0, `${fmt}: zero issues on re-parse`);
  }

  // Toggle OFF -> preserves exact raw spiked elevations across FIT, TCX, and GPX
  const pipeOff = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.deepEqual(
    pipeOff.keptPoints.map((p) => p.ele),
    eles,
  );
  for (const fmt of ['FIT', 'TCX', 'GPX']) {
    const out = encodeActivityFile(pipeOff.exportActivity, fmt, {
      enabledStreams: new Set(pipeOff.activeStreams),
    });
    const rt =
      fmt === 'FIT'
        ? parseFit(out.content, 'off.fit', 'off-f')
        : fmt === 'TCX'
          ? parseTcx(out.content, 'off.tcx', 'off-t')
          : parseGpx(out.content, 'off.gpx', 'off-g');
    assert.ok(
      Math.abs(rt.points[2].ele - 252) <= 0.2,
      `${fmt}: toggle OFF preserves raw spike`,
    );
    assert.ok(
      Math.abs(rt.points[5].ele - 305) <= 0.2,
      `${fmt}: toggle OFF preserves plateau spike`,
    );
  }
});

test('detects and flattens leading and trailing cold-start altitude bursts including drop-only trailing glitches', () => {
  // Leading 3-point cold-start offset [0, 0, 0] + trailing 2-point upward burst [800, 820]
  const bothEles = [0, 0, 0, 500, 501, 502, 503, 504, 505, 800, 820];
  const rawBoth = parseGpx(
    makeGpxWithElevations(bothEles, { stepSec: 1 }),
    'edge-bursts.gpx',
    'ele-edge',
  );
  const bothIssues = detectIssues(rawBoth);
  assert.equal(bothIssues.length, 1);
  assert.equal(bothIssues[0].type, 'elevation');
  assert.equal(bothIssues[0].spikeCount, 2);
  assert.equal(bothIssues[0].pointCount, 5);

  const pipeBoth = runSinglePipeline({
    loadedFiles: [{ raw: rawBoth, issues: bothIssues }],
    selectedRepairIds: new Set([bothIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    pipeBoth.keptPoints.map((p) => p.ele),
    [500, 500, 500, 500, 501, 502, 503, 504, 505, 505, 505],
  );
  const rtBoth = parseGpx(
    encodeActivityFile(pipeBoth.exportActivity, 'GPX', {
      enabledStreams: new Set(pipeBoth.activeStreams),
    }).content,
    'fixed.gpx',
    'rt-both',
  );
  assert.equal(detectIssues(rtBoth).length, 0);

  // Trailing drop-only glitch (fake loss, zero fake gain) -> metric & imperial drop wording
  const dropEles = [500, 500, 500, 500, 500, 100, 100];
  const rawDrop = parseGpx(
    makeGpxWithElevations(dropEles, { stepSec: 1 }),
    'trailing-drop.gpx',
    'ele-drop',
  );
  const dropIssues = detectIssues(rawDrop);
  assert.equal(dropIssues.length, 1);
  assert.equal(dropIssues[0].type, 'elevation');
  assert.equal(dropIssues[0].fakeGainMeters, 0);
  assert.equal(dropIssues[0].fakeLossMeters, 400);
  assert.match(dropIssues[0].describe(false), /400 m of fake elevation loss\./);
  assert.match(
    dropIssues[0].describe(true),
    /1312 ft of fake elevation loss\./,
  );

  const pipeDrop = runSinglePipeline({
    loadedFiles: [{ raw: rawDrop, issues: dropIssues }],
    selectedRepairIds: new Set([dropIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.deepEqual(
    pipeDrop.keptPoints.map((p) => p.ele),
    [500, 500, 500, 500, 500, 500, 500],
  );
});

test('does not false-positive on normal steep climbs, fast descents, boundary steps, or multi-segment transitions', () => {
  // 1. Steep 25% climb + fast 40% ski descent (~10 m/s vertical, 60 m over 6 s)
  const steepEles = [];
  for (let i = 0; i < 20; i++) steepEles.push(1000 + i * 10); // +10 m/5s = +2 m/s
  for (let i = 1; i <= 20; i++) steepEles.push(1190 - i * 50); // -50 m/5s = -10 m/s
  const steepRaw = parseGpx(
    makeGpxWithElevations(steepEles, { stepSec: 5, stepMeters: 125 }),
    'steep-ski.gpx',
    'steep1',
  );
  assert.equal(
    detectIssues(steepRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 2. Boundary: exactly 50 m in 1 s (threshold is > 50 m) and 60 m in 6 s (10 m/s detrended impulse, threshold is > 10 m/s)
  const boundary50 = parseGpx(
    makeGpxWithElevations([100, 100, 150, 100, 100], { stepSec: 1 }),
    'boundary-50.gpx',
    'b50',
  );
  assert.equal(
    detectIssues(boundary50).filter((i) => i.type === 'elevation').length,
    0,
  );

  const boundary10mps = parseGpx(
    makeGpxWithElevations([100, 100, 160, 100, 100], { stepSec: 6 }),
    'boundary-10.gpx',
    'b10',
  );
  assert.equal(
    detectIssues(boundary10mps).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 3. Multi-segment boundary jump (e.g., paused and drove up 400 m before starting seg 2)
  const multiSeg = parseGpx(
    makeGpxWithElevations([100, 101, 102, 103, 500, 501, 502, 503], {
      stepSec: 1,
      segments: [
        { start: 0, end: 4 },
        { start: 4, end: 8 },
      ],
    }),
    'multi-seg.gpx',
    'mseg',
  );
  assert.equal(
    detectIssues(multiSeg).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 4. Timestamp-less track: catches sharp vertical-wall spike, ignores sparse steep route
  const timelessSpike = parseGpx(
    makeGpxWithElevations([100, 101, 320, 103, 104], {
      withTimestamps: false,
      stepMeters: 10,
    }),
    'timeless-spike.gpx',
    'ts1',
  );
  const tsIssues = detectIssues(timelessSpike);
  assert.deepEqual(
    tsIssues.map((i) => i.type),
    ['elevation'],
  );

  // 5. Back-to-back mid-track spikes separated by one clean point and settling-tail mid-track spike
  const backToBack = parseGpx(
    makeGpxWithElevations([100, 101, 300, 103, 320, 105, 106], { stepSec: 1 }),
    'back-to-back.gpx',
    'b2b',
  );
  const b2bIssues = detectIssues(backToBack);
  assert.equal(b2bIssues.length, 1);
  assert.equal(b2bIssues[0].type, 'elevation');
  assert.equal(b2bIssues[0].spikeCount, 2);
  const b2bPipe = runSinglePipeline({
    loadedFiles: [{ raw: backToBack, issues: b2bIssues }],
    selectedRepairIds: new Set([b2bIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    b2bPipe.keptPoints.map((p) => p.ele),
    [100, 101, 102, 103, 104, 105, 106],
  );

  const settlingMid = parseGpx(
    makeGpxWithElevations([100, 101, 250, 130, 104, 105], { stepSec: 1 }),
    'settling-mid.gpx',
    'smid',
  );
  const smidIssues = detectIssues(settlingMid);
  assert.equal(smidIssues.length, 1);
  const smidPipe = runSinglePipeline({
    loadedFiles: [{ raw: settlingMid, issues: smidIssues }],
    selectedRepairIds: new Set([smidIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    smidPipe.keptPoints.map((p) => p.ele),
    [100, 101, 102, 103, 104, 105],
  );

  const sparseRoute = parseGpx(
    makeGpxWithElevations([1000, 1500, 2100, 1400, 900], {
      withTimestamps: false,
      stepMeters: 2500,
    }),
    'sparse-alpine.gpx',
    'ts2',
  );
  assert.equal(
    detectIssues(sparseRoute).filter((i) => i.type === 'elevation').length,
    0,
  );
});

test('elevation repair toggles independently of GPS jump repair and does not backfill spiked elevation from duplicates', () => {
  // GPS jump at idx 3, elevation spike at idx 7, duplicate point at idx 7 (also carrying the spike)
  const eles = [100, 101, 102, 103, 104, 105, 106, 350, 108, 109, 110];
  const raw = parseGpx(
    makeGpxWithElevations(eles, {
      stepSec: 1,
      stepMeters: 5,
      gpsSpikeAt: 3,
      duplicateAt: [7],
    }),
    'independent.gpx',
    'ind1',
  );
  const issues = detectIssues(raw);
  const jumpIssue = issues.find((i) => i.type === 'jump');
  const dupIssue = issues.find((i) => i.type === 'repeat');
  const eleIssue = issues.find((i) => i.type === 'elevation');
  assert.ok(jumpIssue && dupIssue && eleIssue);

  // Only elevation ON -> GPS jump & duplicate still present, elevation spike smoothed
  const eleOnly = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([eleIssue.id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.equal(eleOnly.keptPoints.length, raw.points.length);
  assert.equal(eleOnly.keptPoints[3].lat, raw.points[3].lat);
  assert.ok(eleOnly.keptPoints[7].ele < 110);

  // Only GPS jump ON -> GPS jump removed, elevation spike preserved
  const jumpOnly = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([jumpIssue.id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.equal(jumpOnly.keptPoints.length, raw.points.length - 1);
  assert.ok(jumpOnly.keptPoints.some((p) => p.ele === 350));

  // All three ON -> GPS jump & duplicate removed, elevation spike smoothed, clean re-parse
  const allOn = runSinglePipeline({
    loadedFiles: [{ raw, issues }],
    selectedRepairIds: new Set([jumpIssue.id, dupIssue.id, eleIssue.id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.equal(allOn.keptPoints.length, raw.points.length - 2);
  assert.ok(allOn.keptPoints.every((p) => p.ele <= 110));
  const rtAll = parseGpx(
    encodeActivityFile(allOn.exportActivity, 'GPX', {
      enabledStreams: new Set(allOn.activeStreams),
    }).content,
    'clean.gpx',
    'ind-rt',
  );
  assert.equal(detectIssues(rtAll).length, 0);
});

test('handles multi-step trailing plateaus, mid-track-before-trailing spikes, and stepped leading cold-starts cleanly', () => {
  // 1. Multi-step trailing plateau glitch: 100 -> 500 -> 500 -> 200
  const trailingPlateau = parseGpx(
    makeGpxWithElevations([100, 100, 100, 100, 100, 100, 500, 500, 200], {
      stepSec: 1,
    }),
    'trailing-plateau.gpx',
    'tp1',
  );
  const tpIssues = detectIssues(trailingPlateau);
  assert.equal(tpIssues.length, 1);
  assert.equal(tpIssues[0].type, 'elevation');
  assert.equal(tpIssues[0].spikeCount, 1);
  const tpPipe = runSinglePipeline({
    loadedFiles: [{ raw: trailingPlateau, issues: tpIssues }],
    selectedRepairIds: new Set([tpIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    tpPipe.keptPoints.map((p) => p.ele),
    [100, 100, 100, 100, 100, 100, 100, 100, 100],
  );
  const tpRt = parseGpx(
    encodeActivityFile(tpPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(tpPipe.activeStreams),
    }).content,
    'tp-fixed.gpx',
    'tp-rt',
  );
  assert.equal(detectIssues(tpRt).length, 0);

  // 2a. Mid-track spike ending immediately before a trailing spike
  const midBeforeTrailing = parseGpx(
    makeGpxWithElevations([100, 100, 100, 100, 100, 500, 100, 600], {
      stepSec: 1,
    }),
    'mid-before-trailing.gpx',
    'mbt1',
  );
  const mbtIssues = detectIssues(midBeforeTrailing);
  assert.equal(mbtIssues.length, 1);
  assert.equal(mbtIssues[0].type, 'elevation');
  const mbtPipe = runSinglePipeline({
    loadedFiles: [{ raw: midBeforeTrailing, issues: mbtIssues }],
    selectedRepairIds: new Set([mbtIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    mbtPipe.keptPoints.map((p) => p.ele),
    [100, 100, 100, 100, 100, 100, 100, 100],
  );
  const mbtRt = parseGpx(
    encodeActivityFile(mbtPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(mbtPipe.activeStreams),
    }).content,
    'mbt-fixed.gpx',
    'mbt-rt',
  );
  assert.equal(detectIssues(mbtRt).length, 0);

  // 2b. Alternating mid-track spikes ending in a trailing spike
  const alternating = parseGpx(
    makeGpxWithElevations([100, 300, 100, 300, 100, 300, 100, 300], {
      stepSec: 1,
    }),
    'alternating.gpx',
    'alt1',
  );
  const altIssues = detectIssues(alternating);
  assert.equal(altIssues.length, 1);
  assert.equal(altIssues[0].type, 'elevation');
  const altPipe = runSinglePipeline({
    loadedFiles: [{ raw: alternating, issues: altIssues }],
    selectedRepairIds: new Set([altIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    altPipe.keptPoints.map((p) => p.ele),
    [100, 100, 100, 100, 100, 100, 100, 100],
  );
  const altRt = parseGpx(
    encodeActivityFile(altPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(altPipe.activeStreams),
    }).content,
    'alt-fixed.gpx',
    'alt-rt',
  );
  assert.equal(detectIssues(altRt).length, 0);

  // 3. Stepped leading cold-start with repeated intermediate readings
  const steppedCold = parseGpx(
    makeGpxWithElevations([0, 200, 200, 500, 500, 500, 500, 500, 500, 500], {
      stepSec: 1,
    }),
    'stepped-cold-start.gpx',
    'sc1',
  );
  const scIssues = detectIssues(steppedCold);
  assert.equal(scIssues.length, 1);
  assert.equal(scIssues[0].type, 'elevation');
  assert.equal(scIssues[0].spikeCount, 1);
  assert.equal(scIssues[0].pointCount, 3);
  const scPipe = runSinglePipeline({
    loadedFiles: [{ raw: steppedCold, issues: scIssues }],
    selectedRepairIds: new Set([scIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    scPipe.keptPoints.map((p) => p.ele),
    [500, 500, 500, 500, 500, 500, 500, 500, 500, 500],
  );
  const scRt = parseGpx(
    encodeActivityFile(scPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(scPipe.activeStreams),
    }).content,
    'sc-fixed.gpx',
    'sc-rt',
  );
  assert.equal(detectIssues(scRt).length, 0);
});

test('does not false-positive on smooth high-speed vertical activities while still catching spikes during fast descents', () => {
  // 1. Sustained downhill skiing at -25 m/s (including start/finish mid-descent)
  const skiDescent = [];
  for (let i = 0; i < 30; i++) skiDescent.push(2500 - i * 25);
  const skiRaw = parseGpx(
    makeGpxWithElevations(skiDescent, { stepSec: 1, stepMeters: 30 }),
    'downhill-ski-25mps.gpx',
    'fast-ski',
  );
  assert.equal(
    detectIssues(skiRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 2. Sustained skydiving at -60 m/s (recording starting and ending mid-freefall)
  const skydive = [];
  for (let i = 0; i < 30; i++) skydive.push(4000 - i * 60);
  const skydiveRaw = parseGpx(
    makeGpxWithElevations(skydive, { stepSec: 1, stepMeters: 5 }),
    'skydive-60mps.gpx',
    'fast-skydive',
  );
  assert.equal(
    detectIssues(skydiveRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 3. Fast lift ascent (+20 m/s) and descent (-20 m/s) with 3-second sampling (60 m per step)
  const liftUp = [];
  for (let i = 0; i < 20; i++) liftUp.push(1000 + i * 60);
  const liftUpRaw = parseGpx(
    makeGpxWithElevations(liftUp, { stepSec: 3, stepMeters: 10 }),
    'fast-lift-up.gpx',
    'lift-up',
  );
  assert.equal(
    detectIssues(liftUpRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  const liftDown = [];
  for (let i = 0; i < 20; i++) liftDown.push(2200 - i * 60);
  const liftDownRaw = parseGpx(
    makeGpxWithElevations(liftDown, { stepSec: 3, stepMeters: 10 }),
    'fast-lift-down.gpx',
    'lift-down',
  );
  assert.equal(
    detectIssues(liftDownRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 4. Smooth transition: flat -> freefall acceleration (g=9.8 m/s^2) -> -60 m/s -> parachute opening -> -5 m/s canopy
  const skydiveFull = [4000, 4000, 4000];
  let ele = 4000;
  let vel = 0;
  // Accelerate smoothly from 0 to -60 m/s over 6 s
  for (let t = 1; t <= 6; t++) {
    vel = Math.max(-60, vel - 10);
    ele += vel;
    skydiveFull.push(ele);
  }
  // Sustained -60 m/s freefall for 15 s
  for (let t = 0; t < 15; t++) {
    ele -= 60;
    skydiveFull.push(ele);
  }
  // Parachute opening: decelerate smoothly from -60 to -5 m/s over 6 s
  for (let t = 1; t <= 6; t++) {
    vel = Math.min(-5, vel + 10);
    ele += vel;
    skydiveFull.push(ele);
  }
  // Canopy flight at -5 m/s for 10 s
  for (let t = 0; t < 10; t++) {
    ele -= 5;
    skydiveFull.push(ele);
  }
  const fullJumpRaw = parseGpx(
    makeGpxWithElevations(skydiveFull, { stepSec: 1, stepMeters: 5 }),
    'skydive-transition.gpx',
    'jump-full',
  );
  assert.equal(
    detectIssues(fullJumpRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 5. Leading smooth -25 m/s ski descent (3 s sampling = -75 m/step) transitioning into flat runout
  const skiToFlat = [];
  for (let i = 0; i < 15; i++) skiToFlat.push(2000 - i * 75);
  for (let i = 0; i < 20; i++) skiToFlat.push(950);
  const skiToFlatRaw = parseGpx(
    makeGpxWithElevations(skiToFlat, { stepSec: 3, stepMeters: 40 }),
    'ski-to-flat.gpx',
    'ski-flat',
  );
  assert.equal(
    detectIssues(skiToFlatRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 6. Real +150 m barometer spike DURING sustained -60 m/s skydiving IS caught and interpolated onto the -60 m/s trend
  const skydiveWithSpike = [4000, 3940, 3880, 3970, 3760, 3700, 3640, 3580];
  const spikeSkyRaw = parseGpx(
    makeGpxWithElevations(skydiveWithSpike, { stepSec: 1, stepMeters: 5 }),
    'skydive-with-spike.gpx',
    'sky-spike',
  );
  const skyIssues = detectIssues(spikeSkyRaw);
  assert.equal(skyIssues.length, 1);
  assert.equal(skyIssues[0].type, 'elevation');
  assert.equal(skyIssues[0].spikeCount, 1);
  const skyPipe = runSinglePipeline({
    loadedFiles: [{ raw: spikeSkyRaw, issues: skyIssues }],
    selectedRepairIds: new Set([skyIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    skyPipe.keptPoints.map((p) => p.ele),
    [4000, 3940, 3880, 3820, 3760, 3700, 3640, 3580],
  );
  const skyRt = parseGpx(
    encodeActivityFile(skyPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(skyPipe.activeStreams),
    }).content,
    'sky-fixed.gpx',
    'sky-rt',
  );
  assert.equal(detectIssues(skyRt).length, 0);

  // 7. Early index-1 barometer spike during sustained -60 m/s skydiving
  const earlySkySpike = parseGpx(
    makeGpxWithElevations([4000, 4090, 3880, 3820, 3760, 3700], {
      stepSec: 1,
      stepMeters: 5,
    }),
    'early-skydive-spike.gpx',
    'sky-early',
  );
  const earlySkyIssues = detectIssues(earlySkySpike);
  assert.equal(earlySkyIssues.length, 1);
  assert.equal(earlySkyIssues[0].type, 'elevation');
  assert.equal(earlySkyIssues[0].spikeCount, 1);
  const earlySkyPipe = runSinglePipeline({
    loadedFiles: [{ raw: earlySkySpike, issues: earlySkyIssues }],
    selectedRepairIds: new Set([earlySkyIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    earlySkyPipe.keptPoints.map((p) => p.ele),
    [4000, 3940, 3880, 3820, 3760, 3700],
  );
  const earlySkyRt = parseGpx(
    encodeActivityFile(earlySkyPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(earlySkyPipe.activeStreams),
    }).content,
    'early-sky-fixed.gpx',
    'sky-early-rt',
  );
  assert.equal(detectIssues(earlySkyRt).length, 0);

  // 8. Trailing barometer spike after sustained -60 m/s skydiving flattens only the trailing outlier
  const trailingSkySpike = parseGpx(
    makeGpxWithElevations([4000, 3940, 3880, 3820, 3760, 3700, 3640, 4200], {
      stepSec: 1,
      stepMeters: 5,
    }),
    'trailing-skydive-spike.gpx',
    'sky-trail',
  );
  const trailSkyIssues = detectIssues(trailingSkySpike);
  assert.equal(trailSkyIssues.length, 1);
  assert.equal(trailSkyIssues[0].type, 'elevation');
  assert.equal(trailSkyIssues[0].spikeCount, 1);
  const trailSkyPipe = runSinglePipeline({
    loadedFiles: [{ raw: trailingSkySpike, issues: trailSkyIssues }],
    selectedRepairIds: new Set([trailSkyIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    trailSkyPipe.keptPoints.map((p) => p.ele),
    [4000, 3940, 3880, 3820, 3760, 3700, 3640, 3640],
  );
  const trailSkyRt = parseGpx(
    encodeActivityFile(trailSkyPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(trailSkyPipe.activeStreams),
    }).content,
    'trailing-sky-fixed.gpx',
    'sky-trail-rt',
  );
  assert.equal(detectIssues(trailSkyRt).length, 0);

  // 9. Flat traverse into trailing fast ski descent (-25 m/s, dt=3 s) and trailing fast lift (+20 m/s, dt=3 s)
  const flatToSki = [
    ...Array(20).fill(2000),
    1925,
    1850,
    1775,
    1700,
    1625,
    1550,
  ];
  const flatToSkiRaw = parseGpx(
    makeGpxWithElevations(flatToSki, { stepSec: 3, stepMeters: 40 }),
    'flat-to-ski.gpx',
    'flat-ski',
  );
  assert.equal(
    detectIssues(flatToSkiRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  const flatToLift = [
    ...Array(20).fill(1000),
    1060,
    1120,
    1180,
    1240,
    1300,
    1360,
    1420,
    1480,
  ];
  const flatToLiftRaw = parseGpx(
    makeGpxWithElevations(flatToLift, { stepSec: 3, stepMeters: 15 }),
    'flat-to-lift.gpx',
    'flat-lift',
  );
  assert.equal(
    detectIssues(flatToLiftRaw).filter((i) => i.type === 'elevation').length,
    0,
  );

  // 10. Cold-start followed by a mid-track spike on a short track (candIdx === n - 1)
  const coldPlusMidFlat = parseGpx(
    makeGpxWithElevations([0, 500, 500, 500, 800, 500, 500, 500, 500, 500], {
      stepSec: 1,
    }),
    'cold-plus-mid-flat.gpx',
    'cpm-flat',
  );
  const cpmFlatIssues = detectIssues(coldPlusMidFlat);
  assert.equal(cpmFlatIssues.length, 1);
  assert.equal(cpmFlatIssues[0].type, 'elevation');
  assert.equal(cpmFlatIssues[0].spikeCount, 2);
  const cpmFlatPipe = runSinglePipeline({
    loadedFiles: [{ raw: coldPlusMidFlat, issues: cpmFlatIssues }],
    selectedRepairIds: new Set([cpmFlatIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    cpmFlatPipe.keptPoints.map((p) => p.ele),
    [500, 500, 500, 500, 500, 500, 500, 500, 500, 500],
  );
  const cpmFlatRt = parseGpx(
    encodeActivityFile(cpmFlatPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(cpmFlatPipe.activeStreams),
    }).content,
    'cpm-flat-fixed.gpx',
    'cpm-flat-rt',
  );
  assert.equal(detectIssues(cpmFlatRt).length, 0);

  const coldPlusMidRamp = parseGpx(
    makeGpxWithElevations(
      [0, 500, 504, 508, 512, 800, 520, 524, 528, 532, 536, 540],
      { stepSec: 1 },
    ),
    'cold-plus-mid-ramp.gpx',
    'cpm-ramp',
  );
  const cpmRampIssues = detectIssues(coldPlusMidRamp);
  assert.equal(cpmRampIssues.length, 1);
  assert.equal(cpmRampIssues[0].type, 'elevation');
  assert.equal(cpmRampIssues[0].spikeCount, 2);
  const cpmRampPipe = runSinglePipeline({
    loadedFiles: [{ raw: coldPlusMidRamp, issues: cpmRampIssues }],
    selectedRepairIds: new Set([cpmRampIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.deepEqual(
    cpmRampPipe.keptPoints.map((p) => p.ele),
    [500, 500, 504, 508, 512, 516, 520, 524, 528, 532, 536, 540],
  );
  const cpmRampRt = parseGpx(
    encodeActivityFile(cpmRampPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(cpmRampPipe.activeStreams),
    }).content,
    'cpm-ramp-fixed.gpx',
    'cpm-ramp-rt',
  );
  assert.equal(detectIssues(cpmRampRt).length, 0);

  // 11. Early spike at anchorIdx === 0 with settling tail extends cleanly to settled baseline
  const earlySettling = parseGpx(
    makeGpxWithElevations([55, 142.4, 70, 56, 56, 56, 56], { stepSec: 1 }),
    'early-settling.gpx',
    'es1',
  );
  const esIssues = detectIssues(earlySettling);
  assert.equal(esIssues.length, 1);
  assert.equal(esIssues[0].type, 'elevation');
  assert.equal(esIssues[0].spikeCount, 1);
  assert.equal(esIssues[0].pointCount, 2);
  const esPipe = runSinglePipeline({
    loadedFiles: [{ raw: earlySettling, issues: esIssues }],
    selectedRepairIds: new Set([esIssues[0].id]),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'GPX',
  });
  assert.equal(esPipe.keptPoints[0].ele, 55);
  assert.ok(esPipe.keptPoints[1].ele > 55 && esPipe.keptPoints[1].ele < 56);
  assert.ok(esPipe.keptPoints[2].ele > 55 && esPipe.keptPoints[2].ele < 56);
  assert.equal(esPipe.keptPoints[3].ele, 56);
  const esRt = parseGpx(
    encodeActivityFile(esPipe.exportActivity, 'GPX', {
      enabledStreams: new Set(esPipe.activeStreams),
    }).content,
    'es-fixed.gpx',
    'es-rt',
  );
  assert.equal(detectIssues(esRt).length, 0);
});

test('always applies FIT salvage repair alongside optional repairs and multi-file merges', () => {
  // Build a clean FIT with an invalid HR spike (255 bpm -> clamped 254) + duplicate timestamp,
  // then corrupt its file CRC so it triggers BOTH salvage and optional repairs.
  const baseGpx = makeGpx({
    startIso: '2026-06-10T08:00:00Z',
    count: 20,
    stepMeters: 25,
    stepSec: 5,
    spikeAt: 8,
    duplicateAt: [4],
  });
  const baseAct = parseGpx(baseGpx, 'base.gpx', 'b1');
  baseAct.points[2].hr = 0; // invalid HR dropout
  const cleanFitBytes = encodeActivityFile(baseAct, 'FIT', {
    enabledStreams: new Set(['heart', 'cadence', 'elevation', 'laps']),
  }).content;

  // Flip last byte to trigger bad-file-crc salvage
  const corruptBytes = new Uint8Array(cleanFitBytes);
  corruptBytes[corruptBytes.length - 1] ^= 0xff;

  const salvaged = parseFit(corruptBytes, 'corrupt-ride.fit', 'sf1');
  assert.ok(salvaged.salvage);
  assert.deepEqual(salvaged.salvage.reasons, ['bad-file-crc']);

  const issues = detectIssues(salvaged);
  assert.equal(issues[0].type, 'salvage');
  assert.equal(issues[0].title, 'Rebuild damaged FIT file');
  assert.equal(issues[0].required, true);
  assert.ok(issues.some((i) => i.type === 'jump'));
  assert.ok(issues.some((i) => i.type === 'repeat'));
  assert.ok(issues.some((i) => i.type === 'heart'));

  // Even when selectedRepairIds is empty, salvage is always counted as selected and never remaining
  const pipeOnlySalvage = runSinglePipeline({
    loadedFiles: [{ raw: salvaged, issues }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(pipeOnlySalvage.selectedFixCount, 1);
  assert.equal(
    pipeOnlySalvage.files[0].remainingIssues.length,
    issues.length - 1,
  );
  assert.ok(
    !pipeOnlySalvage.files[0].remainingIssues.some((i) => i.type === 'salvage'),
  );

  // Applying all fixes repairs salvage + jump + repeat + heart together cleanly
  const pipeAll = runSinglePipeline({
    loadedFiles: [{ raw: salvaged, issues }],
    selectedRepairIds: new Set(issues.map((i) => i.id)),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(pipeAll.selectedFixCount, issues.length);
  assert.equal(pipeAll.files[0].remainingIssues.length, 0);

  const rebuilt = encodeActivityFile(pipeAll.exportActivity, 'FIT', {
    enabledStreams: new Set(pipeAll.activeStreams),
  });
  const reparsed = parseFit(rebuilt.content, 'rebuilt.fit', 'sf-rt');
  assert.equal(reparsed.salvage, undefined);
  assert.equal(detectIssues(reparsed).length, 0);

  // Multi-file workflow: merging a salvaged FIT file with a healthy GPX file works cleanly
  const secondAct = parseGpx(
    makeGpx({
      startIso: '2026-06-10T08:10:00Z',
      count: 10,
      stepMeters: 25,
      stepSec: 5,
    }),
    'part2.gpx',
    'p2',
  );
  const merged = runSinglePipeline({
    loadedFiles: [
      { raw: salvaged, issues },
      { raw: secondAct, issues: detectIssues(secondAct) },
    ],
    selectedRepairIds: new Set(issues.map((i) => i.id)),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'FIT',
  });
  assert.equal(merged.files.length, 2);
  assert.equal(merged.pairs.length, 1);
  assert.equal(merged.pairs[0].type, 'pause');
  const mergedFit = encodeActivityFile(merged.exportActivity, 'FIT', {
    enabledStreams: new Set(merged.activeStreams),
  });
  const mergedRt = parseFit(mergedFit.content, 'merged.fit', 'm-rt');
  assert.equal(mergedRt.salvage, undefined);
  assert.ok(mergedRt.points.length > 20);
});

test('sanitizeExportBaseName sanitizes invalid characters, strips activity extensions, and returns empty for invalid inputs', () => {
  assert.equal(sanitizeExportBaseName('Morning Run'), 'Morning Run');
  assert.equal(sanitizeExportBaseName('  Morning   Run  '), 'Morning Run');
  assert.equal(sanitizeExportBaseName('morning_run.fit'), 'morning_run');
  assert.equal(sanitizeExportBaseName('morning_run.GPX'), 'morning_run');
  assert.equal(sanitizeExportBaseName('morning_run.tcx'), 'morning_run');
  assert.equal(sanitizeExportBaseName('5k.pb'), '5k.pb');
  assert.equal(
    sanitizeExportBaseName('2026/06/01: Alpe <d>Huez*?"|'),
    '2026_06_01_Alpe_d_Huez',
  );
  assert.equal(sanitizeExportBaseName('path\\to\\ride'), 'path_to_ride');
  assert.equal(
    sanitizeExportBaseName('..leading.and.trailing..'),
    'leading.and.trailing',
  );
  assert.equal(
    sanitizeExportBaseName('clean\x00control\x1f\tchars\n'),
    'cleancontrol chars',
  );
  assert.equal(sanitizeExportBaseName('CON'), 'CON_');
  assert.equal(sanitizeExportBaseName('nul.backup'), 'nul_.backup');
  assert.equal(sanitizeExportBaseName('CON.foo'), 'CON_.foo');
  assert.equal(sanitizeExportBaseName('CON .foo'), 'CON_.foo');
  assert.equal(sanitizeExportBaseName('com1   .tar.gz'), 'com1_.tar.gz');

  // Empty, whitespace-only, dots-only, extension-only, and all-invalid inputs return empty string
  assert.equal(sanitizeExportBaseName(''), '');
  assert.equal(sanitizeExportBaseName('   \t\n  '), '');
  assert.equal(sanitizeExportBaseName('...'), '');
  assert.equal(sanitizeExportBaseName('.fit'), '');
  assert.equal(sanitizeExportBaseName('  .GPX  '), '');
  assert.equal(sanitizeExportBaseName('///'), '');
  assert.equal(sanitizeExportBaseName('<>:"/\\|?*'), '');
  assert.equal(sanitizeExportBaseName('/../'), '');

  // Excessively long ASCII, multi-byte CJK, and emoji names truncate safely by UTF-8 bytes
  // without splitting surrogate pairs or exceeding cross-OS filename limits
  const hasLoneSurrogate = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next < 0xdc00 || next > 0xdfff) return true;
        i++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  const veryLong = 'a'.repeat(250);
  const sanitizedLong = sanitizeExportBaseName(veryLong);
  assert.ok(sanitizedLong.length > 0);
  assert.ok(Buffer.byteLength(sanitizedLong, 'utf8') <= 180);

  const longCjk = '山'.repeat(180);
  const sanitizedCjk = sanitizeExportBaseName(longCjk);
  assert.equal(sanitizedCjk, '山'.repeat(60));
  assert.equal(Buffer.byteLength(sanitizedCjk, 'utf8'), 180);
  assert.equal(hasLoneSurrogate(sanitizedCjk), false);

  const longEmoji = 'a' + '🏃'.repeat(100);
  const sanitizedEmoji = sanitizeExportBaseName(longEmoji);
  assert.equal(sanitizedEmoji, 'a' + '🏃'.repeat(44));
  assert.equal(Buffer.byteLength(sanitizedEmoji, 'utf8'), 177);
  assert.equal(hasLoneSurrogate(sanitizedEmoji), false);

  const longReserved = 'CON.' + '山'.repeat(80);
  const sanitizedReserved = sanitizeExportBaseName(longReserved);
  assert.ok(sanitizedReserved.startsWith('CON_.'));
  assert.ok(Buffer.byteLength(sanitizedReserved, 'utf8') <= 180);
  assert.equal(hasLoneSurrogate(sanitizedReserved), false);
});

test('deduplicateFilename handles exact, chained, and case-insensitive collisions deterministically', () => {
  const seen = new Set();
  assert.equal(deduplicateFilename('run.fit', seen), 'run.fit');
  assert.equal(deduplicateFilename('run.fit', seen), 'run_2.fit');
  assert.equal(deduplicateFilename('RUN.FIT', seen), 'RUN_3.FIT');
  assert.equal(deduplicateFilename('run_2.fit', seen), 'run_2_2.fit');
  assert.equal(deduplicateFilename('other.gpx', seen), 'other.gpx');
});

test('computePipeline applies sanitized customBaseName, updates extensions across formats, and deduplicates multi-activity collisions', () => {
  const raw = parseGpx(
    makeGpx({ count: 40, stepMeters: 50, stepSec: 5 }),
    'long-ride.gpx',
    'f1',
  );

  // Single activity with custom base name and format switching
  const singleFit = computePipeline({
    loadedFiles: [{ raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 1500 }],
        customBaseName: 'Tempo/Run: AM.gpx',
      },
    ],
    exportFormat: 'FIT',
  });
  assert.equal(
    singleFit.nonEmptyActivities[0].outputFilename,
    'Tempo_Run_AM.fit',
  );
  assert.equal(singleFit.nonEmptyActivities[0].outputBaseName, 'Tempo_Run_AM');

  const singleTcx = computePipeline({
    loadedFiles: [{ raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 1500 }],
        customBaseName: 'Tempo/Run: AM.gpx',
      },
    ],
    exportFormat: 'TCX',
  });
  assert.equal(
    singleTcx.nonEmptyActivities[0].outputFilename,
    'Tempo_Run_AM.tcx',
  );

  // Empty/all-invalid customBaseName falls back cleanly to default generated name
  const fallback = computePipeline({
    loadedFiles: [{ raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 1500 }],
        customBaseName: '///???',
      },
    ],
    exportFormat: 'GPX',
  });
  assert.equal(
    fallback.nonEmptyActivities[0].outputFilename,
    'long-ride_edited.gpx',
  );

  // Multi-activity colliding custom names (including case-insensitive) deduplicate deterministically
  const multi = computePipeline({
    loadedFiles: [{ raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [
      {
        id: 'act-1',
        slices: [{ id: 's1', fileId: 'f1', trimStart: 0, trimEnd: 600 }],
        customBaseName: 'Track',
      },
      {
        id: 'act-2',
        slices: [{ id: 's2', fileId: 'f1', trimStart: 600, trimEnd: 1200 }],
        customBaseName: 'track',
      },
      {
        id: 'act-3',
        slices: [{ id: 's3', fileId: 'f1', trimStart: 1200, trimEnd: 1800 }],
        customBaseName: 'track',
      },
    ],
    exportFormat: 'FIT',
  });
  assert.deepEqual(
    multi.nonEmptyActivities.map((a) => a.outputFilename),
    ['Track.fit', 'track_2.fit', 'track_3.fit'],
  );
  assert.deepEqual(
    multi.nonEmptyActivities.map((a) => a.outputBaseName),
    ['Track', 'track_2', 'track_3'],
  );
  // ZIP filename remains automatic
  assert.equal(multi.zipFilename, 'long-ride_activities.zip');
});

test('appending a recording reuses earlier profiles and changing repairs invalidates only the affected file', () => {
  const load = (id) => {
    const raw = parseGpx(
      makeGpx({ duplicateAt: [4], spikeAt: 15 }),
      id + '.gpx',
      id,
    );
    return { raw, issues: detectIssues(raw) };
  };
  const a = load('a'),
    b = load('b');
  const input = {
    loadedFiles: [a],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    activities: [],
    exportFormat: 'GPX',
  };
  const first = computePipeline(input);
  assert.ok(first.fileElevationProfiles.a);
  input.loadedFiles.push(b);
  const both = computePipeline({ ...input, previous: first });
  assert.equal(both.files[0], first.files[0]);
  assert.equal(both.fileElevationProfiles.a, first.fileElevationProfiles.a);

  let previous = both;
  for (const type of ['jump', 'repeat']) {
    const fix = a.issues.find((issue) => issue.type === type);
    assert.ok(fix);
    input.selectedRepairIds = new Set([fix.id]);
    const next = computePipeline({ ...input, previous });
    assert.notEqual(
      next.fileElevationProfiles.a,
      previous.fileElevationProfiles.a,
    );
    assert.equal(
      next.fileElevationProfiles.b,
      previous.fileElevationProfiles.b,
    );
    assert.deepEqual(next, computePipeline(input));
    previous = next;
  }
});
