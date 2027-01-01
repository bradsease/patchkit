// Spec-compliant FIT binary encoder (specs/fit/protocol.html, activity-file-type.html, Profile.xlsx)

import {
  mapCanonicalSportToFit,
  type EncodeOptions,
  type ExportActivity,
  type Lap,
  type StreamKey,
  type TimedTrackPoint,
  type TrackPoint,
} from '../model/activity.ts';
import {
  BASE_TYPE,
  DEG_TO_SEMICIRCLE,
  MESG_NUM,
  fitCrc16,
  msToFitTimestamp,
} from './fit-constants.ts';

const FALLBACK_EPOCH_MS = Date.UTC(2020, 0, 1, 0, 0, 0);
const textEncoder = new TextEncoder();

interface FitFieldDef {
  num: number;
  size: number;
  baseType: number;
}

type FitFieldValue = number | string | null;

interface FitLapMeta {
  calories?: number | null;
  intensity?: string;
  trigger?: string;
}

interface FitLapGroup {
  meta: FitLapMeta;
  points: TimedTrackPoint[];
}

interface SummaryStats {
  startMs: number;
  endMs: number;
  elapsedSec: number;
  timerSec: number;
  distM: number;
  avgSpeed: number | null;
  maxSpeed: number | null;
  avgHr: number | null;
  maxHr: number | null;
  avgCad: number | null;
  maxCad: number | null;
  avgPower: number | null;
  maxPower: number | null;
  ascent: number | null;
  descent: number | null;
}

class ByteBuilder {
  buf: Uint8Array;
  view: DataView;
  len: number;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
    this.len = 0;
  }

  ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.len + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  i8(v: number): void {
    this.ensure(1);
    this.view.setInt8(this.len, v);
    this.len += 1;
  }

  u16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.len, v & 0xffff, true);
    this.len += 2;
  }

  i32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.len, v | 0, true);
    this.len += 4;
  }

  u32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.len, v >>> 0, true);
    this.len += 4;
  }

  f32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.len, v, true);
    this.len += 4;
  }

  str(s: string, fixedLen: number): void {
    const encoded = textEncoder.encode(String(s || ''));
    this.ensure(fixedLen);
    const copyLen = Math.min(encoded.length, fixedLen - 1);
    this.buf.set(encoded.subarray(0, copyLen), this.len);
    for (let i = copyLen; i < fixedLen; i++) {
      this.buf[this.len + i] = 0;
    }
    this.len += fixedLen;
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function writeDefinition(
  out: ByteBuilder,
  localNum: number,
  globalMsgNum: number,
  fields: readonly FitFieldDef[],
): void {
  out.u8(0x40 | (localNum & 0x0f)); // Normal Definition Header
  out.u8(0); // Reserved
  out.u8(0); // Architecture: 0 = Little Endian
  out.u16(globalMsgNum);
  out.u8(fields.length);
  for (const f of fields) {
    out.u8(f.num);
    out.u8(f.size);
    out.u8(f.baseType);
  }
}

function writeFieldVal(
  out: ByteBuilder,
  field: FitFieldDef,
  val: FitFieldValue,
): void {
  const bt = field.baseType;
  if (bt === BASE_TYPE.STRING) {
    out.str(
      typeof val === 'string' ? val : val === null ? '' : String(val),
      field.size,
    );
    return;
  }
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    // Write protocol-defined Invalid Value
    switch (bt) {
      case BASE_TYPE.ENUM:
      case BASE_TYPE.UINT8:
        out.u8(0xff);
        return;
      case BASE_TYPE.SINT8:
        out.i8(0x7f);
        return;
      case BASE_TYPE.UINT16:
        out.u16(0xffff);
        return;
      case BASE_TYPE.UINT16Z:
        out.u16(0x0000);
        return;
      case BASE_TYPE.SINT32:
        out.i32(0x7fffffff);
        return;
      case BASE_TYPE.UINT32:
        out.u32(0xffffffff);
        return;
      case BASE_TYPE.UINT32Z:
        out.u32(0x00000000);
        return;
      case BASE_TYPE.FLOAT32:
        out.u32(0xffffffff);
        return;
      default:
        out.u8(0xff);
        return;
    }
  }

  switch (bt) {
    case BASE_TYPE.ENUM:
    case BASE_TYPE.UINT8:
      out.u8(Math.max(0, Math.min(254, Math.round(val))));
      break;
    case BASE_TYPE.SINT8:
      out.i8(Math.max(-128, Math.min(126, Math.round(val))));
      break;
    case BASE_TYPE.UINT16:
      out.u16(Math.max(0, Math.min(65534, Math.round(val))));
      break;
    case BASE_TYPE.UINT16Z:
      out.u16(Math.max(0, Math.min(65535, Math.round(val))));
      break;
    case BASE_TYPE.SINT32:
      out.i32(Math.round(val));
      break;
    case BASE_TYPE.UINT32:
    case BASE_TYPE.UINT32Z:
      out.u32(Math.max(0, Math.round(val)));
      break;
    case BASE_TYPE.FLOAT32:
      out.f32(val);
      break;
    default:
      out.u8(0xff);
      break;
  }
}

