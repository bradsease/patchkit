// Spec-compliant TCX v2 XML encoder (specs/tcx/TrainingCenterDatabasev2.xsd & ActivityExtensionv2.xsd)

import {
  mapSportToTcx,
  type EncodeOptions,
  type ExportActivity,
  type Lap,
  type RawFloatMap,
  type RawFloatValue,
  type StreamKey,
  type TimedTrackPoint,
  type TrackPoint,
} from '../model/activity.ts';
import { escapeXml } from './xml-util.ts';

const FALLBACK_EPOCH_MS = Date.UTC(2020, 0, 1, 0, 0, 0);

interface TcxLapMeta {
  startTime?: number | null;
  totalTimerTime?: number | null;
  totalDistance?: number | null;
  calories?: number | null;
  avgHr?: number | null;
  maxHr?: number | null;
  avgCad?: number | null;
  maxSpeed?: number | null;
  intensity?: string;
  trigger?: string;
  rawFloats?: RawFloatMap;
}

interface TcxLapGroup {
  meta: TcxLapMeta;
  points: TimedTrackPoint[];
}

interface TcxLapStats {
  startTime: number;
  totalTimeSec: number;
  distMeters: number;
  maxSpeed: number | null;
  calories: number;
  rawCal: RawFloatValue | undefined;
  avgHr: number | null;
  maxHr: number | null;
  avgCad: number | null;
  intensity: 'Active' | 'Resting';
  trigger: string;
  rawFloats: RawFloatMap | undefined;
}

function formatIsoUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function clampLat(lat: number): number {
  return Math.max(-90, Math.min(90, lat));
}

function clampLon(lon: number): number {
  // TCX XSD: DegreesLongitude_t minInclusive=-180.0, maxExclusive=180.0
  if (lon >= 180) return -180;
  if (lon < -180) return -180;
  return lon;
}

function formatIntField(
  val: number,
  rawVal: RawFloatValue | undefined,
  keepRawFloat: boolean,
  min: number,
  max: number,
): string {
  if (keepRawFloat && rawVal !== undefined) {
    return String(rawVal);
  }
  const n = Math.round(val);
  return String(Math.max(min, Math.min(max, n)));
}

function hasFiniteTime(p: TrackPoint): p is TimedTrackPoint {
  return p.time !== null && Number.isFinite(p.time);
}

function ensurePointTimestamps(
  points: readonly TrackPoint[],
): TimedTrackPoint[] {
  const hasAny = points.some(hasFiniteTime);
  if (hasAny) {
    // Fill any isolated missing timestamps monotonically
    let last = points.find(hasFiniteTime)?.time ?? FALLBACK_EPOCH_MS;
    return points.map((p, idx) => {
      if (hasFiniteTime(p)) {
        last = p.time;
        return p;
      }
      const synthetic = idx === 0 ? last : last + 1000;
      last = synthetic;
      return { ...p, time: synthetic };
    });
  }
  return points.map((p, idx) => ({
    ...p,
    time: FALLBACK_EPOCH_MS + idx * 1000,
  }));
}

