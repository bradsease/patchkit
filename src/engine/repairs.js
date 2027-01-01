// Automatic health check & repair engine for FIT, GPX, and TCX activities.
// Supports:
//  1. Nonstandard float fields that should be integers ('number')
//  2. GPS jump spikes ('jump')
//  3. Duplicate trackpoints ('repeat')

import {
  computeActiveDurationMs,
  formatDistance,
  haversineMeters,
} from '../model/activity.js';

const MAX_PLAUSIBLE_SPEED_MPS = 45; // 162 km/h (leaves plenty of headroom for fast cycling descents)
const EXTREME_SPEED_MPS = 65; // 234 km/h
const MIN_SPIKE_JUMP_M = 120; // minimum jump distance to avoid normal GPS drift noise
const MAX_BURST_LEN = 5; // max consecutive points in a single GPS glitch burst

function isValidCoord(pt) {
  return (
    pt &&
    pt.lat != null &&
    pt.lon != null &&
    Number.isFinite(pt.lat) &&
    Number.isFinite(pt.lon) &&
    Math.abs(pt.lat) <= 90 &&
    Math.abs(pt.lon) <= 180
  );
}

/**
 * Detect GPS jump spikes in a single activity.
 * Returns { spikeIndices: Set<number>, spikeCount: number, extraMeters: number }
 */