function writeData(
  out: ByteBuilder,
  localNum: number,
  fields: readonly FitFieldDef[],
  values: readonly FitFieldValue[],
): void {
  out.u8(localNum & 0x0f); // Normal Data Header
  for (let i = 0; i < fields.length; i++) {
    writeFieldVal(out, fields[i], values[i] ?? null);
  }
}

function hasFiniteTime(p: TrackPoint): p is TimedTrackPoint {
  return p.time !== null && Number.isFinite(p.time);
}

function ensurePointTimestamps(
  points: readonly TrackPoint[],
): TimedTrackPoint[] {
  const hasAny = points.some(hasFiniteTime);
  if (hasAny) {
    let last = points.find(hasFiniteTime)?.time ?? FALLBACK_EPOCH_MS;
    return points.map((p, idx) => {
      if (hasFiniteTime(p)) {
        last = p.time;
        return p;
      }
      const syn = idx === 0 ? last : last + 1000;
      last = syn;
      return { ...p, time: syn };
    });
  }
  return points.map((p, idx) => ({
    ...p,
    time: FALLBACK_EPOCH_MS + idx * 1000,
  }));
}

function computeSummaryStats(
  pts: readonly TimedTrackPoint[],
  includeEle: boolean,
): SummaryStats {
  let hrSum = 0;
  let hrCount = 0;
  let maxHr = 0;
  let cadSum = 0;
  let cadCount = 0;
  let maxCad = 0;
  let pwrSum = 0;
  let pwrCount = 0;
  let maxPwr = 0;
  let maxSpeed = 0;
  let ascent = 0;
  let descent = 0;
  let prevEle: number | null = null;
  let timerSec = 0;

  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (i > 0 && pt.segIndex === pts[i - 1].segIndex) {
      const dt = (pt.time - pts[i - 1].time) / 1000;
      if (dt > 0) timerSec += dt;
    }
    if (pt.hr !== null && Number.isFinite(pt.hr) && pt.hr >= 1) {
      hrSum += pt.hr;
      hrCount++;
      if (pt.hr > maxHr) maxHr = pt.hr;
    }
    if (pt.cad !== null && Number.isFinite(pt.cad) && pt.cad >= 0) {
      cadSum += pt.cad;
      cadCount++;
      if (pt.cad > maxCad) maxCad = pt.cad;
    }
    if (pt.power !== null && Number.isFinite(pt.power) && pt.power >= 0) {
      pwrSum += pt.power;
      pwrCount++;
      if (pt.power > maxPwr) maxPwr = pt.power;
    }
    if (pt.speed !== null && Number.isFinite(pt.speed) && pt.speed > maxSpeed) {
      maxSpeed = pt.speed;
    }
    if (includeEle && pt.ele !== null && Number.isFinite(pt.ele)) {
      if (prevEle !== null) {
        const dEle = pt.ele - prevEle;
        if (dEle > 0) ascent += dEle;
        else descent += -dEle;
      }
      prevEle = pt.ele;
    }
  }

  const startMs = pts[0]?.time ?? FALLBACK_EPOCH_MS;
  const endMs = pts[pts.length - 1]?.time ?? startMs;
  const elapsedSec = Math.max(0, (endMs - startMs) / 1000);
  if (timerSec === 0) timerSec = elapsedSec;
  const distM =
    pts.length >= 2
      ? Math.max(0, (pts[pts.length - 1].dist ?? 0) - (pts[0].dist ?? 0))
      : 0;
  const avgSpeed = timerSec > 0 && distM > 0 ? distM / timerSec : null;

  return {
    startMs,
    endMs,
    elapsedSec,
    timerSec,
    distM,
    avgSpeed,
    maxSpeed: maxSpeed > 0 ? maxSpeed : avgSpeed,
    avgHr: hrCount > 0 ? hrSum / hrCount : null,
    maxHr: maxHr > 0 ? maxHr : null,
    avgCad: cadCount > 0 ? cadSum / cadCount : null,
    maxCad: maxCad > 0 ? maxCad : null,
    avgPower: pwrCount > 0 ? pwrSum / pwrCount : null,
    maxPower: maxPwr > 0 ? maxPwr : null,
    ascent: includeEle && ascent > 0 ? ascent : null,
    descent: includeEle && descent > 0 ? descent : null,
  };
}