function computeLapStats(
  lapPts: readonly TimedTrackPoint[],
  lapMeta: TcxLapMeta,
  includeCal: boolean,
  keepRawFloat: boolean,
): TcxLapStats {
  let hrSum = 0;
  let hrCount = 0;
  let maxHr = 0;
  let cadSum = 0;
  let cadCount = 0;
  let maxSpeed = lapMeta.maxSpeed ?? 0;

  for (const pt of lapPts) {
    if (pt.hr !== null && Number.isFinite(pt.hr) && pt.hr >= 1) {
      hrSum += pt.hr;
      hrCount++;
      if (pt.hr > maxHr) maxHr = pt.hr;
    }
    if (pt.cad !== null && Number.isFinite(pt.cad) && pt.cad >= 0) {
      cadSum += pt.cad;
      cadCount++;
    }
    if (pt.speed !== null && Number.isFinite(pt.speed) && pt.speed > maxSpeed) {
      maxSpeed = pt.speed;
    }
  }

  let totalTimeSec = 0;
  if (lapPts.length >= 2) {
    // Sum active duration within each continuous segment
    for (let i = 1; i < lapPts.length; i++) {
      if (lapPts[i].segIndex === lapPts[i - 1].segIndex) {
        const dt = (lapPts[i].time - lapPts[i - 1].time) / 1000;
        if (dt > 0) totalTimeSec += dt;
      }
    }
    if (totalTimeSec === 0) {
      totalTimeSec = Math.max(
        0,
        (lapPts[lapPts.length - 1].time - lapPts[0].time) / 1000,
      );
    }
  } else if (
    lapMeta.totalTimerTime !== undefined &&
    lapMeta.totalTimerTime !== null
  ) {
    totalTimeSec = Math.max(0, lapMeta.totalTimerTime);
  }

  let distMeters = 0;
  if (lapPts.length >= 2) {
    distMeters = Math.max(
      0,
      (lapPts[lapPts.length - 1].dist ?? 0) - (lapPts[0].dist ?? 0),
    );
  } else if (
    lapMeta.totalDistance !== undefined &&
    lapMeta.totalDistance !== null
  ) {
    distMeters = Math.max(0, lapMeta.totalDistance);
  }

  let calories = 0;
  let rawCal: RawFloatValue | undefined;
  if (
    includeCal &&
    lapMeta.calories !== undefined &&
    lapMeta.calories !== null &&
    Number.isFinite(lapMeta.calories) &&
    lapMeta.calories >= 0
  ) {
    calories = lapMeta.calories;
    if (keepRawFloat && lapMeta.rawFloats?.calories !== undefined) {
      rawCal = lapMeta.rawFloats.calories;
    }
  }

  return {
    startTime: lapPts[0]?.time ?? lapMeta.startTime ?? FALLBACK_EPOCH_MS,
    totalTimeSec,
    distMeters,
    maxSpeed: maxSpeed > 0 ? maxSpeed : null,
    calories,
    rawCal,
    avgHr: hrCount > 0 ? hrSum / hrCount : (lapMeta.avgHr ?? null),
    maxHr: maxHr > 0 ? maxHr : (lapMeta.maxHr ?? null),
    avgCad: cadCount > 0 ? cadSum / cadCount : (lapMeta.avgCad ?? null),
    intensity: lapMeta.intensity === 'Resting' ? 'Resting' : 'Active',
    trigger: lapMeta.trigger || 'Manual',
    rawFloats: lapMeta.rawFloats,
  };
}

/**
 * Partition points across laps when laps are enabled, or produce a single lap.
 */
function buildTcxLaps(
  points: TimedTrackPoint[],
  sourceLaps: readonly Lap[],
  includeLaps: boolean,
  totalCalories: number | null,
): TcxLapGroup[] {
  if (!includeLaps || sourceLaps.length <= 1) {
    const firstLap: TcxLapMeta = sourceLaps[0] ?? {};
    const cal =
      totalCalories !== null
        ? totalCalories
        : sourceLaps.reduce((sum, l) => sum + (l.calories ?? 0), 0);
    return [
      {
        meta: {
          ...firstLap,
          calories: cal,
          rawFloats: firstLap.rawFloats,
        },
        points,
      },
    ];
  }

  // Assign each point to its matching lap by timestamp boundary
  const buckets: TcxLapGroup[] = sourceLaps.map((lap) => ({
    meta: lap,
    points: [],
  }));
  for (const pt of points) {
    let assigned = -1;
    for (let i = 0; i < sourceLaps.length; i++) {
      const lap = sourceLaps[i];
      const nextStart = sourceLaps[i + 1]?.startTime ?? null;
      if (lap.startTime !== null) {
        const afterStart = pt.time >= lap.startTime;
        const beforeEnd =
          nextStart !== null
            ? pt.time < nextStart
            : lap.endTime !== null
              ? pt.time <= lap.endTime + 1000
              : true;
        if (afterStart && beforeEnd) {
          assigned = i;
          break;
        }
      }
    }
    if (assigned === -1) {
      // Fallback: nearest lap by start time
      let bestIdx = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < sourceLaps.length; i++) {
        const ref = sourceLaps[i].startTime ?? FALLBACK_EPOCH_MS;
        const diff = Math.abs(pt.time - ref);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      assigned = bestIdx;
    }
    buckets[assigned].points.push(pt);
  }

  const nonEmpty = buckets.filter((b) => b.points.length > 0);
  if (nonEmpty.length === 0) {
    return [{ meta: sourceLaps[0] ?? {}, points }];
  }
  return nonEmpty;
}

