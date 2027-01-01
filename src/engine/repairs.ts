// Automatic health check & repair engine for FIT, GPX, and TCX activities.
// Supports:
//  1. Nonstandard float fields that should be integers ('number')
//  2. GPS jump spikes ('jump')
//  3. Duplicate trackpoints ('repeat')

import {
  computeActiveDurationMs,
  formatDistance,
  haversineMeters,
  type FloatFinding,
  type ParsedActivity,
  type TrackPoint,
} from '../model/activity.ts';

export interface GpsSpikeResult {
  spikeIndices: Set<number>;
  spikeCount: number;
  extraMeters: number;
}

export interface DuplicatePointsResult {
  duplicateIndices: Set<number>;
  duplicateCount: number;
}

export interface GpsJumpIssue {
  id: string;
  fileId: string;
  filename: string;
  type: 'jump';
  title: string;
  spikeIndices: Set<number>;
  spikeCount: number;
  extraMeters: number;
  describe: (imperial: boolean) => string;
}

export interface DuplicatePointsIssue {
  id: string;
  fileId: string;
  filename: string;
  type: 'repeat';
  title: string;
  duplicateIndices: Set<number>;
  duplicateCount: number;
  describe: (imperial: boolean) => string;
}

export interface FloatFieldIssue {
  id: string;
  fileId: string;
  filename: string;
  type: 'number';
  title: string;
  findings: FloatFinding[];
  affectedCount: number;
  describe: (imperial: boolean) => string;
}

export type RepairIssue = GpsJumpIssue | DuplicatePointsIssue | FloatFieldIssue;

interface CoordTrackPoint extends TrackPoint {
  lat: number;
  lon: number;
}

const MAX_PLAUSIBLE_SPEED_MPS = 45; // 162 km/h (leaves plenty of headroom for fast cycling descents)
const EXTREME_SPEED_MPS = 65; // 234 km/h
const MIN_SPIKE_JUMP_M = 120; // minimum jump distance to avoid normal GPS drift noise
const MAX_BURST_LEN = 5; // max consecutive points in a single GPS glitch burst

function isValidCoord(pt: TrackPoint | undefined): pt is CoordTrackPoint {
  return (
    pt !== undefined &&
    pt.lat !== null &&
    pt.lon !== null &&
    Number.isFinite(pt.lat) &&
    Number.isFinite(pt.lon) &&
    Math.abs(pt.lat) <= 90 &&
    Math.abs(pt.lon) <= 180
  );
}

/**
 * Detect GPS jump spikes in a single activity.
 */