function partitionLaps(
  points: TimedTrackPoint[],
  sourceLaps: readonly Lap[],
  includeLaps: boolean,
  totalCalories: number | null,
): FitLapGroup[] {
  if (!includeLaps || sourceLaps.length <= 1) {
    const first: FitLapMeta = sourceLaps[0] ?? {};
    const cal =
      totalCalories !== null
        ? totalCalories
        : sourceLaps.reduce((sum, l) => sum + (l.calories ?? 0), 0) || null;
    return [{ meta: { ...first, calories: cal }, points }];
  }
  const buckets: FitLapGroup[] = sourceLaps.map((lap) => ({
    meta: lap,
    points: [],
  }));
  for (const pt of points) {
    let assigned = -1;
    for (let i = 0; i < sourceLaps.length; i++) {
      const lap = sourceLaps[i];
      const nextStart = sourceLaps[i + 1]?.startTime ?? null;
      if (lap.startTime !== null) {
        const after = pt.time >= lap.startTime;
        const before =
          nextStart !== null
            ? pt.time < nextStart
            : lap.endTime !== null
              ? pt.time <= lap.endTime + 1000
              : true;
        if (after && before) {
          assigned = i;
          break;
        }
      }
    }
    if (assigned === -1) {
      let best = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < sourceLaps.length; i++) {
        const diff = Math.abs(
          pt.time - (sourceLaps[i].startTime ?? FALLBACK_EPOCH_MS),
        );
        if (diff < bestDiff) {
          bestDiff = diff;
          best = i;
        }
      }
      assigned = best;
    }
    buckets[assigned].points.push(pt);
  }
  const nonEmpty = buckets.filter((b) => b.points.length > 0);
  return nonEmpty.length > 0
    ? nonEmpty
    : [{ meta: sourceLaps[0] ?? {}, points }];
}

function mapTriggerToFit(trigger: string | undefined): number {
  switch (trigger) {
    case 'Time':
      return 1;
    case 'Distance':
      return 2;
    case 'Location':
      return 4;
    default:
      return 0; // manual
  }
}

/**
 * Encode a merged/processed activity into a spec-compliant FIT binary Uint8Array.
 */