/**
 * Encode a merged/processed activity into a spec-compliant TCX v2 XML string.
 * Note: Per SPEC.md and DESIGN.md, TCX preserves heart rate, cadence, calories,
 * elevation, and lap splits (power is omitted so lossy conversion matches the spec).
 */
export function encodeTcx(
  activity: ExportActivity,
  options: EncodeOptions = {},
): string {
  const enabled: ReadonlySet<StreamKey> =
    options.enabledStreams ??
    new Set<StreamKey>(['heart', 'cadence', 'elevation', 'calories', 'laps']);
  const keepRawFloat = Boolean(options.keepUnrepairedFloats);

  const includeEle = enabled.has('elevation');
  const includeHr = enabled.has('heart');
  const includeCad = enabled.has('cadence');
  const includeCal = enabled.has('calories');
  const includeLaps = enabled.has('laps');

  const points = ensurePointTimestamps(activity.points);
  const tcxSport = mapSportToTcx(activity.sport);
  const lapGroups = buildTcxLaps(
    points,
    activity.laps,
    includeLaps,
    activity.totalCalories,
  );

  const activityId = formatIsoUtc(
    lapGroups[0]?.points[0]?.time ?? activity.startTime ?? FALLBACK_EPOCH_MS,
  );

  // Check if any point has speed to decide whether to declare ns3 ActivityExtension/v2
  const hasSpeed = points.some(
    (p) => p.speed !== null && Number.isFinite(p.speed) && p.speed >= 0,
  );

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  const rootAttrs = [
    'xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"',
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
  ];
  if (hasSpeed) {
    rootAttrs.push(
      'xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2"',
    );
  }
  lines.push(`<TrainingCenterDatabase ${rootAttrs.join(' ')}>`);
  lines.push('  <Activities>');
  lines.push(`    <Activity Sport="${tcxSport}">`);
  lines.push(`      <Id>${activityId}</Id>`);

  for (const group of lapGroups) {
    const stats = computeLapStats(
      group.points,
      group.meta,
      includeCal,
      keepRawFloat,
    );
    lines.push(`      <Lap StartTime="${formatIsoUtc(stats.startTime)}">`);
    lines.push(
      `        <TotalTimeSeconds>${stats.totalTimeSec.toFixed(2)}</TotalTimeSeconds>`,
    );
    lines.push(
      `        <DistanceMeters>${stats.distMeters.toFixed(2)}</DistanceMeters>`,
    );
    if (stats.maxSpeed !== null) {
      lines.push(
        `        <MaximumSpeed>${stats.maxSpeed.toFixed(3)}</MaximumSpeed>`,
      );
    }
    const calStr = formatIntField(
      stats.calories,
      stats.rawCal,
      keepRawFloat,
      0,
      65535,
    );
    lines.push(`        <Calories>${calStr}</Calories>`);

    if (includeHr && stats.avgHr !== null && stats.avgHr >= 1) {
      const v = formatIntField(
        stats.avgHr,
        stats.rawFloats?.avgHr,
        keepRawFloat,
        1,
        255,
      );
      lines.push('        <AverageHeartRateBpm>');
      lines.push(`          <Value>${v}</Value>`);
      lines.push('        </AverageHeartRateBpm>');
    }
    if (includeHr && stats.maxHr !== null && stats.maxHr >= 1) {
      const v = formatIntField(
        stats.maxHr,
        stats.rawFloats?.maxHr,
        keepRawFloat,
        1,
        255,
      );
      lines.push('        <MaximumHeartRateBpm>');
      lines.push(`          <Value>${v}</Value>`);
      lines.push('        </MaximumHeartRateBpm>');
    }

    lines.push(`        <Intensity>${stats.intensity}</Intensity>`);

    if (includeCad && stats.avgCad !== null && stats.avgCad >= 0) {
      const v = formatIntField(
        stats.avgCad,
        stats.rawFloats?.avgCad,
        keepRawFloat,
        0,
        254,
      );
      lines.push(`        <Cadence>${v}</Cadence>`);
    }

    lines.push(`        <TriggerMethod>${stats.trigger}</TriggerMethod>`);

    // Split lap points into separate <Track> elements whenever segIndex changes (preserves pauses)
    const tracks: TimedTrackPoint[][] = [];
    let curTrack: TimedTrackPoint[] | null = null;
    let lastSeg: number | null = null;
    for (const pt of group.points) {
      const s = pt.segIndex ?? 0;
      if (curTrack === null || s !== lastSeg) {
        curTrack = [];
        tracks.push(curTrack);
        lastSeg = s;
      }
      curTrack.push(pt);
    }

    for (const trk of tracks) {
      if (trk.length === 0) continue;
      lines.push('        <Track>');
      for (const pt of trk) {
        lines.push('          <Trackpoint>');
        lines.push(`            <Time>${formatIsoUtc(pt.time)}</Time>`);
        if (
          pt.lat !== null &&
          pt.lon !== null &&
          Number.isFinite(pt.lat) &&
          Number.isFinite(pt.lon)
        ) {
          lines.push('            <Position>');
          lines.push(
            `              <LatitudeDegrees>${clampLat(pt.lat).toFixed(7)}</LatitudeDegrees>`,
          );
          lines.push(
            `              <LongitudeDegrees>${clampLon(pt.lon).toFixed(7)}</LongitudeDegrees>`,
          );
          lines.push('            </Position>');
        }
        if (includeEle && pt.ele !== null && Number.isFinite(pt.ele)) {
          lines.push(
            `            <AltitudeMeters>${pt.ele.toFixed(2)}</AltitudeMeters>`,
          );
        }
        if (pt.dist !== null && Number.isFinite(pt.dist)) {
          lines.push(
            `            <DistanceMeters>${Math.max(0, pt.dist).toFixed(2)}</DistanceMeters>`,
          );
        }
        if (
          includeHr &&
          pt.hr !== null &&
          Number.isFinite(pt.hr) &&
          pt.hr >= 1
        ) {
          const v = formatIntField(
            pt.hr,
            pt.rawFloats?.hr,
            keepRawFloat,
            1,
            255,
          );
          lines.push('            <HeartRateBpm>');
          lines.push(`              <Value>${v}</Value>`);
          lines.push('            </HeartRateBpm>');
        }
        if (
          includeCad &&
          pt.cad !== null &&
          Number.isFinite(pt.cad) &&
          pt.cad >= 0
        ) {
          const v = formatIntField(
            pt.cad,
            pt.rawFloats?.cad,
            keepRawFloat,
            0,
            254,
          );
          lines.push(`            <Cadence>${v}</Cadence>`);
        }
        if (
          hasSpeed &&
          pt.speed !== null &&
          Number.isFinite(pt.speed) &&
          pt.speed >= 0
        ) {
          lines.push('            <Extensions>');
          lines.push('              <ns3:TPX>');
          lines.push(
            `                <ns3:Speed>${pt.speed.toFixed(3)}</ns3:Speed>`,
          );
          lines.push('              </ns3:TPX>');
          lines.push('            </Extensions>');
        }
        lines.push('          </Trackpoint>');
      }
      lines.push('        </Track>');
    }

    lines.push('      </Lap>');
  }

  if (activity.name) {
    lines.push(`      <Notes>${escapeXml(activity.name)}</Notes>`);
  }

  lines.push('    </Activity>');
  lines.push('  </Activities>');
  lines.push('</TrainingCenterDatabase>');

  return lines.join('\n') + '\n';
}