export function detectGpsSpikes(activity: ParsedActivity): GpsSpikeResult {
  const points = activity.points;
  if (!activity.hasGps || points.length < 3) {
    return { spikeIndices: new Set(), spikeCount: 0, extraMeters: 0 };
  }

  // Collect points and original indices that have valid GPS coordinates
  const gpsIndices: number[] = [];
  const gpsPoints: CoordTrackPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (isValidCoord(pt)) {
      gpsIndices.push(i);
      gpsPoints.push(pt);
    }
  }
  if (gpsPoints.length < 3) {
    return { spikeIndices: new Set(), spikeCount: 0, extraMeters: 0 };
  }

  // Compute median step distance for timestamp-less fallback
  const stepDists: number[] = [];
  for (let k = 1; k < gpsPoints.length; k++) {
    const a = gpsPoints[k - 1];
    const b = gpsPoints[k];
    if (a.segIndex === b.segIndex) {
      stepDists.push(haversineMeters(a.lat, a.lon, b.lat, b.lon));
    }
  }
  stepDists.sort((a, b) => a - b);
  const medianStep =
    stepDists.length > 0 ? stepDists[Math.floor(stepDists.length / 2)] : 15;
  const hasTime = activity.hasTimestamps;

  const spikeIndices = new Set<number>();
  let spikeCount = 0;
  let extraMeters = 0;

  // Check for impossible (0, 0) null-island glitches when other points are far away
  let nonZeroCount = 0;
  for (let k = 0; k < gpsPoints.length; k++) {
    const pt = gpsPoints[k];
    if (Math.abs(pt.lat) > 0.01 || Math.abs(pt.lon) > 0.01) {
      nonZeroCount++;
    }
  }
  const hasRealNonZero =
    nonZeroCount >= Math.max(2, Math.floor(gpsPoints.length * 0.5));

  const isJumpStep = (a: CoordTrackPoint, b: CoordTrackPoint): boolean => {
    if (a.segIndex !== b.segIndex) return false;
    const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    if (hasTime && a.time !== null && b.time !== null) {
      const dt = Math.max(0.5, (b.time - a.time) / 1000);
      const speed = d / dt;
      return (
        (speed > MAX_PLAUSIBLE_SPEED_MPS && d > MIN_SPIKE_JUMP_M) ||
        (speed > EXTREME_SPEED_MPS && d > 60)
      );
    }
    // No timestamps: require large jump relative to median step
    return d > Math.max(250, medianStep * 15);
  };

  const isBridgePlausible = (
    a: CoordTrackPoint,
    b: CoordTrackPoint,
    rawSpikePathDist: number,
  ): boolean => {
    const direct = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    if (direct >= rawSpikePathDist * 0.5) return false;
    if (hasTime && a.time !== null && b.time !== null) {
      const dt = Math.max(0.5, (b.time - a.time) / 1000);
      return direct / dt <= MAX_PLAUSIBLE_SPEED_MPS;
    }
    return (
      direct <= Math.max(250, medianStep * 12) ||
      direct < rawSpikePathDist * 0.25
    );
  };

  // Handle single-point cold-start spike at index 0
  if (gpsPoints.length >= 3) {
    const p0 = gpsPoints[0];
    const p1 = gpsPoints[1];
    const p2 = gpsPoints[2];
    const d01 = haversineMeters(p0.lat, p0.lon, p1.lat, p1.lon);
    const d12 = haversineMeters(p1.lat, p1.lon, p2.lat, p2.lon);
    const isNullIsland0 =
      hasRealNonZero &&
      Math.abs(p0.lat) < 0.0001 &&
      Math.abs(p0.lon) < 0.0001 &&
      d01 > 500;
    if (
      (isJumpStep(p0, p1) &&
        !isJumpStep(p1, p2) &&
        d01 > Math.max(200, d12 * 8)) ||
      isNullIsland0
    ) {
      spikeIndices.add(gpsIndices[0]);
      spikeCount++;
      extraMeters += d01;
    }
  }

  let k = 1;
  while (k < gpsPoints.length - 1) {
    // Find last non-spike anchor before k
    let anchorIdx = k - 1;
    while (anchorIdx >= 0 && spikeIndices.has(gpsIndices[anchorIdx])) {
      anchorIdx--;
    }
    if (anchorIdx < 0) {
      k++;
      continue;
    }

    const prevPt = gpsPoints[anchorIdx];
    const curPt = gpsPoints[k];

    const isNullIsland =
      hasRealNonZero &&
      Math.abs(curPt.lat) < 0.0001 &&
      Math.abs(curPt.lon) < 0.0001 &&
      haversineMeters(prevPt.lat, prevPt.lon, curPt.lat, curPt.lon) > 500;

    if (!isNullIsland && !isJumpStep(prevPt, curPt)) {
      k++;
      continue;
    }

    // Look ahead up to MAX_BURST_LEN points to find where the track returns to normal
    let recoveredAt = -1;
    let burstPathDist = haversineMeters(
      prevPt.lat,
      prevPt.lon,
      curPt.lat,
      curPt.lon,
    );

    for (
      let burstLen = 1;
      burstLen <= MAX_BURST_LEN && k + burstLen < gpsPoints.length;
      burstLen++
    ) {
      const lastInBurst = gpsPoints[k + burstLen - 1];
      const candidate = gpsPoints[k + burstLen];
      if (candidate.segIndex !== prevPt.segIndex) break;

      const stepToCandidate = haversineMeters(
        lastInBurst.lat,
        lastInBurst.lon,
        candidate.lat,
        candidate.lon,
      );
      const totalThroughBurst = burstPathDist + stepToCandidate;

      if (
        isNullIsland ||
        isBridgePlausible(prevPt, candidate, totalThroughBurst)
      ) {
        recoveredAt = k + burstLen;
        burstPathDist = totalThroughBurst;
        break;
      }
      burstPathDist += stepToCandidate;
    }

    if (recoveredAt !== -1) {
      const nextPt = gpsPoints[recoveredAt];
      const directDist = haversineMeters(
        prevPt.lat,
        prevPt.lon,
        nextPt.lat,
        nextPt.lon,
      );
      for (let j = k; j < recoveredAt; j++) {
        spikeIndices.add(gpsIndices[j]);
      }
      spikeCount++;
      if (
        activity.hasRecordedDistance &&
        prevPt.dist !== null &&
        nextPt.dist !== null
      ) {
        const rawDelta = Math.max(0, nextPt.dist - prevPt.dist);
        extraMeters += Math.max(0, rawDelta - directDist);
      } else {
        extraMeters += Math.max(0, burstPathDist - directDist);
      }
      k = recoveredAt + 1;
    } else {
      k++;
    }
  }

  // Handle single-point glitch at very last GPS point
  if (gpsPoints.length >= 3) {
    const lastK = gpsPoints.length - 1;
    const prevK = lastK - 1;
    const prev2K = lastK - 2;
    if (
      !spikeIndices.has(gpsIndices[prevK]) &&
      !spikeIndices.has(gpsIndices[lastK])
    ) {
      const pA = gpsPoints[prev2K];
      const pB = gpsPoints[prevK];
      const pC = gpsPoints[lastK];
      const dAB = haversineMeters(pA.lat, pA.lon, pB.lat, pB.lon);
      const dBC = haversineMeters(pB.lat, pB.lon, pC.lat, pC.lon);
      const isNullIslandEnd =
        hasRealNonZero &&
        Math.abs(pC.lat) < 0.0001 &&
        Math.abs(pC.lon) < 0.0001 &&
        dBC > 500;
      if (
        (isJumpStep(pB, pC) &&
          !isJumpStep(pA, pB) &&
          dBC > Math.max(200, dAB * 8)) ||
        isNullIslandEnd
      ) {
        spikeIndices.add(gpsIndices[lastK]);
        spikeCount++;
        extraMeters += dBC;
      }
    }
  }

  return { spikeIndices, spikeCount, extraMeters };
}

