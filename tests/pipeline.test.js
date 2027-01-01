import test from 'node:test';
import assert from 'node:assert/strict';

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
  const pipeOff = computePipeline({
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
  const pipeOn = computePipeline({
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
  const pipe = computePipeline({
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
  const clamped = computePipeline({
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

  const pipe = computePipeline({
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
  const toTcx = computePipeline({
    loadedFiles: [{ raw: f1Raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.deepEqual(toTcx.lostStreams, ['power']);

  // Disabling power clears TCX warning completely
  const toTcxNoPower = computePipeline({
    loadedFiles: [{ raw: f1Raw, issues: [] }],
    selectedRepairIds: new Set(),
    disabledStreams: new Set(['power']),
    trimStart: 0,
    trimEnd: Infinity,
    exportFormat: 'TCX',
  });
  assert.deepEqual(toTcxNoPower.lostStreams, []);

  // Choosing GPX warns about power, calories, laps
  const toGpx = computePipeline({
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

  const pipe = computePipeline({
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
  const oooPipe = computePipeline({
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
  const offPipe = computePipeline({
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
  const onPipe = computePipeline({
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
  const pipe = computePipeline({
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

test('detects isolated HR dropouts (0 and <30 bpm) and extreme spikes (>220 bpm), preserves trackpoints, and recalculates averages across FIT, TCX, and GPX', () => {
  // Boundary values 30 and 220 must be treated as valid; 0, 29, 15, 221, 245 are invalid
  const hrSeries = [140, 0, 15, 29, 30, 150, 220, 221, 245, 160];
  const raw = parseTcx(makeTcxWithHr(hrSeries), 'hr-glitches.tcx', 'hr1');
  const issues = detectIssues(raw);

  assert.equal(issues.length, 1);
  assert.equal(issues[0].type, 'heart');
  assert.equal(issues[0].invalidCount, 5);
  assert.equal(issues[0].allInvalid, false);
  assert.equal(issues[0].zeroCount, 1);
  assert.equal(issues[0].lowCount, 2);
  assert.equal(issues[0].highCount, 2);
  assert.match(issues[0].describe(false), /^5 heart rate readings/);

  // Valid remaining values: [140, 30, 150, 220, 160] -> avg = 140, max = 220
  const pipeOn = computePipeline({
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
    [140, null, null, null, 30, 150, 220, null, null, 160],
  );
  assert.ok(
    pipeOn.availableStreams.includes('heart'),
    'Heart stream remains available when valid readings remain',
  );
  assert.equal(pipeOn.keptLaps[0].avgHr, 140);
  assert.equal(pipeOn.keptLaps[0].maxHr, 220);

  // Round-trip FIT
  const fitOut = encodeActivityFile(pipeOn.exportActivity, 'FIT', {
    enabledStreams: new Set(pipeOn.activeStreams),
  });
  const rtFit = parseFit(fitOut.content, 'rt.fit', 'rt-fit');
  assert.equal(rtFit.points.length, hrSeries.length);
  assert.deepEqual(
    rtFit.points.map((p) => p.hr),
    [140, null, null, null, 30, 150, 220, null, null, 160],
  );
  assert.equal(rtFit.laps[0].avgHr, 140);
  assert.equal(rtFit.laps[0].maxHr, 220);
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
    [140, null, null, null, 30, 150, 220, null, null, 160],
  );
  assert.equal(rtTcx.laps[0].avgHr, 140);
  assert.equal(rtTcx.laps[0].maxHr, 220);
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
    [140, null, null, null, 30, 150, 220, null, null, 160],
  );
  assert.ok(rtGpx.availableStreams.includes('heart'));
  assert.equal(detectIssues(rtGpx).length, 0);

  // Toggle OFF preserves raw values and streams across FIT, TCX, and GPX
  const pipeOff = computePipeline({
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
  assert.deepEqual(
    fitOff.points.map((p) => p.hr),
    hrSeries,
  );
  assert.equal(fitOff.laps[0].maxHr, 245);

  const tcxOff = parseTcx(
    encodeActivityFile(pipeOff.exportActivity, 'TCX', {
      enabledStreams: new Set(pipeOff.activeStreams),
    }).content,
    'off.tcx',
    'off-tcx',
  );
  assert.equal(tcxOff.points[2].hr, 15);
  assert.equal(tcxOff.points[8].hr, 245);
  assert.equal(tcxOff.laps[0].maxHr, 245);

  const gpxOff = parseGpx(
    encodeActivityFile(pipeOff.exportActivity, 'GPX', {
      enabledStreams: new Set(pipeOff.activeStreams),
    }).content,
    'off.gpx',
    'off-gpx',
  );
  assert.equal(gpxOff.points[2].hr, 15);
  assert.equal(gpxOff.points[8].hr, 245);
});

test('all-zero and fully invalid HR streams drop heart from availableStreams and omit HR across FIT, TCX, and GPX', () => {
  // Multi-lap activity where lap 1 is all 0 bpm and lap 2 is all impossible spikes (245 bpm)
  const hrSeries = [0, 0, 0, 0, 245, 245, 245, 245];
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

  // Repair ON -> availableStreams drops 'heart', laps clear avgHr/maxHr
  const pipeOn = computePipeline({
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
  const pipeOff = computePipeline({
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
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>245.5</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>
      </trkpt>
      <trkpt lat="37.7751" lon="-122.4194">
        <time>2026-06-05T08:00:05Z</time>
        <extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>245.5</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions>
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

  // Enable repeat + heart, keep number OFF -> cleared point must stay null even on FIT export
  const pipe = computePipeline({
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
  // Lap 1: [140, 240, 160] -> valid [140, 160] => avg 150, max 160
  // Lap 2: [0, 0, 0] -> all cleared => avg null, max null
  const hrSeries = [140, 240, 160, 0, 0, 0];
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

  const pipe = computePipeline({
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
  assert.equal(initial.hasAnyOverlap, true);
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
      resolved.hasAnyOverlap,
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
  assert.equal(snappedOv.hasAnyOverlap, false);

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
