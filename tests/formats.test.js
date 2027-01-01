import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  encodeActivityFile,
  encodeFit,
  encodeGpx,
  encodeTcx,
  parseActivityFile,
  parseFit,
  parseGpx,
  parseTcx,
} from '../src/formats/index.ts';
import {
  BASE_TYPE,
  MESG_NUM,
  fitCrc16,
  msToFitTimestamp,
} from '../src/formats/fit-constants.ts';
import { childElements, firstChild, parseXmlRoot } from './xml-test-util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('parses official Garmin FIT SDK Activity.fit matching Activity.csv', () => {
  const fitPath = path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit');
  const buf = fs.readFileSync(fitPath);
  const act = parseFit(buf, 'Activity.fit', 'sdk-sample');

  assert.equal(act.format, 'FIT');
  assert.equal(act.points.length, 3601);
  assert.ok(
    Math.abs(act.totalDistance - 3600) < 1,
    `Expected ~3600 m, got ${act.totalDistance}`,
  );
  assert.equal(act.durationMs, 3601000);
  assert.equal(act.laps.length, 1);
  assert.equal(act.hasGps, true);
  assert.equal(act.hasTimestamps, true);
  assert.ok(act.availableStreams.includes('heart'));
  assert.ok(act.availableStreams.includes('cadence'));
  assert.ok(act.availableStreams.includes('power'));
  assert.ok(act.availableStreams.includes('elevation'));
  assert.ok(act.availableStreams.includes('laps'));

  // Spot check first and last record values against Activity.csv
  assert.equal(act.points[0].hr, 126);
  assert.equal(act.points[0].cad, 0);
  assert.equal(act.points[0].power, 150);
  assert.equal(act.points[0].ele, 127);
  assert.equal(act.points[3600].dist, 3600);
  assert.equal(act.points[3600].ele, 97);
  assert.equal(act.points[3600].hr, 126);
});