/**
 * Detect redundant consecutive duplicate trackpoints.
 */
export function detectDuplicatePoints(
  activity: ParsedActivity,
): DuplicatePointsResult {
  const points = activity.points;
  const duplicateIndices = new Set<number>();
  if (points.length < 2) {
    return { duplicateIndices, duplicateCount: 0 };
  }

  let prev = points[0];
  for (let i = 1; i < points.length; i++) {
    const cur = points[i];
    if (cur.segIndex !== prev.segIndex) {
      prev = cur;
      continue;
    }

    let isDup = false;
    if (prev.time !== null && cur.time !== null) {
      // Same exact timestamp on consecutive trackpoints is redundant
      if (cur.time === prev.time) {
        isDup = true;
      }
    } else if (
      prev.lat !== null &&
      cur.lat !== null &&
      prev.lon !== null &&
      cur.lon !== null
    ) {
      // No timestamps: identical consecutive position + elevation + sensors
      const samePos =
        Math.abs(prev.lat - cur.lat) < 1e-7 &&
        Math.abs(prev.lon - cur.lon) < 1e-7;
      const sameEle =
        (prev.ele === null && cur.ele === null) ||
        (prev.ele !== null &&
          cur.ele !== null &&
          Math.abs(prev.ele - cur.ele) < 1e-3);
      const sameHr = prev.hr === cur.hr;
      const sameCad = prev.cad === cur.cad;
      const samePower = prev.power === cur.power;
      if (samePos && sameEle && sameHr && sameCad && samePower) {
        isDup = true;
      }
    }

    if (isDup) {
      duplicateIndices.add(i);
    } else {
      prev = cur;
    }
  }

  return { duplicateIndices, duplicateCount: duplicateIndices.size };
}