export function detectGpsSpikes(activity) {
  const points = activity.points || [];
  if (!activity.hasGps || points.length < 3) {
    return { spikeIndices: new Set(), spikeCount: 0, extraMeters: 0 };
  }

  // Collect indices of points that have GPS coordinates
  const gpsIndices = [];
  for (let i = 0; i < points.length; i++) {
    if (isValidCoord(points[i])) gpsIndices.push(i);
  }
  if (gpsIndices.length < 3) {
    return { spikeIndices: new Set(), spikeCount: 0, extraMeters: 0 };
  }

  // Compute median step distance for timestamp-less fallback
  const stepDists = [];
  for (let k = 1; k < gpsIndices.length; k++) {
    const a = points[gpsIndices[k - 1]];
    const b = points[gpsIndices[k]];
    if (a.segIndex === b.segIndex) {
      stepDists.push(haversineMeters(a.lat, a.lon, b.lat, b.lon));
    }
  }
  stepDists.sort((a, b) => a - b);
  const medianStep = stepDists.length > 0 ? stepDists[Math.floor(stepDists.length / 2)] : 15;
  const hasTime = activity.hasTimestamps;

  const spikeIndices = new Set();
  let spikeCount = 0;
  let extraMeters = 0;

  // Check for impossible (0, 0) null-island glitches when other points are far away
  const nonZeroPts = gpsIndices.filter(
    (idx) => Math.abs(points[idx].lat) > 0.01 || Math.abs(points[idx].lon) > 0.01
  );
  const hasRealNonZero = nonZeroPts.length >= Math.max(2, Math.floor(gpsIndices.length * 0.5));

  const isJumpStep = (a, b) => {
    if (a.segIndex !== b.segIndex) return false;
    const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    if (hasTime && a.time != null && b.time != null) {
      const dt = Math.max(0.5, (b.time - a.time) / 1000);
      const speed = d / dt;
      return (speed > MAX_PLAUSIBLE_SPEED_MPS && d > MIN_SPIKE_JUMP_M) ||
        (speed > EXTREME_SPEED_MPS && d > 60);
    }
    // No timestamps: require large jump relative to median step
    return d > Math.max(250, medianStep * 15);
  };

  const isBridgePlausible = (a, b, rawSpikePathDist) => {
    const direct = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    if (direct >= rawSpikePathDist * 0.5) return false;
    if (hasTime && a.time != null && b.time != null) {
      const dt = Math.max(0.5, (b.time - a.time) / 1000);
      return direct / dt <= MAX_PLAUSIBLE_SPEED_MPS;
    }
    return direct <= Math.max(250, medianStep * 12) || direct < rawSpikePathDist * 0.25;
  };

  // Handle single-point cold-start spike at index 0
  if (gpsIndices.length >= 3) {
    const p0 = points[gpsIndices[0]];
    const p1 = points[gpsIndices[1]];
    const p2 = points[gpsIndices[2]];
    const d01 = haversineMeters(p0.lat, p0.lon, p1.lat, p1.lon);
    const d12 = haversineMeters(p1.lat, p1.lon, p2.lat, p2.lon);
    const isNullIsland0 = hasRealNonZero && Math.abs(p0.lat) < 0.0001 && Math.abs(p0.lon) < 0.0001 && d01 > 500;
    if ((isJumpStep(p0, p1) && !isJumpStep(p1, p2) && d01 > Math.max(200, d12 * 8)) || isNullIsland0) {
      spikeIndices.add(gpsIndices[0]);
      spikeCount++;
      extraMeters += d01;
    }
  }

  let k = 1;
  while (k < gpsIndices.length - 1) {
    // Find last non-spike anchor before k
    let anchorIdx = k - 1;
    while (anchorIdx >= 0 && spikeIndices.has(gpsIndices[anchorIdx])) anchorIdx--;
    if (anchorIdx < 0) {
      k++;
      continue;
    }

    const prevPt = points[gpsIndices[anchorIdx]];
    const curPt = points[gpsIndices[k]];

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
    let burstPathDist = haversineMeters(prevPt.lat, prevPt.lon, curPt.lat, curPt.lon);

    for (let burstLen = 1; burstLen <= MAX_BURST_LEN && k + burstLen < gpsIndices.length; burstLen++) {
      const lastInBurst = points[gpsIndices[k + burstLen - 1]];
      const candidate = points[gpsIndices[k + burstLen]];
      if (candidate.segIndex !== prevPt.segIndex) break;

      const stepToCandidate = haversineMeters(
        lastInBurst.lat,
        lastInBurst.lon,
        candidate.lat,
        candidate.lon
      );
      const totalThroughBurst = burstPathDist + stepToCandidate;

      if (isNullIsland || isBridgePlausible(prevPt, candidate, totalThroughBurst)) {
        recoveredAt = k + burstLen;
        burstPathDist = totalThroughBurst;
        break;
      }
      burstPathDist += stepToCandidate;
    }

    if (recoveredAt !== -1) {
      const nextPt = points[gpsIndices[recoveredAt]];
      const directDist = haversineMeters(prevPt.lat, prevPt.lon, nextPt.lat, nextPt.lon);
      for (let j = k; j < recoveredAt; j++) {
        spikeIndices.add(gpsIndices[j]);
      }
      spikeCount++;
      if (activity.hasRecordedDistance && prevPt.dist != null && nextPt.dist != null) {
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
  if (gpsIndices.length >= 3) {
    const lastK = gpsIndices.length - 1;
    const prevK = lastK - 1;
    const prev2K = lastK - 2;
    if (!spikeIndices.has(gpsIndices[prevK]) && !spikeIndices.has(gpsIndices[lastK])) {
      const pA = points[gpsIndices[prev2K]];
      const pB = points[gpsIndices[prevK]];
      const pC = points[gpsIndices[lastK]];
      const dAB = haversineMeters(pA.lat, pA.lon, pB.lat, pB.lon);
      const dBC = haversineMeters(pB.lat, pB.lon, pC.lat, pC.lon);
      const isNullIslandEnd =
        hasRealNonZero && Math.abs(pC.lat) < 0.0001 && Math.abs(pC.lon) < 0.0001 && dBC > 500;
      if ((isJumpStep(pB, pC) && !isJumpStep(pA, pB) && dBC > Math.max(200, dAB * 8)) || isNullIslandEnd) {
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
 * Returns { duplicateIndices: Set<number>, duplicateCount: number }
 */
export function detectDuplicatePoints(activity) {
  const points = activity.points || [];
  const duplicateIndices = new Set();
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
    if (prev.time != null && cur.time != null) {
      // Same exact timestamp on consecutive trackpoints is redundant
      if (cur.time === prev.time) {
        isDup = true;
      }
    } else if (
      prev.lat != null &&
      cur.lat != null &&
      prev.lon != null &&
      cur.lon != null
    ) {
      // No timestamps: identical consecutive position + elevation + sensors
      const samePos =
        Math.abs(prev.lat - cur.lat) < 1e-7 && Math.abs(prev.lon - cur.lon) < 1e-7;
      const sameEle =
        (prev.ele == null && cur.ele == null) ||
        (prev.ele != null && cur.ele != null && Math.abs(prev.ele - cur.ele) < 1e-3);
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

function formatListEn(items) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Inspect a parsed activity and return plain-English repair items.
 */
export function detectIssues(activity) {
  const issues = [];

  // 1. GPS jump spikes
  const spikes = detectGpsSpikes(activity);
  if (spikes.spikeCount > 0) {
    issues.push({
      id: `${activity.id}:jump`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'jump',
      title: spikes.spikeCount === 1 ? 'Remove a GPS jump' : `Remove ${spikes.spikeCount} GPS jumps`,
      spikeIndices: spikes.spikeIndices,
      spikeCount: spikes.spikeCount,
      extraMeters: spikes.extraMeters,
      describe(imperial) {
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
      describe() {
        if (dups.duplicateCount === 1) {
          return 'One point was recorded twice. It can distort your pace.';
        }
        return `${dups.duplicateCount} points were recorded twice. They can distort your pace.`;
      },
    });
  }

  // 3. Nonstandard float fields where whole numbers are expected
  const floats = activity.floatFindings || [];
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
      describe() {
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
export function applyRepairsToActivity(activity, issues, selectedRepairIds) {
  const fixJump = issues.find((i) => i.type === 'jump' && selectedRepairIds.has(i.id));
  const fixRepeat = issues.find((i) => i.type === 'repeat' && selectedRepairIds.has(i.id));
  const fixNumber = issues.find((i) => i.type === 'number' && selectedRepairIds.has(i.id));

  if (!fixJump && !fixRepeat && !fixNumber) {
    return {
      ...activity,
      hasUnrepairedFloats: (activity.floatFindings?.length || 0) > 0,
    };
  }

  const origPoints = activity.points || [];
  const removedSpikes = fixJump ? fixJump.spikeIndices : new Set();
  const removedDups = fixRepeat ? fixRepeat.duplicateIndices : new Set();

  // Build filtered points with distance adjustment for removed GPS spikes
  const nextPoints = [];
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
        if (prev.hr == null && dup.hr != null) prev.hr = dup.hr;
        if (prev.cad == null && dup.cad != null) prev.cad = dup.cad;
        if (prev.power == null && dup.power != null) prev.power = dup.power;
        if (prev.ele == null && dup.ele != null) prev.ele = dup.ele;
      }
      continue;
    }

    const src = origPoints[i];

    // If one or more GPS spikes were skipped between lastKeptOrigIdx and i,
    // adjust cumulative distance so the spike's extra distance is subtracted accurately.
    if (fixJump && activity.hasRecordedDistance) {
      if (lastKeptOrigIdx === -1 && i > 0) {
        // Leading spike(s) removed: shift distance origin to first kept point
        cumulativeAdjustment += src.dist || 0;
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
          if (anchor.segIndex === src.segIndex && isValidCoord(anchor) && isValidCoord(src)) {
            const rawDelta = Math.max(0, (src.dist ?? 0) - (anchor.dist ?? 0));
            const directDelta = haversineMeters(anchor.lat, anchor.lon, src.lat, src.lon);
            if (rawDelta > directDelta) {
              cumulativeAdjustment += rawDelta - directDelta;
            }
          }
        }
      }
    }

    const clone = { ...src };
    if (fixNumber) {
      if (clone.hr != null) clone.hr = Math.round(clone.hr);
      if (clone.cad != null) clone.cad = Math.round(clone.cad);
      if (clone.power != null) clone.power = Math.round(clone.power);
      delete clone.rawFloats;
    } else if (src.rawFloats) {
      clone.rawFloats = { ...src.rawFloats };
    }

    if (activity.hasRecordedDistance && clone.dist != null) {
      const prevDist = nextPoints.length > 0 ? nextPoints[nextPoints.length - 1].dist : 0;
      clone.dist = Math.max(prevDist, clone.dist - cumulativeAdjustment);
    }

    nextPoints.push(clone);
    lastKeptOrigIdx = i;
  }

  // If distances were GPS-derived (no recorded wheel/device distance), recompute cleanly from Haversine
  let totalDistance = 0;
  if (!activity.hasRecordedDistance) {
    let cum = 0;
    let prevLat = null;
    let prevLon = null;
    let prevSeg = null;
    for (const pt of nextPoints) {
      if (pt.lat != null && pt.lon != null) {
        if (prevLat != null && prevLon != null && pt.segIndex === prevSeg) {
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
    totalDistance = nextPoints.length > 0 ? nextPoints[nextPoints.length - 1].dist ?? 0 : 0;
  }

  // Clone and repair laps
  const nextLaps = (activity.laps || []).map((lap) => {
    const l = { ...lap };
    if (fixNumber) {
      if (l.calories != null) l.calories = Math.round(l.calories);
      if (l.avgHr != null) l.avgHr = Math.round(l.avgHr);
      if (l.maxHr != null) l.maxHr = Math.round(l.maxHr);
      if (l.avgCad != null) l.avgCad = Math.round(l.avgCad);
      if (l.maxCad != null) l.maxCad = Math.round(l.maxCad);
      if (l.avgPower != null) l.avgPower = Math.round(l.avgPower);
      if (l.maxPower != null) l.maxPower = Math.round(l.maxPower);
      delete l.rawFloats;
    } else if (lap.rawFloats) {
      l.rawFloats = { ...lap.rawFloats };
    }
    return l;
  });

  // Recompute timestamps & duration
  let startTime = null;
  let endTime = null;
  for (const pt of nextPoints) {
    if (pt.time != null) {
      if (startTime == null || pt.time < startTime) startTime = pt.time;
      if (endTime == null || pt.time > endTime) endTime = pt.time;
    }
  }
  const elapsedMs =
    startTime != null && endTime != null && endTime >= startTime ? endTime - startTime : activity.elapsedMs;
  const durationMs =
    nextPoints.length >= 2 && startTime != null
      ? computeActiveDurationMs(nextPoints, elapsedMs)
      : activity.durationMs;

  const nextSourceMeta = { ...(activity.sourceMeta || {}) };
  if (fixNumber) {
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
      fixNumber && activity.totalCalories != null
        ? Math.round(activity.totalCalories)
        : activity.totalCalories,
    sourceMeta: nextSourceMeta,
    hasUnrepairedFloats: !fixNumber && (activity.floatFindings?.length || 0) > 0,
  };
}