test('round-trips official Activity.fit -> FIT, TCX, and GPX with spec compliance', () => {
  const fitPath = path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit');
  const orig = parseFit(fs.readFileSync(fitPath), 'Activity.fit', 'sdk-sample');

  // 1. FIT -> FIT
  const fitBytes = encodeFit(orig, {
    enabledStreams: new Set([
      'heart',
      'cadence',
      'power',
      'elevation',
      'calories',
      'laps',
    ]),
  });
  // Verify 14-byte header, .FIT signature, header CRC, and file CRC
  assert.equal(fitBytes[0], 14);
  assert.equal(
    String.fromCharCode(fitBytes[8], fitBytes[9], fitBytes[10], fitBytes[11]),
    '.FIT',
  );
  const view = new DataView(
    fitBytes.buffer,
    fitBytes.byteOffset,
    fitBytes.byteLength,
  );
  assert.equal(view.getUint16(12, true), fitCrc16(fitBytes, 0, 12));
  assert.equal(
    view.getUint16(fitBytes.length - 2, true),
    fitCrc16(fitBytes, 0, fitBytes.length - 2),
  );

  const reparsedFit = parseFit(fitBytes, 'out.fit', 'out');
  assert.equal(reparsedFit.points.length, 3601);
  assert.ok(Math.abs(reparsedFit.totalDistance - 3600) < 1);
  assert.equal(reparsedFit.points[0].hr, 126);
  assert.equal(reparsedFit.points[0].power, 150);
  assert.equal(reparsedFit.points[0].ele, 127);

  // 2. FIT -> TCX (verify schema element order & values)
  const tcxXml = encodeTcx(orig, {
    enabledStreams: new Set([
      'heart',
      'cadence',
      'elevation',
      'calories',
      'laps',
    ]),
  });
  const tcxRoot = parseXmlRoot(tcxXml);
  assert.equal(tcxRoot.localName, 'TrainingCenterDatabase');
  const tcxAct = firstChild(firstChild(tcxRoot, 'Activities'), 'Activity');
  assert.ok(
    ['Running', 'Biking', 'Other'].includes(tcxAct.getAttribute('Sport')),
  );
  const tcxLap = firstChild(tcxAct, 'Lap');
  const lapChildNames = childElements(tcxLap).map((c) => c.localName);
  const expectedLapOrder = [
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
  let lastPos = -1;
  for (const name of lapChildNames) {
    const idx = expectedLapOrder.indexOf(name);
    assert.ok(idx >= 0, `Unexpected Lap child: ${name}`);
    assert.ok(idx >= lastPos, `Lap child out of XSD sequence order: ${name}`);
    lastPos = idx;
  }

  const reparsedTcx = parseTcx(tcxXml, 'out.tcx', 'out-tcx');
  assert.equal(reparsedTcx.points.length, 3601);
  assert.ok(Math.abs(reparsedTcx.totalDistance - 3600) < 1);
  assert.equal(reparsedTcx.points[0].hr, 126);
  // Power is intentionally omitted on TCX export per SPEC.md / DESIGN.md
  assert.equal(reparsedTcx.points[0].power, null);

  // 3. FIT -> GPX (verify GPX 1.1 schema compliance)
  const gpxXml = encodeGpx(orig, {
    enabledStreams: new Set(['heart', 'cadence', 'elevation']),
  });
  const gpxRoot = parseXmlRoot(gpxXml);
  assert.equal(gpxRoot.localName, 'gpx');
  assert.equal(gpxRoot.getAttribute('version'), '1.1');
  assert.ok(gpxRoot.getAttribute('creator'));
  const reparsedGpx = parseGpx(gpxXml, 'out.gpx', 'out-gpx');
  assert.equal(reparsedGpx.points.length, 3601);
  assert.equal(reparsedGpx.points[0].hr, 126);
  assert.equal(reparsedGpx.points[0].cad, 0);
  assert.equal(reparsedGpx.points[0].ele, 127);
});

test('handles corrupt, truncated, empty, and unsupported files gracefully', () => {
  assert.throws(
    () => parseActivityFile(new Uint8Array([1, 2, 3]), 'notes.csv', 'bad-1'),
    /Only FIT, GPX, and TCX files are supported/,
  );
  assert.throws(
    () => parseActivityFile(new Uint8Array([]), 'empty.fit', 'bad-2'),
    /empty/i,
  );
  assert.throws(() => parseActivityFile('', 'empty.gpx', 'bad-3'), /empty/i);
  assert.throws(
    () => parseActivityFile('<gpx><trk><trkseg><trkpt', 'broken.gpx', 'bad-4'),
    /Couldn't open broken\.gpx/,
  );
  assert.throws(
    () =>
      parseActivityFile(
        '<html><body>not gpx</body></html>',
        'page.gpx',
        'bad-5',
      ),
    /Expected a GPX file/,
  );
  assert.throws(
    () =>
      parseActivityFile('<gpx version="1.1"></gpx>', 'nopoints.gpx', 'bad-6'),
    /No trackpoints/,
  );

  // Unsalvageable truncated FIT file (cut before any valid trackpoints) still throws cleanly
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  assert.throws(
    () => parseFit(fitBuf.subarray(0, 120), 'early-trunc.fit', 'trunc-early'),
    /ends early/i,
  );
  assert.throws(
    () => parseFit(new Uint8Array(64).fill(0xab), 'garbage.fit', 'garbage'),
    /header size is invalid|not appear to be a valid FIT/i,
  );

  // Truncated FIT file WITH valid trackpoints (cut mid-record at byte 500) salvages 7 complete points
  const salvagedTrunc = parseFit(
    fitBuf.subarray(0, 500),
    'evening.fit',
    'trunc',
  );
  assert.equal(salvagedTrunc.points.length, 7);
  assert.deepEqual(salvagedTrunc.salvage?.reasons, ['unexpected-eof']);
  assert.equal(salvagedTrunc.salvage?.recoveredPoints, 7);

  // Corrupted byte inside FIT file (CRC mismatch) salvages all 3601 valid trackpoints
  const corrupted = new Uint8Array(fitBuf);
  corrupted[100] ^= 0xff;
  const salvagedCrc = parseFit(corrupted, 'damaged.fit', 'crc');
  assert.equal(salvagedCrc.points.length, 3601);
  assert.deepEqual(salvagedCrc.salvage?.reasons, ['bad-file-crc']);

  // Re-exporting a salvaged FIT file produces a clean FIT that strictly parses with no salvage flag
  const rebuiltFit = encodeFit(salvagedTrunc, {
    enabledStreams: new Set(salvagedTrunc.availableStreams),
  });
  const strictReparse = parseFit(rebuiltFit, 'rebuilt.fit', 'strict');
  assert.equal(strictReparse.points.length, 7);
  assert.equal(strictReparse.salvage, undefined);
});

test('handles indoor no-GPS TCX and FIT activities without crashing', () => {
  const indoorTcx = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Biking">
      <Id>2026-06-01T08:00:00Z</Id>
      <Lap StartTime="2026-06-01T08:00:00Z">
        <TotalTimeSeconds>180</TotalTimeSeconds>
        <DistanceMeters>1500</DistanceMeters>
        <Calories>45</Calories>
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
        <Track>
          <Trackpoint>
            <Time>2026-06-01T08:00:00Z</Time>
            <DistanceMeters>0</DistanceMeters>
            <HeartRateBpm><Value>130</Value></HeartRateBpm>
            <Cadence>85</Cadence>
          </Trackpoint>
          <Trackpoint>
            <Time>2026-06-01T08:01:30Z</Time>
            <DistanceMeters>750</DistanceMeters>
            <HeartRateBpm><Value>145</Value></HeartRateBpm>
            <Cadence>90</Cadence>
          </Trackpoint>
          <Trackpoint>
            <Time>2026-06-01T08:03:00Z</Time>
            <DistanceMeters>1500</DistanceMeters>
            <HeartRateBpm><Value>150</Value></HeartRateBpm>
            <Cadence>88</Cadence>
          </Trackpoint>
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>`;

  const act = parseTcx(indoorTcx, 'trainer.tcx', 'indoor');
  assert.equal(act.hasGps, false);
  assert.equal(act.hasTimestamps, true);
  assert.equal(act.totalDistance, 1500);
  assert.equal(act.totalCalories, 45);
  assert.deepEqual(act.availableStreams, [
    'heart',
    'cadence',
    'calories',
    'laps',
  ]);

  // Export indoor activity to FIT and re-parse
  const fitOut = encodeActivityFile(act, 'FIT', {
    enabledStreams: new Set(act.availableStreams),
  });
  const fromFit = parseFit(fitOut.content, 'trainer_edited.fit', 'indoor-fit');
  assert.equal(fromFit.hasGps, false);
  assert.equal(fromFit.totalDistance, 1500);
  assert.equal(fromFit.points[1].hr, 145);
  assert.equal(fromFit.points[1].cad, 90);
});

test('handles GPX with missing timestamps', () => {
  const noTimeGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Morning Walk</name>
    <trkseg>
      <trkpt lat="37.7749" lon="-122.4194"><ele>20</ele></trkpt>
      <trkpt lat="37.7759" lon="-122.4194"><ele>25</ele></trkpt>
      <trkpt lat="37.7769" lon="-122.4194"><ele>30</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

  const act = parseGpx(noTimeGpx, 'morning.gpx', 'notime');
  assert.equal(act.hasTimestamps, false);
  assert.equal(act.durationMs, null);
  assert.ok(act.totalDistance > 200 && act.totalDistance < 250);

  // Exporting back to GPX omits <time> cleanly
  const outGpx = encodeGpx(act, { enabledStreams: new Set(['elevation']) });
  assert.ok(!outGpx.includes('<time>'));

  // Exporting to TCX synthesizes valid timestamps so XSD <Time> requirement is met
  const outTcx = encodeTcx(act, { enabledStreams: new Set(['elevation']) });
  assert.ok(outTcx.includes('<Time>2020-01-01T00:00:00Z</Time>'));
  const reparsed = parseTcx(outTcx, 'morning_edited.tcx', 'reparsed');
  assert.equal(reparsed.points.length, 3);
});

test('detects nonstandard float32 in integer fields in FIT files', () => {
  // Build a minimal valid FIT file where session.num_laps (fnum 26) is encoded as float32 = 1.5
  const startTs = msToFitTimestamp(Date.UTC(2026, 4, 1, 9, 0, 0));
  const data = [];
  const pushU16 = (v) => data.push(v & 0xff, (v >> 8) & 0xff);
  const pushU32 = (v) =>
    data.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  const pushF32 = (v) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setFloat32(0, v, true);
    data.push(...new Uint8Array(b));
  };

  // file_id def + data
  data.push(0x40, 0, 0);
  pushU16(MESG_NUM.FILE_ID);
  data.push(2);
  data.push(0, 1, BASE_TYPE.ENUM, 1, 2, BASE_TYPE.UINT16);
  data.push(0x00, 4);
  pushU16(255);

  // record def + 2 records
  data.push(0x41, 0, 0);
  pushU16(MESG_NUM.RECORD);
  data.push(2);
  data.push(253, 4, BASE_TYPE.UINT32, 5, 4, BASE_TYPE.UINT32);
  data.push(0x01);
  pushU32(startTs);
  pushU32(0);
  data.push(0x01);
  pushU32(startTs + 60);
  pushU32(50000); // 500m

  // session def with num_laps (26) as FLOAT32!
  data.push(0x42, 0, 0);
  pushU16(MESG_NUM.SESSION);
  data.push(3);
  data.push(
    253,
    4,
    BASE_TYPE.UINT32,
    2,
    4,
    BASE_TYPE.UINT32,
    26,
    4,
    BASE_TYPE.FLOAT32,
  );
  data.push(0x02);
  pushU32(startTs + 60);
  pushU32(startTs);
  pushF32(1.5);

  const dataBytes = new Uint8Array(data);
  const out = new Uint8Array(14 + dataBytes.length + 2);
  const view = new DataView(out.buffer);
  out[0] = 14;
  out[1] = 0x20;
  view.setUint16(2, 2195, true);
  view.setUint32(4, dataBytes.length, true);
  out[8] = 0x2e;
  out[9] = 0x46;
  out[10] = 0x49;
  out[11] = 0x54;
  view.setUint16(12, fitCrc16(out, 0, 12), true);
  out.set(dataBytes, 14);
  view.setUint16(
    14 + dataBytes.length,
    fitCrc16(out, 0, 14 + dataBytes.length),
    true,
  );

  const act = parseFit(out, 'float-lap.fit', 'f1');
  assert.equal(act.floatFindings.length, 1);
  assert.equal(act.floatFindings[0].field, 'numLaps');
  assert.equal(act.floatFindings[0].sampleValue, '1.5');
});

test('decodes FIT compressed timestamp headers with 32-second rollover and big-endian definitions', () => {
  // Base timestamp whose low 5 bits = 29 (0x1D); next compressed offset = 2 -> rollover (+0x20) -> +5s!
  const baseFitTs =
    (msToFitTimestamp(Date.UTC(2026, 5, 1, 10, 0, 0)) & 0xffffffe0) | 29;
  const data = [];
  const pushU16BE = (v) => data.push((v >> 8) & 0xff, v & 0xff);
  const pushU32BE = (v) =>
    data.push((v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);

  // file_id (local 0, big-endian arch=1)
  data.push(0x40, 0, 1);
  pushU16BE(MESG_NUM.FILE_ID);
  data.push(2);
  data.push(0, 1, BASE_TYPE.ENUM, 1, 2, BASE_TYPE.UINT16);
  data.push(0x00, 4);
  pushU16BE(1);

  // record def (local 1, big-endian) with timestamp + distance
  data.push(0x41, 0, 1);
  pushU16BE(MESG_NUM.RECORD);
  data.push(2);
  data.push(253, 4, BASE_TYPE.UINT32, 5, 4, BASE_TYPE.UINT32);
  // record 1 (normal header, full timestamp)
  data.push(0x01);
  pushU32BE(baseFitTs);
  pushU32BE(0);

  // record def (local 2, big-endian) with distance only (for compressed timestamp header)
  data.push(0x42, 0, 1);
  pushU16BE(MESG_NUM.RECORD);
  data.push(1);
  data.push(5, 4, BASE_TYPE.UINT32);
  // record 2: compressed header: bit7=1, local=2 (0x40), offset=31 (0x1F) -> +2s
  data.push(0x80 | (2 << 5) | 31);
  pushU32BE(1000); // 10 m
  // record 3: compressed header: bit7=1, local=2, offset=2 (rollover!) -> +3s from 31 => +5s total
  data.push(0x80 | (2 << 5) | 2);
  pushU32BE(2500); // 25 m

  const dataBytes = new Uint8Array(data);
  const out = new Uint8Array(14 + dataBytes.length + 2);
  const view = new DataView(out.buffer);
  out[0] = 14;
  out[1] = 0x20;
  view.setUint16(2, 2195, true);
  view.setUint32(4, dataBytes.length, true);
  out[8] = 0x2e;
  out[9] = 0x46;
  out[10] = 0x49;
  out[11] = 0x54;
  view.setUint16(12, fitCrc16(out, 0, 12), true);
  out.set(dataBytes, 14);
  view.setUint16(
    14 + dataBytes.length,
    fitCrc16(out, 0, 14 + dataBytes.length),
    true,
  );

  const act = parseFit(out, 'compressed-be.fit', 'cbe');
  assert.equal(act.points.length, 3);
  assert.equal(act.points[1].time - act.points[0].time, 2000);
  assert.equal(act.points[2].time - act.points[0].time, 5000);
  assert.equal(act.totalDistance, 25);
});

test('decodes FIT SESSION and LAP messages with more than 32 fields', () => {
  const startTs = msToFitTimestamp(Date.UTC(2026, 5, 1, 9, 0, 0));
  const data = [];
  const pushU16 = (v) => data.push(v & 0xff, (v >> 8) & 0xff);
  const pushU32 = (v) =>
    data.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);

  // file_id (local 0)
  data.push(0x40, 0, 0);
  pushU16(MESG_NUM.FILE_ID);
  data.push(1);
  data.push(0, 1, BASE_TYPE.ENUM);
  data.push(0x00, 4);

  // LAP with 35 padding fields (field nums 50..84) BEFORE key fields (start_time, timer, dist, cal, avgHr)
  const lapFieldDefs = [];
  for (let i = 0; i < 35; i++) lapFieldDefs.push([50 + i, 1, BASE_TYPE.UINT8]);
  lapFieldDefs.push(
    [253, 4, BASE_TYPE.UINT32],
    [2, 4, BASE_TYPE.UINT32],
    [8, 4, BASE_TYPE.UINT32],
    [9, 4, BASE_TYPE.UINT32],
    [11, 2, BASE_TYPE.UINT16],
    [15, 1, BASE_TYPE.UINT8],
  );
  data.push(0x41, 0, 0);
  pushU16(MESG_NUM.LAP);
  data.push(lapFieldDefs.length);
  for (const [n, sz, bt] of lapFieldDefs) data.push(n, sz, bt);
  data.push(0x01);
  for (let i = 0; i < 35; i++) data.push(1);
  pushU32(startTs + 300); // timestamp
  pushU32(startTs); // start_time
  pushU32(300_000); // total_timer_time (300 s)
  pushU32(100_000); // total_distance (1000 m)
  pushU16(120); // calories
  data.push(155); // avg_heart_rate

  // SESSION with 35 padding fields BEFORE sport, total_timer_time, total_calories
  const sessFieldDefs = [];
  for (let i = 0; i < 35; i++) sessFieldDefs.push([50 + i, 1, BASE_TYPE.UINT8]);
  sessFieldDefs.push(
    [253, 4, BASE_TYPE.UINT32],
    [5, 1, BASE_TYPE.ENUM],
    [8, 4, BASE_TYPE.UINT32],
    [11, 2, BASE_TYPE.UINT16],
  );
  data.push(0x42, 0, 0);
  pushU16(MESG_NUM.SESSION);
  data.push(sessFieldDefs.length);
  for (const [n, sz, bt] of sessFieldDefs) data.push(n, sz, bt);
  data.push(0x02);
  for (let i = 0; i < 35; i++) data.push(1);
  pushU32(startTs + 300);
  data.push(2); // Cycling
  pushU32(280_000); // total_timer_time (280 s)
  pushU16(450); // total_calories

  const dataBytes = new Uint8Array(data);
  const out = new Uint8Array(14 + dataBytes.length + 2);
  const view = new DataView(out.buffer);
  out[0] = 14;
  out[1] = 0x20;
  view.setUint16(2, 2195, true);
  view.setUint32(4, dataBytes.length, true);
  out[8] = 0x2e;
  out[9] = 0x46;
  out[10] = 0x49;
  out[11] = 0x54;
  view.setUint16(12, fitCrc16(out, 0, 12), true);
  out.set(dataBytes, 14);
  view.setUint16(
    14 + dataBytes.length,
    fitCrc16(out, 0, 14 + dataBytes.length),
    true,
  );

  const act = parseFit(out, 'wide-defs.fit', 'wide');
  assert.equal(act.sport, 'Cycling');
  assert.equal(act.fitSport, 2);
  assert.equal(act.totalCalories, 450);
  assert.equal(act.durationMs, 280000);
  assert.equal(act.totalDistance, 1000);
  assert.equal(act.laps.length, 1);
  assert.equal(act.laps[0].calories, 120);
  assert.equal(act.laps[0].avgHr, 155);
  assert.ok(act.availableStreams.includes('heart'));
  assert.ok(act.availableStreams.includes('calories'));
});