export function encodeFit(
  activity: ExportActivity,
  options: EncodeOptions = {},
): Uint8Array<ArrayBuffer> {
  const enabled: ReadonlySet<StreamKey> =
    options.enabledStreams ??
    new Set<StreamKey>([
      'heart',
      'cadence',
      'power',
      'elevation',
      'calories',
      'laps',
    ]);
  const keepRawFloat = Boolean(options.keepUnrepairedFloats);

  const includeEle = enabled.has('elevation');
  const includeHr = enabled.has('heart');
  const includeCad = enabled.has('cadence');
  const includePower = enabled.has('power');
  const includeCal = enabled.has('calories');
  const includeLaps = enabled.has('laps');

  const points = ensurePointTimestamps(activity.points);
  const startMs = points[0]?.time ?? activity.startTime ?? FALLBACK_EPOCH_MS;
  const endMs = points[points.length - 1]?.time ?? startMs;
  const startFitTs = msToFitTimestamp(startMs);
  const endFitTs = msToFitTimestamp(endMs);

  const hasGps = points.some((p) => p.lat !== null && p.lon !== null);
  const hasEle = includeEle && points.some((p) => p.ele !== null);
  const hasHr = includeHr && points.some((p) => p.hr !== null);
  const hasCad = includeCad && points.some((p) => p.cad !== null);
  const hasPower = includePower && points.some((p) => p.power !== null);
  const hasSpeed = points.some((p) => p.speed !== null);

  // Check if un-repaired float-in-int fields should be preserved as float32
  const floatHr =
    keepRawFloat && points.some((p) => p.rawFloats?.hr !== undefined);
  const floatCad =
    keepRawFloat && points.some((p) => p.rawFloats?.cad !== undefined);
  const floatPower =
    keepRawFloat && points.some((p) => p.rawFloats?.power !== undefined);
  const rawSessionNumLaps = keepRawFloat
    ? activity.sourceMeta?.sessionRawFloats?.numLaps
    : undefined;
  const rawSessionCal = keepRawFloat
    ? activity.sourceMeta?.sessionRawFloats?.calories
    : undefined;
  const floatNumLaps = rawSessionNumLaps !== undefined;
  const floatSessionCal = rawSessionCal !== undefined;

  const data = new ByteBuilder(Math.max(4096, points.length * 36 + 1024));

  // 1. file_id (local 0, global 0)
  const fileIdFields: FitFieldDef[] = [
    { num: 0, size: 1, baseType: BASE_TYPE.ENUM }, // type = 4 (activity)
    { num: 1, size: 2, baseType: BASE_TYPE.UINT16 }, // manufacturer
    { num: 2, size: 2, baseType: BASE_TYPE.UINT16 }, // product
    { num: 3, size: 4, baseType: BASE_TYPE.UINT32Z }, // serial_number
    { num: 4, size: 4, baseType: BASE_TYPE.UINT32 }, // time_created
  ];
  writeDefinition(data, 0, MESG_NUM.FILE_ID, fileIdFields);
  writeData(data, 0, fileIdFields, [
    4,
    activity.sourceMeta?.manufacturer ?? 255,
    activity.sourceMeta?.product ?? 0,
    activity.sourceMeta?.serialNumber ?? 1,
    startFitTs,
  ]);

  // 2. device_info (local 1, global 23)
  const devInfoFields: FitFieldDef[] = [
    { num: 253, size: 4, baseType: BASE_TYPE.UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_TYPE.UINT8 }, // device_index = 0 (creator)
    { num: 2, size: 2, baseType: BASE_TYPE.UINT16 }, // manufacturer
    { num: 4, size: 2, baseType: BASE_TYPE.UINT16 }, // product
    { num: 27, size: 12, baseType: BASE_TYPE.STRING }, // product_name
  ];
  writeDefinition(data, 1, MESG_NUM.DEVICE_INFO, devInfoFields);
  writeData(data, 1, devInfoFields, [
    startFitTs,
    0,
    activity.sourceMeta?.manufacturer ?? 255,
    activity.sourceMeta?.product ?? 0,
    'Patch Kit',
  ]);

  // 3. event definition (local 2, global 21)
  const eventFields: FitFieldDef[] = [
    { num: 253, size: 4, baseType: BASE_TYPE.UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_TYPE.ENUM }, // event (0 = timer)
    { num: 1, size: 1, baseType: BASE_TYPE.ENUM }, // event_type (0 = start, 4 = stop_all)
  ];
  writeDefinition(data, 2, MESG_NUM.EVENT, eventFields);

  // Initial timer start event
  writeData(data, 2, eventFields, [startFitTs, 0, 0]);

  // 4. record definition (local 3, global 20)
  const recordFields: FitFieldDef[] = [
    { num: 253, size: 4, baseType: BASE_TYPE.UINT32 }, // timestamp
    { num: 5, size: 4, baseType: BASE_TYPE.UINT32 }, // distance (m * 100)
  ];
  if (hasGps) {
    recordFields.push({ num: 0, size: 4, baseType: BASE_TYPE.SINT32 }); // position_lat
    recordFields.push({ num: 1, size: 4, baseType: BASE_TYPE.SINT32 }); // position_long
  }
  if (hasEle) {
    recordFields.push({ num: 78, size: 4, baseType: BASE_TYPE.UINT32 }); // enhanced_altitude ((m+500)*5)
    recordFields.push({ num: 2, size: 2, baseType: BASE_TYPE.UINT16 }); // altitude ((m+500)*5)
  }
  if (hasHr) {
    recordFields.push({
      num: 3,
      size: floatHr ? 4 : 1,
      baseType: floatHr ? BASE_TYPE.FLOAT32 : BASE_TYPE.UINT8,
    });
  }
  if (hasCad) {
    recordFields.push({
      num: 4,
      size: floatCad ? 4 : 1,
      baseType: floatCad ? BASE_TYPE.FLOAT32 : BASE_TYPE.UINT8,
    });
  }
  if (hasPower) {
    recordFields.push({
      num: 7,
      size: floatPower ? 4 : 2,
      baseType: floatPower ? BASE_TYPE.FLOAT32 : BASE_TYPE.UINT16,
    });
  }
  if (hasSpeed) {
    recordFields.push({ num: 73, size: 4, baseType: BASE_TYPE.UINT32 }); // enhanced_speed (m/s * 1000)
  }

  writeDefinition(data, 3, MESG_NUM.RECORD, recordFields);

  let prevSeg = points[0]?.segIndex ?? 0;
  let prevTs = startFitTs;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    const curSeg = pt.segIndex ?? 0;
    const curTs = msToFitTimestamp(pt.time);

    // Emit timer stop_all + timer start events across segment breaks (preserves paused gaps!)
    if (i > 0 && curSeg !== prevSeg) {
      writeData(data, 2, eventFields, [prevTs, 0, 4]); // timer stop_all at end of prior segment
      writeData(data, 2, eventFields, [curTs, 0, 0]); // timer start at start of next segment
      prevSeg = curSeg;
    }

    const vals: FitFieldValue[] = [
      curTs,
      pt.dist !== null && Number.isFinite(pt.dist)
        ? Math.max(0, pt.dist * 100)
        : null,
    ];
    if (hasGps) {
      vals.push(pt.lat !== null ? pt.lat * DEG_TO_SEMICIRCLE : null);
      vals.push(pt.lon !== null ? pt.lon * DEG_TO_SEMICIRCLE : null);
    }
    if (hasEle) {
      if (pt.ele !== null && Number.isFinite(pt.ele)) {
        const scaled = Math.max(0, (pt.ele + 500) * 5);
        vals.push(scaled);
        vals.push(scaled <= 65534 ? scaled : null);
      } else {
        vals.push(null, null);
      }
    }
    if (hasHr) {
      vals.push(
        floatHr && pt.rawFloats?.hr !== undefined
          ? Number(pt.rawFloats.hr)
          : pt.hr,
      );
    }
    if (hasCad) {
      vals.push(
        floatCad && pt.rawFloats?.cad !== undefined
          ? Number(pt.rawFloats.cad)
          : pt.cad,
      );
    }
    if (hasPower) {
      vals.push(
        floatPower && pt.rawFloats?.power !== undefined
          ? Number(pt.rawFloats.power)
          : pt.power,
      );
    }
    if (hasSpeed) {
      vals.push(
        pt.speed !== null && Number.isFinite(pt.speed)
          ? Math.max(0, pt.speed * 1000)
          : null,
      );
    }

    writeData(data, 3, recordFields, vals);
    prevTs = curTs;
  }

  // Final timer stop_all event
  writeData(data, 2, eventFields, [endFitTs, 0, 4]);

  // 5. lap messages (local 4, global 19)
  const fitSport = activity.fitSport ?? mapCanonicalSportToFit(activity.sport);
  const fitSubSport = activity.fitSubSport ?? 0;
  const lapGroups = partitionLaps(
    points,
    activity.laps,
    includeLaps,
    activity.totalCalories,
  );

  const lapFields: FitFieldDef[] = [
    { num: 254, size: 2, baseType: BASE_TYPE.UINT16 }, // message_index
    { num: 253, size: 4, baseType: BASE_TYPE.UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_TYPE.ENUM }, // event (9 = lap)
    { num: 1, size: 1, baseType: BASE_TYPE.ENUM }, // event_type (1 = stop)
    { num: 2, size: 4, baseType: BASE_TYPE.UINT32 }, // start_time
    { num: 7, size: 4, baseType: BASE_TYPE.UINT32 }, // total_elapsed_time (*1000)
    { num: 8, size: 4, baseType: BASE_TYPE.UINT32 }, // total_timer_time (*1000)
    { num: 9, size: 4, baseType: BASE_TYPE.UINT32 }, // total_distance (*100)
    { num: 23, size: 1, baseType: BASE_TYPE.ENUM }, // intensity
    { num: 24, size: 1, baseType: BASE_TYPE.ENUM }, // lap_trigger
    { num: 25, size: 1, baseType: BASE_TYPE.ENUM }, // sport
    { num: 39, size: 1, baseType: BASE_TYPE.ENUM }, // sub_sport
  ];
  if (includeCal) {
    lapFields.push({ num: 11, size: 2, baseType: BASE_TYPE.UINT16 }); // total_calories
  }
  if (hasHr) {
    lapFields.push({ num: 15, size: 1, baseType: BASE_TYPE.UINT8 }); // avg_heart_rate
    lapFields.push({ num: 16, size: 1, baseType: BASE_TYPE.UINT8 }); // max_heart_rate
  }
  if (hasCad) {
    lapFields.push({ num: 17, size: 1, baseType: BASE_TYPE.UINT8 }); // avg_cadence
    lapFields.push({ num: 18, size: 1, baseType: BASE_TYPE.UINT8 }); // max_cadence
  }
  if (hasPower) {
    lapFields.push({ num: 19, size: 2, baseType: BASE_TYPE.UINT16 }); // avg_power
    lapFields.push({ num: 20, size: 2, baseType: BASE_TYPE.UINT16 }); // max_power
  }
  if (hasEle) {
    lapFields.push({ num: 21, size: 2, baseType: BASE_TYPE.UINT16 }); // total_ascent
    lapFields.push({ num: 22, size: 2, baseType: BASE_TYPE.UINT16 }); // total_descent
  }

  writeDefinition(data, 4, MESG_NUM.LAP, lapFields);

  let sumLapCalories = 0;
  for (let idx = 0; idx < lapGroups.length; idx++) {
    const grp = lapGroups[idx];
    const st = computeSummaryStats(grp.points, includeEle);
    const lapCal =
      includeCal &&
      grp.meta.calories !== undefined &&
      grp.meta.calories !== null &&
      Number.isFinite(grp.meta.calories)
        ? grp.meta.calories
        : null;
    if (lapCal !== null) sumLapCalories += lapCal;

    const vals: FitFieldValue[] = [
      idx,
      msToFitTimestamp(st.endMs),
      9,
      1,
      msToFitTimestamp(st.startMs),
      st.elapsedSec * 1000,
      st.timerSec * 1000,
      st.distM * 100,
      grp.meta.intensity === 'Resting' ? 1 : 0,
      mapTriggerToFit(grp.meta.trigger),
      fitSport,
      fitSubSport,
    ];
    if (includeCal) vals.push(lapCal);
    if (hasHr) vals.push(st.avgHr, st.maxHr);
    if (hasCad) vals.push(st.avgCad, st.maxCad);
    if (hasPower) vals.push(st.avgPower, st.maxPower);
    if (hasEle) vals.push(st.ascent, st.descent);

    writeData(data, 4, lapFields, vals);
  }

  // 6. session message (local 5, global 18)
  const overall = computeSummaryStats(points, includeEle);
  const totalCalories = includeCal
    ? activity.totalCalories !== null
      ? activity.totalCalories
      : sumLapCalories > 0
        ? sumLapCalories
        : null
    : null;

  const sessionFields: FitFieldDef[] = [
    { num: 254, size: 2, baseType: BASE_TYPE.UINT16 }, // message_index
    { num: 253, size: 4, baseType: BASE_TYPE.UINT32 }, // timestamp
    { num: 0, size: 1, baseType: BASE_TYPE.ENUM }, // event (9 = lap/session)
    { num: 1, size: 1, baseType: BASE_TYPE.ENUM }, // event_type (1 = stop)
    { num: 2, size: 4, baseType: BASE_TYPE.UINT32 }, // start_time
    { num: 5, size: 1, baseType: BASE_TYPE.ENUM }, // sport
    { num: 6, size: 1, baseType: BASE_TYPE.ENUM }, // sub_sport
    { num: 7, size: 4, baseType: BASE_TYPE.UINT32 }, // total_elapsed_time
    { num: 8, size: 4, baseType: BASE_TYPE.UINT32 }, // total_timer_time
    { num: 9, size: 4, baseType: BASE_TYPE.UINT32 }, // total_distance
    { num: 25, size: 2, baseType: BASE_TYPE.UINT16 }, // first_lap_index
    {
      num: 26,
      size: floatNumLaps ? 4 : 2,
      baseType: floatNumLaps ? BASE_TYPE.FLOAT32 : BASE_TYPE.UINT16,
    }, // num_laps
    { num: 28, size: 1, baseType: BASE_TYPE.ENUM }, // trigger = 0 (activity_end)
  ];
  if (includeCal && totalCalories !== null) {
    sessionFields.push({
      num: 11,
      size: floatSessionCal ? 4 : 2,
      baseType: floatSessionCal ? BASE_TYPE.FLOAT32 : BASE_TYPE.UINT16,
    });
  }
  if (hasHr) {
    sessionFields.push({ num: 16, size: 1, baseType: BASE_TYPE.UINT8 });
    sessionFields.push({ num: 17, size: 1, baseType: BASE_TYPE.UINT8 });
  }
  if (hasCad) {
    sessionFields.push({ num: 18, size: 1, baseType: BASE_TYPE.UINT8 });
    sessionFields.push({ num: 19, size: 1, baseType: BASE_TYPE.UINT8 });
  }
  if (hasPower) {
    sessionFields.push({ num: 20, size: 2, baseType: BASE_TYPE.UINT16 });
    sessionFields.push({ num: 21, size: 2, baseType: BASE_TYPE.UINT16 });
  }
  if (hasEle) {
    sessionFields.push({ num: 22, size: 2, baseType: BASE_TYPE.UINT16 });
    sessionFields.push({ num: 23, size: 2, baseType: BASE_TYPE.UINT16 });
  }

  writeDefinition(data, 5, MESG_NUM.SESSION, sessionFields);
  const sessionVals: FitFieldValue[] = [
    0,
    endFitTs,
    9,
    1,
    startFitTs,
    fitSport,
    fitSubSport,
    overall.elapsedSec * 1000,
    overall.timerSec * 1000,
    overall.distM * 100,
    0,
    rawSessionNumLaps !== undefined
      ? Number(rawSessionNumLaps)
      : lapGroups.length,
    0,
  ];
  if (includeCal && totalCalories !== null) {
    sessionVals.push(
      rawSessionCal !== undefined ? Number(rawSessionCal) : totalCalories,
    );
  }
  if (hasHr) sessionVals.push(overall.avgHr, overall.maxHr);
  if (hasCad) sessionVals.push(overall.avgCad, overall.maxCad);
  if (hasPower) sessionVals.push(overall.avgPower, overall.maxPower);
  if (hasEle) sessionVals.push(overall.ascent, overall.descent);

  writeData(data, 5, sessionFields, sessionVals);

  // 7. activity message (local 6, global 34)
  const actFields: FitFieldDef[] = [
    { num: 253, size: 4, baseType: BASE_TYPE.UINT32 }, // timestamp
    { num: 0, size: 4, baseType: BASE_TYPE.UINT32 }, // total_timer_time (*1000)
    { num: 1, size: 2, baseType: BASE_TYPE.UINT16 }, // num_sessions
    { num: 2, size: 1, baseType: BASE_TYPE.ENUM }, // type (0 = manual)
    { num: 3, size: 1, baseType: BASE_TYPE.ENUM }, // event (26 = activity)
    { num: 4, size: 1, baseType: BASE_TYPE.ENUM }, // event_type (1 = stop)
    { num: 5, size: 4, baseType: BASE_TYPE.UINT32 }, // local_timestamp
  ];
  writeDefinition(data, 6, MESG_NUM.ACTIVITY, actFields);
  const localOffset = activity.sourceMeta?.localOffsetSec ?? 0;
  writeData(data, 6, actFields, [
    endFitTs,
    overall.timerSec * 1000,
    1,
    0,
    26,
    1,
    (endFitTs + localOffset) >>> 0,
  ]);

  // Assemble 14-byte header + data records + 2-byte file CRC
  const dataBytes = data.toUint8Array();
  const totalLen = 14 + dataBytes.length + 2;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  out[0] = 14; // Header size
  out[1] = 0x20; // Protocol version 2.0
  view.setUint16(2, 2195, true); // Profile version 21.95
  view.setUint32(4, dataBytes.length, true); // Data size
  out[8] = 0x2e; // '.'
  out[9] = 0x46; // 'F'
  out[10] = 0x49; // 'I'
  out[11] = 0x54; // 'T'
  const headerCrc = fitCrc16(out, 0, 12);
  view.setUint16(12, headerCrc, true);

  out.set(dataBytes, 14);
  const fileCrc = fitCrc16(out, 0, 14 + dataBytes.length);
  view.setUint16(14 + dataBytes.length, fileCrc, true);

  return out;
}