function formatListEn(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Inspect a parsed activity and return plain-English repair items.
 */
export function detectIssues(activity: ParsedActivity): RepairIssue[] {
  const issues: RepairIssue[] = [];

  // 1. GPS jump spikes
  const spikes = detectGpsSpikes(activity);
  if (spikes.spikeCount > 0) {
    issues.push({
      id: `${activity.id}:jump`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'jump',
      title:
        spikes.spikeCount === 1
          ? 'Remove a GPS jump'
          : `Remove ${spikes.spikeCount} GPS jumps`,
      spikeIndices: spikes.spikeIndices,
      spikeCount: spikes.spikeCount,
      extraMeters: spikes.extraMeters,
      describe(imperial: boolean): string {
        if (spikes.extraMeters < 10) {
          return spikes.spikeCount === 1
            ? 'A sudden GPS jump appears at an unrealistic location and inflates the speed.'
            : `${spikes.spikeCount} sudden GPS jumps appear at unrealistic locations and inflate the speed.`;
        }
        const distStr = formatDistance(spikes.extraMeters, imperial);
        if (spikes.spikeCount === 1) {
          return `A sudden jump adds ${distStr} to this activity and inflates the speed.`;
        }
        return `${spikes.spikeCount} sudden jumps add ${distStr} to this activity and inflate the speed.`;
      },
    });
  }

  // 2. Duplicate trackpoints
  const dups = detectDuplicatePoints(activity);
  if (dups.duplicateCount > 0) {
    issues.push({
      id: `${activity.id}:repeat`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'repeat',
      title: 'Remove repeated points',
      duplicateIndices: dups.duplicateIndices,
      duplicateCount: dups.duplicateCount,
      describe(): string {
        if (dups.duplicateCount === 1) {
          return 'One point was recorded twice. It can distort your pace.';
        }
        return `${dups.duplicateCount} points were recorded twice. They can distort your pace.`;
      },
    });
  }

  // 3. Nonstandard float fields where whole numbers are expected
  const floats = activity.floatFindings;
  if (floats.length > 0) {
    const labels = Array.from(new Set(floats.map((f) => f.label)));
    const totalAffected = floats.reduce((sum, f) => sum + f.count, 0);
    issues.push({
      id: `${activity.id}:number`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'number',
      title: 'Use whole numbers',
      findings: floats,
      affectedCount: totalAffected,
      describe(): string {
        if (labels.length === 1) {
          return `A ${labels[0]} value was saved with a decimal (${floats[0].sampleValue}). Some apps can’t read it.`;
        }
        const phrase = formatListEn(labels);
        const cap = phrase.charAt(0).toUpperCase() + phrase.slice(1);
        return `${cap} values were saved with decimals. Some apps can’t read them.`;
      },
    });
  }

  return issues;
}

/**
 * Apply selected repairs to a single activity without mutating the original.
 */
export function applyRepairsToActivity(
  activity: ParsedActivity,
  issues: readonly RepairIssue[],
  selectedRepairIds: ReadonlySet<string>,
): ParsedActivity {
  let fixJump: GpsJumpIssue | null = null;
  let fixRepeat: DuplicatePointsIssue | null = null;
  let fixNumber: FloatFieldIssue | null = null;

  for (const issue of issues) {
    if (!selectedRepairIds.has(issue.id)) continue;
    if (issue.type === 'jump') fixJump = issue;
    else if (issue.type === 'repeat') fixRepeat = issue;
    else if (issue.type === 'number') fixNumber = issue;
  }

  if (fixJump === null && fixRepeat === null && fixNumber === null) {
    return {
      ...activity,
      hasUnrepairedFloats: activity.floatFindings.length > 0,
    };
  }

  const origPoints = activity.points;
  const removedSpikes =
    fixJump !== null ? fixJump.spikeIndices : new Set<number>();
  const removedDups =
    fixRepeat !== null ? fixRepeat.duplicateIndices : new Set<number>();

  // Build filtered points with distance adjustment for removed GPS spikes
  const nextPoints: TrackPoint[] = [];
  let cumulativeAdjustment = 0;
  let lastKeptOrigIdx = -1;

  for (let i = 0; i < origPoints.length; i++) {
    if (removedSpikes.has(i)) {
      continue;
    }
    if (removedDups.has(i)) {
      // Backfill any missing sensor values onto the last kept point
      if (nextPoints.length > 0) {
        const prev = nextPoints[nextPoints.length - 1];
        const dup = origPoints[i];
        if (prev.hr === null && dup.hr !== null) prev.hr = dup.hr;
        if (prev.cad === null && dup.cad !== null) prev.cad = dup.cad;
        if (prev.power === null && dup.power !== null) prev.power = dup.power;
        if (prev.ele === null && dup.ele !== null) prev.ele = dup.ele;
      }
      continue;
    }

    const src = origPoints[i];

    // If one or more GPS spikes were skipped between lastKeptOrigIdx and i,
    // adjust cumulative distance so the spike's extra distance is subtracted accurately.
    if (fixJump !== null && activity.hasRecordedDistance) {
      if (lastKeptOrigIdx === -1 && i > 0) {
        // Leading spike(s) removed: shift distance origin to first kept point
        cumulativeAdjustment += src.dist ?? 0;
      } else if (lastKeptOrigIdx >= 0 && i > lastKeptOrigIdx + 1) {
        let skippedSpike = false;
        for (let s = lastKeptOrigIdx + 1; s < i; s++) {
          if (removedSpikes.has(s)) {
            skippedSpike = true;
            break;
          }
        }
        if (skippedSpike) {
          const anchor = origPoints[lastKeptOrigIdx];
          if (
            anchor.segIndex === src.segIndex &&
            isValidCoord(anchor) &&
            isValidCoord(src)
          ) {
            const rawDelta = Math.max(0, (src.dist ?? 0) - (anchor.dist ?? 0));
            const directDelta = haversineMeters(
              anchor.lat,
              anchor.lon,
              src.lat,
              src.lon,
            );
            if (rawDelta > directDelta) {
              cumulativeAdjustment += rawDelta - directDelta;
            }
          }
        }
      }
    }

    const clone: TrackPoint = { ...src };
    if (fixNumber !== null) {
      if (clone.hr !== null) clone.hr = Math.round(clone.hr);
      if (clone.cad !== null) clone.cad = Math.round(clone.cad);
      if (clone.power !== null) clone.power = Math.round(clone.power);
      delete clone.rawFloats;
    } else if (src.rawFloats !== undefined) {
      clone.rawFloats = { ...src.rawFloats };
    }

    if (activity.hasRecordedDistance && clone.dist !== null) {
      const prevDist =
        nextPoints.length > 0
          ? (nextPoints[nextPoints.length - 1].dist ?? 0)
          : 0;
      clone.dist = Math.max(prevDist, clone.dist - cumulativeAdjustment);
    }

    nextPoints.push(clone);
    lastKeptOrigIdx = i;
  }

  // If distances were GPS-derived (no recorded wheel/device distance), recompute cleanly from Haversine
  let totalDistance: number;
  if (!activity.hasRecordedDistance) {
    let cum = 0;
    let prevLat: number | null = null;
    let prevLon: number | null = null;
    let prevSeg: number | null = null;
    for (const pt of nextPoints) {
      if (pt.lat !== null && pt.lon !== null) {
        if (prevLat !== null && prevLon !== null && pt.segIndex === prevSeg) {
          cum += haversineMeters(prevLat, prevLon, pt.lat, pt.lon);
        }
        prevLat = pt.lat;
        prevLon = pt.lon;
        prevSeg = pt.segIndex;
      }
      pt.dist = cum;
    }
    totalDistance = cum;
  } else {
    totalDistance =
      nextPoints.length > 0 ? (nextPoints[nextPoints.length - 1].dist ?? 0) : 0;
  }

  // Clone and repair laps
  const nextLaps = activity.laps.map((lap) => {
    const l = { ...lap };
    if (fixNumber !== null) {
      if (l.calories !== null) l.calories = Math.round(l.calories);
      if (l.avgHr !== undefined && l.avgHr !== null) {
        l.avgHr = Math.round(l.avgHr);
      }
      if (l.maxHr !== undefined && l.maxHr !== null) {
        l.maxHr = Math.round(l.maxHr);
      }
      if (l.avgCad !== undefined && l.avgCad !== null) {
        l.avgCad = Math.round(l.avgCad);
      }
      if (l.maxCad !== undefined && l.maxCad !== null) {
        l.maxCad = Math.round(l.maxCad);
      }
      if (l.avgPower !== undefined && l.avgPower !== null) {
        l.avgPower = Math.round(l.avgPower);
      }
      if (l.maxPower !== undefined && l.maxPower !== null) {
        l.maxPower = Math.round(l.maxPower);
      }
      delete l.rawFloats;
    } else if (lap.rawFloats !== undefined) {
      l.rawFloats = { ...lap.rawFloats };
    }
    return l;
  });

  // Recompute timestamps & duration
  let startTime: number | null = null;
  let endTime: number | null = null;
  for (const pt of nextPoints) {
    if (pt.time !== null) {
      if (startTime === null || pt.time < startTime) startTime = pt.time;
      if (endTime === null || pt.time > endTime) endTime = pt.time;
    }
  }
  const elapsedMs =
    startTime !== null && endTime !== null && endTime >= startTime
      ? endTime - startTime
      : activity.elapsedMs;
  const durationMs =
    nextPoints.length >= 2 && startTime !== null
      ? computeActiveDurationMs(nextPoints, elapsedMs)
      : activity.durationMs;

  const nextSourceMeta = { ...activity.sourceMeta };
  if (fixNumber !== null) {
    delete nextSourceMeta.sessionRawFloats;
    delete nextSourceMeta.activityRawFloats;
    delete nextSourceMeta.trackRawNumber;
  }

  return {
    ...activity,
    points: nextPoints,
    laps: nextLaps,
    totalDistance,
    startTime: startTime ?? activity.startTime,
    endTime: endTime ?? activity.endTime,
    elapsedMs,
    durationMs,
    totalCalories:
      fixNumber !== null && activity.totalCalories !== null
        ? Math.round(activity.totalCalories)
        : activity.totalCalories,
    sourceMeta: nextSourceMeta,
    hasUnrepairedFloats:
      fixNumber === null && activity.floatFindings.length > 0,
  };
}
