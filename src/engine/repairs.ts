// Automatic health check & repair engine for FIT, GPX, and TCX activities.
// Supports:
//  1. Nonstandard float fields that should be integers ('number')
//  2. GPS jump spikes ('jump')
//  3. Duplicate trackpoints ('repeat')
//  4. Invalid heart rate readings: 0 bpm, < 30 bpm, or > 250 bpm ('heart')
//  5. Elevation spikes and cold-start altitude glitches ('elevation')
//  6. Salvaged corrupt or truncated FIT files ('salvage')

import {
  computeActiveDurationMs,
  formatDistance,
  formatElevation,
  haversineMeters,
  type FloatFinding,
  type Lap,
  type ParsedActivity,
  type SalvageReason,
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

export interface InvalidHeartRateResult {
  invalidIndices: Set<number>;
  invalidCount: number;
  totalHrCount: number;
  allInvalid: boolean;
  zeroCount: number;
  lowCount: number;
  highCount: number;
}

export interface InvalidHeartRateIssue {
  id: string;
  fileId: string;
  filename: string;
  type: 'heart';
  title: string;
  invalidIndices: Set<number>;
  invalidCount: number;
  allInvalid: boolean;
  zeroCount: number;
  lowCount: number;
  highCount: number;
  describe: (imperial: boolean) => string;
}

export interface ElevationSpikeResult {
  spikeIndices: Set<number>;
  repairedElevations: Map<number, number>;
  spikeCount: number;
  pointCount: number;
  fakeGainMeters: number;
  fakeLossMeters: number;
}

export interface ElevationSpikeIssue {
  id: string;
  fileId: string;
  filename: string;
  type: 'elevation';
  title: string;
  spikeIndices: Set<number>;
  repairedElevations: Map<number, number>;
  spikeCount: number;
  pointCount: number;
  fakeGainMeters: number;
  fakeLossMeters: number;
  describe: (imperial: boolean) => string;
}

export interface FitSalvageIssue {
  id: string;
  fileId: string;
  filename: string;
  type: 'salvage';
  title: string;
  required: true;
  reasons: SalvageReason[];
  recoveredPoints: number;
  bytesRead: number;
  totalBytes: number;
  describe: (imperial: boolean) => string;
}

export type RepairIssue =
  | FitSalvageIssue
  | GpsJumpIssue
  | DuplicatePointsIssue
  | FloatFieldIssue
  | InvalidHeartRateIssue
  | ElevationSpikeIssue;

export function isRequiredIssue(issue: RepairIssue): boolean {
  return issue.type === 'salvage';
}

interface CoordTrackPoint extends TrackPoint {
  lat: number;
  lon: number;
}

interface EleTrackPoint extends TrackPoint {
  ele: number;
}

const MAX_PLAUSIBLE_SPEED_MPS = 45; // 162 km/h (leaves plenty of headroom for fast cycling descents)
const EXTREME_SPEED_MPS = 65; // 234 km/h
const MIN_SPIKE_JUMP_M = 120; // minimum jump distance to avoid normal GPS drift noise
const MAX_BURST_LEN = 5; // max consecutive points in a single GPS glitch burst
export const MIN_VALID_HR_BPM = 30;
export const MAX_VALID_HR_BPM = 250;
export const MIN_ELE_SPIKE_M = 50; // minimum detrended vertical excursion in meters
export const MIN_DETRENDED_IMPULSE_MPS = 10; // minimum detrended residual impulse rate (m/s)
const MAX_ELE_BURST_LEN = 10; // max consecutive points in a mid-track elevation spike burst
const MAX_ELE_EDGE_BURST_LEN = 12; // max leading/trailing cold-start burst length
const LOCAL_SLOPE_WINDOW = 4; // number of clean neighbor steps used to estimate local slope
const SETTLING_DETRENDED_MPS = 5; // rapid convergence tail relative to settled slope
const MIN_SETTLING_DELTA_M = 5;
const MIN_TIMELESS_SPIKE_GRADE = 3.0; // >300% vertical wall when timestamps are unavailable or non-advancing

export function isInvalidHeartRate(
  hr: number | null | undefined,
): hr is number {
  return (
    hr !== null &&
    hr !== undefined &&
    Number.isFinite(hr) &&
    (hr < MIN_VALID_HR_BPM || hr > MAX_VALID_HR_BPM)
  );
}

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

/**
 * Detect invalid or physiologically impossible heart rate readings:
 * 0 bpm, < 30 bpm, or > 250 bpm.
 */
export function detectInvalidHeartRate(
  activity: ParsedActivity,
): InvalidHeartRateResult {
  const invalidIndices = new Set<number>();
  let totalHrCount = 0;
  let zeroCount = 0;
  let lowCount = 0;
  let highCount = 0;

  for (let i = 0; i < activity.points.length; i++) {
    const hr = activity.points[i].hr;
    if (hr === null || !Number.isFinite(hr)) continue;
    totalHrCount++;
    if (hr === 0) {
      invalidIndices.add(i);
      zeroCount++;
    } else if (hr < MIN_VALID_HR_BPM) {
      invalidIndices.add(i);
      lowCount++;
    } else if (hr > MAX_VALID_HR_BPM) {
      invalidIndices.add(i);
      highCount++;
    }
  }

  const invalidCount = invalidIndices.size;
  return {
    invalidIndices,
    invalidCount,
    totalHrCount,
    allInvalid: totalHrCount > 0 && invalidCount === totalHrCount,
    zeroCount,
    lowCount,
    highCount,
  };
}

function hasValidEle(pt: TrackPoint | undefined): pt is EleTrackPoint {
  return pt !== undefined && pt.ele !== null && Number.isFinite(pt.ele);
}

function roundEle(val: number): number {
  return Math.round(val * 100) / 100;
}

function eleStepHorizontalMeters(
  a: EleTrackPoint,
  b: EleTrackPoint,
): number | null {
  if (isValidCoord(a) && isValidCoord(b)) {
    return haversineMeters(a.lat, a.lon, b.lat, b.lon);
  }
  if (
    a.dist !== null &&
    b.dist !== null &&
    Number.isFinite(a.dist) &&
    Number.isFinite(b.dist) &&
    b.dist >= a.dist
  ) {
    return b.dist - a.dist;
  }
  return null;
}

function interpolateElevation(
  anchor: EleTrackPoint,
  recovered: EleTrackPoint,
  pt: EleTrackPoint,
  offset: number,
  span: number,
): number {
  let frac: number;
  if (
    anchor.time !== null &&
    recovered.time !== null &&
    pt.time !== null &&
    recovered.time > anchor.time
  ) {
    frac = Math.max(
      0,
      Math.min(1, (pt.time - anchor.time) / (recovered.time - anchor.time)),
    );
  } else if (
    anchor.dist !== null &&
    recovered.dist !== null &&
    pt.dist !== null &&
    recovered.dist > anchor.dist
  ) {
    frac = Math.max(
      0,
      Math.min(1, (pt.dist - anchor.dist) / (recovered.dist - anchor.dist)),
    );
  } else {
    frac = offset / span;
  }
  return roundEle(anchor.ele + (recovered.ele - anchor.ele) * frac);
}

/**
 * Detect unrealistic elevation spikes and leading/trailing cold-start altitude
 * glitches within continuous track segments.
 */
export function detectElevationSpikes(
  activity: ParsedActivity,
): ElevationSpikeResult {
  const points = activity.points;
  const spikeIndices = new Set<number>();
  const repairedElevations = new Map<number, number>();
  if (points.length < 3) {
    return {
      spikeIndices,
      repairedElevations,
      spikeCount: 0,
      pointCount: 0,
      fakeGainMeters: 0,
      fakeLossMeters: 0,
    };
  }

  // Group elevation-bearing points by track segment
  interface IndexedElePoint {
    origIdx: number;
    pt: EleTrackPoint;
  }
  const segments = new Map<number, IndexedElePoint[]>();
  const allSteps: number[] = [];

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!hasValidEle(pt)) continue;
    const list = segments.get(pt.segIndex);
    if (list !== undefined) {
      allSteps.push(Math.abs(pt.ele - list[list.length - 1].pt.ele));
      list.push({ origIdx: i, pt });
    } else {
      segments.set(pt.segIndex, [{ origIdx: i, pt }]);
    }
  }

  allSteps.sort((a, b) => a - b);
  const medianEleStep =
    allSteps.length > 0 ? allSteps[Math.floor((allSteps.length - 1) / 2)] : 1;

  const stepDt = (a: EleTrackPoint, b: EleTrackPoint): number | null => {
    if (a.time !== null && b.time !== null && b.time > a.time) {
      return Math.max(0.5, (b.time - a.time) / 1000);
    }
    return null;
  };

  const medianOf = (values: number[]): number | null => {
    if (values.length === 0) return null;
    values.sort((x, y) => x - y);
    return values[Math.floor((values.length - 1) / 2)];
  };

  const isTimelessJump = (
    a: EleTrackPoint,
    b: EleTrackPoint,
    deltaM: number,
  ): boolean => {
    const absDelta = Math.abs(deltaM);
    if (absDelta <= MIN_ELE_SPIKE_M) return false;
    const hDist = eleStepHorizontalMeters(a, b);
    if (hDist !== null) {
      return absDelta / Math.max(1, hDist) > MIN_TIMELESS_SPIKE_GRADE;
    }
    return absDelta > Math.max(100, medianEleStep * 15);
  };

  // Edge jump classifier for leading/trailing cold-start settling:
  // Requires a large actual jump (>50 m) that ALSO departs >50 m from the
  // settled baseline slope and exceeds the baseline's own vertical speed,
  // so smooth high-speed starts/finishes (e.g., -25 m/s skiing, -60 m/s
  // skydiving, or plane-to-freefall transitions) never false-positive.
  const isEdgeJumpStep = (
    a: EleTrackPoint,
    b: EleTrackPoint,
    baselineSlope: number | null,
  ): boolean => {
    const actualDele = b.ele - a.ele;
    const absActual = Math.abs(actualDele);
    if (absActual <= MIN_ELE_SPIKE_M) return false;

    const dt = stepDt(a, b);
    if (dt !== null) {
      const slope = baselineSlope ?? 0;
      const detrendedDele = actualDele - slope * dt;
      const absDetrended = Math.abs(detrendedDele);
      if (absDetrended <= MIN_ELE_SPIKE_M) return false;
      const actualRate = absActual / dt;
      const detrendedRate = absDetrended / dt;
      const minEdgeRate = Math.max(
        MIN_DETRENDED_IMPULSE_MPS,
        Math.abs(slope) * 2.5,
      );
      return (
        actualRate > minEdgeRate && detrendedRate > MIN_DETRENDED_IMPULSE_MPS
      );
    }

    return isTimelessJump(a, b, actualDele);
  };

  const isSettlingStep = (
    a: EleTrackPoint,
    b: EleTrackPoint,
    baselineSlope: number | null,
  ): boolean => {
    const actualDele = b.ele - a.ele;
    const dt = stepDt(a, b);
    if (dt !== null) {
      const slope = baselineSlope ?? 0;
      const detrendedDele = Math.abs(actualDele - slope * dt);
      const rateThresh = Math.max(
        SETTLING_DETRENDED_MPS,
        Math.abs(slope) * 0.5,
      );
      return (
        detrendedDele > MIN_SETTLING_DELTA_M && detrendedDele / dt > rateThresh
      );
    }
    const hDist = eleStepHorizontalMeters(a, b);
    if (hDist !== null) {
      return (
        Math.abs(actualDele) > 10 &&
        Math.abs(actualDele) / Math.max(1, hDist) > 2.0
      );
    }
    return false;
  };

  // Entry shock check for Pass 2 mid-track return-to-baseline spikes:
  // Checks whether step a -> b departs sharply from the local pre-anchor slope.
  const isMidTrackEntryShock = (
    a: EleTrackPoint,
    b: EleTrackPoint,
    preSlope: number | null,
  ): boolean => {
    const actualDele = b.ele - a.ele;
    const dt = stepDt(a, b);
    if (dt !== null) {
      if (preSlope !== null) {
        const detrended = Math.abs(actualDele - preSlope * dt);
        return (
          detrended > MIN_ELE_SPIKE_M &&
          detrended / dt > MIN_DETRENDED_IMPULSE_MPS
        );
      }
      // No prior slope yet (e.g., anchor at index 0): let the bridge check decide
      return (
        Math.abs(actualDele) > MIN_ELE_SPIKE_M &&
        Math.abs(actualDele) / dt > MIN_DETRENDED_IMPULSE_MPS
      );
    }
    return isTimelessJump(a, b, actualDele);
  };

  let spikeCount = 0;
  let fakeGainMeters = 0;
  let fakeLossMeters = 0;

  for (const seg of segments.values()) {
    const n = seg.length;
    if (n < 3) continue;

    const segRepaired = new Map<number, number>(); // local index -> repaired ele
    let leadingStableIdx = 0;

    const getEffEle = (idx: number): number =>
      segRepaired.get(idx) ?? seg[idx].pt.ele;

    const localSlopeBefore = (idx: number, minIdx: number): number | null => {
      const rates: number[] = [];
      for (let i = idx; i > minIdx && rates.length < LOCAL_SLOPE_WINDOW; i--) {
        const dt = stepDt(seg[i - 1].pt, seg[i].pt);
        if (dt !== null) {
          rates.push((getEffEle(i) - getEffEle(i - 1)) / dt);
        }
      }
      return medianOf(rates);
    };

    const localSlopeAfter = (idx: number, maxIdx: number): number | null => {
      const rates: number[] = [];
      for (let i = idx; i < maxIdx && rates.length < LOCAL_SLOPE_WINDOW; i++) {
        const dt = stepDt(seg[i].pt, seg[i + 1].pt);
        if (dt !== null) {
          rates.push((seg[i + 1].pt.ele - seg[i].pt.ele) / dt);
        }
      }
      return medianOf(rates);
    };

    // Validate a mid-track burst (anchorIdx .. candIdx) using detrended
    // local residuals relative to the linear bridge between clean anchors.
    const isMidTrackBurstValid = (
      anchorIdx: number,
      candIdx: number,
      preSlope: number | null,
    ): boolean => {
      const prevPt = seg[anchorIdx].pt;
      const candPt = seg[candIdx].pt;
      const span = candIdx - anchorIdx;
      if (span < 2) return false;

      // Compute detrended residuals r[0..span] relative to the linear bridge
      const residuals: number[] = new Array<number>(span + 1);
      residuals[0] = 0;
      residuals[span] = 0;
      let maxResidual = 0;
      let peakOffset = 1;
      let burstTravel = 0;

      for (let o = 1; o < span; o++) {
        const pt = seg[anchorIdx + o].pt;
        const base = interpolateElevation(prevPt, candPt, pt, o, span);
        const r = pt.ele - base;
        residuals[o] = r;
        const absR = Math.abs(r);
        if (absR > maxResidual) {
          maxResidual = absR;
          peakOffset = o;
        }
        burstTravel += Math.abs(pt.ele - seg[anchorIdx + o - 1].pt.ele);
      }
      burstTravel += Math.abs(candPt.ele - seg[candIdx - 1].pt.ele);

      if (
        maxResidual <= MIN_ELE_SPIKE_M ||
        Math.abs(residuals[1]) <= MIN_ELE_SPIKE_M * 0.5
      ) {
        return false;
      }

      // Check sharp detrended departure on entry side and sharp return on exit side
      let maxEntryShock = 0;
      let maxEntryRate = 0;
      let maxEntryGrade = 0;
      let entryHasTime = false;
      let entryHasDist = false;
      for (let o = 1; o <= peakOffset; o++) {
        const a = seg[anchorIdx + o - 1].pt;
        const b = seg[anchorIdx + o].pt;
        const dR = Math.abs(residuals[o] - residuals[o - 1]);
        if (dR > maxEntryShock) maxEntryShock = dR;
        const dt = stepDt(a, b);
        if (dt !== null) {
          entryHasTime = true;
          const rate = dR / dt;
          if (rate > maxEntryRate) maxEntryRate = rate;
        } else {
          const hDist = eleStepHorizontalMeters(a, b);
          if (hDist !== null) {
            entryHasDist = true;
            const grade = dR / Math.max(1, hDist);
            if (grade > maxEntryGrade) maxEntryGrade = grade;
          }
        }
      }

      let maxExitShock = 0;
      let maxExitRate = 0;
      let maxExitGrade = 0;
      let exitHasTime = false;
      let exitHasDist = false;
      for (let o = peakOffset + 1; o <= span; o++) {
        const a = seg[anchorIdx + o - 1].pt;
        const b = seg[anchorIdx + o].pt;
        const dR = Math.abs(residuals[o] - residuals[o - 1]);
        if (dR > maxExitShock) maxExitShock = dR;
        const dt = stepDt(a, b);
        if (dt !== null) {
          exitHasTime = true;
          const rate = dR / dt;
          if (rate > maxExitRate) maxExitRate = rate;
        } else {
          const hDist = eleStepHorizontalMeters(a, b);
          if (hDist !== null) {
            exitHasDist = true;
            const grade = dR / Math.max(1, hDist);
            if (grade > maxExitGrade) maxExitGrade = grade;
          }
        }
      }

      if (
        maxEntryShock <= MIN_ELE_SPIKE_M * 0.5 ||
        maxExitShock <= MIN_ELE_SPIKE_M * 0.5
      ) {
        return false;
      }

      if (entryHasTime) {
        if (maxEntryRate <= MIN_DETRENDED_IMPULSE_MPS) return false;
      } else if (entryHasDist) {
        if (maxEntryGrade <= MIN_TIMELESS_SPIKE_GRADE) return false;
      } else if (maxEntryShock <= Math.max(100, medianEleStep * 15)) {
        return false;
      }

      if (exitHasTime) {
        if (maxExitRate <= MIN_DETRENDED_IMPULSE_MPS) return false;
      } else if (exitHasDist) {
        if (maxExitGrade <= MIN_TIMELESS_SPIKE_GRADE) return false;
      } else if (maxExitShock <= Math.max(100, medianEleStep * 15)) {
        return false;
      }

      // Verify bridge continuity with surrounding baseline (return-to-baseline)
      const directDiff = Math.abs(candPt.ele - prevPt.ele);
      const dtBridge = stepDt(prevPt, candPt);
      if (dtBridge !== null) {
        const bridgeSlope = (candPt.ele - prevPt.ele) / dtBridge;
        if (preSlope !== null) {
          const extrapError = Math.abs(
            candPt.ele - (prevPt.ele + preSlope * dtBridge),
          );
          if (extrapError > Math.max(25, maxResidual * 0.4)) return false;
          if (
            Math.abs(bridgeSlope - preSlope) >
            Math.max(MIN_DETRENDED_IMPULSE_MPS, Math.abs(preSlope) * 0.5)
          ) {
            return false;
          }
        } else {
          if (directDiff >= burstTravel * 0.5) return false;
          // If anchor..cand-1 is itself a steady straight line (anchor->anchor+1
          // matches the internal slope of anchor+1..cand-1), then anchor+1 is not
          // a spike departure; cand is the outlier instead (e.g., a trailing spike
          // after a steady descent). Symmetrically, if cand lies on internalSlope
          // extrapolated from anchor+1 (and internalSlope agrees with postSlope
          // when available), then anchor+1..cand is the true baseline and anchor
          // is a leading cold-start outlier.
          const postSlope = localSlopeAfter(candIdx, n - 1);
          if (span >= 3) {
            const dt01 = stepDt(prevPt, seg[anchorIdx + 1].pt);
            const internalSlope = localSlopeAfter(anchorIdx + 1, candIdx - 1);
            if (internalSlope !== null) {
              if (
                dt01 !== null &&
                Math.abs(
                  seg[anchorIdx + 1].pt.ele - prevPt.ele - internalSlope * dt01,
                ) <= MIN_ELE_SPIKE_M
              ) {
                return false;
              }
              const dtInternal = stepDt(seg[anchorIdx + 1].pt, candPt);
              const internalMatchesPost =
                postSlope === null ||
                Math.abs(internalSlope - postSlope) <=
                  Math.max(
                    MIN_DETRENDED_IMPULSE_MPS,
                    Math.abs(postSlope) * 0.5,
                  );
              if (
                dtInternal !== null &&
                internalMatchesPost &&
                Math.abs(
                  candPt.ele -
                    (seg[anchorIdx + 1].pt.ele + internalSlope * dtInternal),
                ) <= MIN_ELE_SPIKE_M
              ) {
                return false;
              }
            }
          }
          // No preSlope yet (anchor at start of segment): verify cand actually
          // matches the subsequent baseline (either local postSlope or 2-step
          // slope across an immediately following alternating spike) so a later
          // spike itself is never mistaken for a clean recovery anchor.
          if (postSlope !== null) {
            const matchesPost =
              Math.abs(bridgeSlope - postSlope) <=
              Math.max(MIN_DETRENDED_IMPULSE_MPS, Math.abs(postSlope) * 0.5);
            let matchesTwoStep = false;
            if (!matchesPost && candIdx + 2 < n) {
              const dt2 = stepDt(candPt, seg[candIdx + 2].pt);
              if (dt2 !== null) {
                const slope2 = (seg[candIdx + 2].pt.ele - candPt.ele) / dt2;
                matchesTwoStep =
                  Math.abs(bridgeSlope - slope2) <=
                  Math.max(MIN_DETRENDED_IMPULSE_MPS, Math.abs(slope2) * 0.5);
              }
            }
            if (!matchesPost && !matchesTwoStep) {
              return false;
            }
          }
        }
        return true;
      }

      if (directDiff >= burstTravel * 0.5) return false;
      const hDistBridge = eleStepHorizontalMeters(prevPt, candPt);
      if (hDistBridge !== null) {
        return directDiff / Math.max(1, hDistBridge) <= 1.5;
      }
      return directDiff <= Math.max(MIN_ELE_SPIKE_M, medianEleStep * 10);
    };

    // Pass 1: Leading cold-start altitude burst (settling detection)
    const maxLeading = Math.min(MAX_ELE_EDGE_BURST_LEN, Math.floor(n / 2));
    let hadLeadingFix = false;
    for (let j = 1; j <= maxLeading; j++) {
      const preSlope =
        j - 1 > leadingStableIdx
          ? localSlopeBefore(j - 1, leadingStableIdx)
          : null;
      // If this step simply continues an already steady leading ramp/descent,
      // it is not a cold-start discontinuity.
      const dtStep = stepDt(seg[j - 1].pt, seg[j].pt);
      if (
        preSlope !== null &&
        dtStep !== null &&
        Math.abs(seg[j].pt.ele - seg[j - 1].pt.ele - preSlope * dtStep) <=
          MIN_ELE_SPIKE_M
      ) {
        continue;
      }

      // If seg[j - 1] departs sharply and bridges cleanly across a short burst
      // back to the baseline, it is already at the true elevation (a mid-track
      // spike, not a leading cold-start). Check this before the stricter edge
      // speed guard so Pass 1 never skips an entry edge and misclassifies its
      // return edge as a cold-start.
      if (isMidTrackEntryShock(seg[j - 1].pt, seg[j].pt, preSlope)) {
        let bridgesBack = false;
        for (
          let burstLen = 1;
          burstLen <= MAX_ELE_BURST_LEN && j + burstLen < n;
          burstLen++
        ) {
          if (isMidTrackBurstValid(j - 1, j + burstLen, preSlope)) {
            bridgesBack = true;
            break;
          }
        }
        if (bridgesBack) {
          break;
        }
      }

      const immediatePostSlope = localSlopeAfter(j, n - 1);
      if (!isEdgeJumpStep(seg[j - 1].pt, seg[j].pt, immediatePostSlope)) {
        continue;
      }

      // Advance past any remaining jump steps or rapid altimeter settling tail
      let s = j;
      const maxSettleIdx = Math.min(n - 2, maxLeading + 6);
      while (s < maxSettleIdx) {
        const aheadSlope = localSlopeAfter(Math.min(n - 2, s + 2), n - 1);
        if (
          isEdgeJumpStep(seg[s].pt, seg[s + 1].pt, aheadSlope) ||
          isSettlingStep(seg[s].pt, seg[s + 1].pt, aheadSlope)
        ) {
          s++;
        } else {
          break;
        }
      }

      // Confirm against the actual local settled slope after s, requiring at
      // least 2 stable points remaining and a genuine >50 m cold-start glitch.
      const postSlope = localSlopeAfter(s, n - 1);
      if (
        n - s >= 2 &&
        isEdgeJumpStep(seg[j - 1].pt, seg[j].pt, postSlope) &&
        !isEdgeJumpStep(seg[s].pt, seg[s + 1].pt, postSlope)
      ) {
        const stableEle = roundEle(seg[s].pt.ele);
        let maxDev = 0;
        for (let idx = 0; idx < s; idx++) {
          const dev = Math.abs(seg[idx].pt.ele - stableEle);
          if (dev > maxDev) maxDev = dev;
        }
        if (maxDev > MIN_ELE_SPIKE_M) {
          for (let idx = 0; idx < s; idx++) {
            segRepaired.set(idx, stableEle);
          }
          leadingStableIdx = s;
          if (!hadLeadingFix) {
            hadLeadingFix = true;
            spikeCount++;
          }
          j = s;
          continue;
        }
      }
      break;
    }

    // Pass 2: Mid-track elevation spikes (detrended local-residual return-to-baseline)
    let k = Math.max(1, leadingStableIdx + 1);
    while (k < n - 1) {
      let anchorIdx = k - 1;
      while (anchorIdx > leadingStableIdx && segRepaired.has(anchorIdx)) {
        anchorIdx--;
      }
      if (anchorIdx < leadingStableIdx || segRepaired.has(anchorIdx)) {
        k++;
        continue;
      }

      const prevPt = seg[anchorIdx].pt;
      const curPt = seg[k].pt;
      const preSlope =
        anchorIdx > leadingStableIdx
          ? localSlopeBefore(anchorIdx, leadingStableIdx)
          : null;
      if (!isMidTrackEntryShock(prevPt, curPt, preSlope)) {
        k++;
        continue;
      }

      let recoveredAt = -1;
      for (
        let burstLen = 1;
        burstLen <= MAX_ELE_BURST_LEN && k + burstLen < n;
        burstLen++
      ) {
        const candIdx = k + burstLen;
        if (!isMidTrackBurstValid(anchorIdx, candIdx, preSlope)) {
          continue;
        }

        // If the candidate is still rapidly settling closer to the bridge baseline, keep extending
        if (candIdx + 1 < n && burstLen < MAX_ELE_BURST_LEN) {
          const cand = seg[candIdx].pt;
          const afterCand = seg[candIdx + 1].pt;
          const dtCand = stepDt(prevPt, cand);
          const dtAfter = stepDt(prevPt, afterCand);
          const refSlope = preSlope ?? localSlopeAfter(candIdx + 1, n - 1) ?? 0;
          const candErr =
            dtCand !== null
              ? Math.abs(cand.ele - (prevPt.ele + refSlope * dtCand))
              : Math.abs(cand.ele - prevPt.ele);
          const afterErr =
            dtAfter !== null
              ? Math.abs(afterCand.ele - (prevPt.ele + refSlope * dtAfter))
              : Math.abs(afterCand.ele - prevPt.ele);
          if (
            afterErr < candErr &&
            (isEdgeJumpStep(cand, afterCand, refSlope) ||
              isSettlingStep(cand, afterCand, refSlope))
          ) {
            continue;
          }
        }
        recoveredAt = candIdx;
        break;
      }

      if (recoveredAt !== -1) {
        const nextPt = seg[recoveredAt].pt;
        const span = recoveredAt - anchorIdx;
        for (let m = k; m < recoveredAt; m++) {
          segRepaired.set(
            m,
            interpolateElevation(
              prevPt,
              nextPt,
              seg[m].pt,
              m - anchorIdx,
              span,
            ),
          );
        }
        spikeCount++;
        k = recoveredAt + 1;
      } else {
        k++;
      }
    }

    // Pass 3: Trailing end-of-track altitude glitch burst (settling detection)
    const stepMatchesSlope = (
      a: EleTrackPoint,
      b: EleTrackPoint,
      slope: number,
    ): boolean => {
      const dt = stepDt(a, b);
      if (dt === null) return false;
      return Math.abs(b.ele - a.ele - slope * dt) <= MIN_ELE_SPIKE_M;
    };

    const minTrailingAnchor = Math.max(
      leadingStableIdx + 1,
      Math.ceil(n / 2) - 1,
      n - 1 - MAX_ELE_EDGE_BURST_LEN,
    );
    for (let j = minTrailingAnchor + 1; j < n; j++) {
      if (segRepaired.has(j) || segRepaired.has(j - 1)) continue;
      const preSlope = localSlopeBefore(j - 1, leadingStableIdx);
      if (!isEdgeJumpStep(seg[j - 1].pt, seg[j].pt, preSlope)) continue;

      // If j .. n - 1 continues smoothly at a steady post-transition slope
      // matching seg[j - 1] -> seg[j] (e.g., flat traverse into a sustained
      // fast ski descent or lift), treat it as legitimate terrain rather than
      // a trailing glitch.
      if (n - 1 - j >= 2) {
        const postSlope = localSlopeAfter(j, n - 1);
        if (
          postSlope !== null &&
          stepMatchesSlope(seg[j - 1].pt, seg[j].pt, postSlope)
        ) {
          let steadyPost = true;
          for (let m = j; m < n - 1; m++) {
            if (!stepMatchesSlope(seg[m].pt, seg[m + 1].pt, postSlope)) {
              steadyPost = false;
              break;
            }
          }
          if (steadyPost) {
            break;
          }
          continue;
        }
      }

      let s = j - 1;
      while (s > minTrailingAnchor && !segRepaired.has(s - 1)) {
        const stepSlope = localSlopeBefore(s - 1, leadingStableIdx) ?? preSlope;
        if (
          isEdgeJumpStep(seg[s - 1].pt, seg[s].pt, stepSlope) ||
          isSettlingStep(seg[s - 1].pt, seg[s].pt, stepSlope)
        ) {
          s--;
        } else {
          break;
        }
      }

      const anchorSlope = localSlopeBefore(s, leadingStableIdx);
      if (
        s >= leadingStableIdx + 1 &&
        !segRepaired.has(s) &&
        !(
          s > leadingStableIdx &&
          !segRepaired.has(s - 1) &&
          isEdgeJumpStep(seg[s - 1].pt, seg[s].pt, anchorSlope)
        )
      ) {
        const stableEle = roundEle(seg[s].pt.ele);
        let maxDev = 0;
        for (let idx = s + 1; idx < n; idx++) {
          const dev = Math.abs(seg[idx].pt.ele - stableEle);
          if (dev > maxDev) maxDev = dev;
        }
        if (maxDev > MIN_ELE_SPIKE_M) {
          for (let idx = s + 1; idx < n; idx++) {
            segRepaired.set(idx, stableEle);
          }
          spikeCount++;
        }
      }
      break;
    }

    if (segRepaired.size > 0) {
      let rawGain = 0;
      let rawLoss = 0;
      let repairedGain = 0;
      let repairedLoss = 0;

      for (let i = 1; i < n; i++) {
        const rawDiff = seg[i].pt.ele - seg[i - 1].pt.ele;
        if (rawDiff > 0) rawGain += rawDiff;
        else rawLoss += -rawDiff;

        const prevNew = segRepaired.get(i - 1) ?? seg[i - 1].pt.ele;
        const curNew = segRepaired.get(i) ?? seg[i].pt.ele;
        const newDiff = curNew - prevNew;
        if (newDiff > 0) repairedGain += newDiff;
        else repairedLoss += -newDiff;
      }

      fakeGainMeters += Math.max(0, rawGain - repairedGain);
      fakeLossMeters += Math.max(0, rawLoss - repairedLoss);

      for (const [localIdx, newEle] of segRepaired.entries()) {
        const origIdx = seg[localIdx].origIdx;
        spikeIndices.add(origIdx);
        repairedElevations.set(origIdx, newEle);
      }
    }
  }

  return {
    spikeIndices,
    repairedElevations,
    spikeCount,
    pointCount: spikeIndices.size,
    fakeGainMeters,
    fakeLossMeters,
  };
}

function formatListEn(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function describeSalvageReasons(reasons: readonly SalvageReason[]): string {
  const phrases: string[] = [];
  const hasCrc =
    reasons.includes('bad-file-crc') || reasons.includes('bad-header-crc');
  const hasEof = reasons.includes('unexpected-eof');
  const hasChain = reasons.includes('corrupt-chained-header');
  const hasRecord = reasons.includes('corrupt-record');

  if (hasCrc) phrases.push('had a bad checksum');
  if (hasEof) phrases.push('ended early');
  if (hasChain) phrases.push('had a damaged chained section');
  if (hasRecord) phrases.push('hit damaged data');

  if (phrases.length === 0) return 'was damaged';
  return formatListEn(phrases);
}

/**
 * Inspect a parsed activity and return plain-English repair items.
 */
export function detectIssues(activity: ParsedActivity): RepairIssue[] {
  const issues: RepairIssue[] = [];

  // 0. Salvaged corrupt or truncated FIT file (always applied on export)
  if (activity.salvage !== undefined) {
    const salvage = activity.salvage;
    issues.push({
      id: `${activity.id}:salvage`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'salvage',
      title: 'Rebuild damaged FIT file',
      required: true,
      reasons: [...salvage.reasons],
      recoveredPoints: salvage.recoveredPoints,
      bytesRead: salvage.bytesRead,
      totalBytes: salvage.totalBytes,
      describe(): string {
        const pts =
          salvage.recoveredPoints === 1
            ? '1 point'
            : `${salvage.recoveredPoints} points`;
        const reasonClause = describeSalvageReasons(salvage.reasons);
        if (
          salvage.reasons.includes('unexpected-eof') ||
          salvage.reasons.includes('corrupt-chained-header') ||
          salvage.reasons.includes('corrupt-record')
        ) {
          return `Recovered ${pts} before this file ${reasonClause}. Exporting saves a clean, spec-compliant file.`;
        }
        return `Recovered ${pts} from a file that ${reasonClause}. Exporting saves a clean, spec-compliant file.`;
      },
    });
  }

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

  // 4. Invalid heart rate readings (0 bpm, < 30 bpm, or > 250 bpm)
  const hrCheck = detectInvalidHeartRate(activity);
  if (hrCheck.invalidCount > 0) {
    const onlyZeros = hrCheck.zeroCount === hrCheck.invalidCount;
    const onlyDropouts = hrCheck.highCount === 0;
    const onlySpikes = hrCheck.zeroCount === 0 && hrCheck.lowCount === 0;

    let title: string;
    if (hrCheck.allInvalid && onlyZeros) {
      title = 'Remove empty heart rate data';
    } else if (hrCheck.allInvalid) {
      title = 'Clear invalid heart rate readings';
    } else if (onlyDropouts) {
      title = 'Clear heart rate dropouts';
    } else if (onlySpikes) {
      title = 'Clear heart rate spikes';
    } else {
      title = 'Clear invalid heart rate readings';
    }

    issues.push({
      id: `${activity.id}:heart`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'heart',
      title,
      invalidIndices: hrCheck.invalidIndices,
      invalidCount: hrCheck.invalidCount,
      allInvalid: hrCheck.allInvalid,
      zeroCount: hrCheck.zeroCount,
      lowCount: hrCheck.lowCount,
      highCount: hrCheck.highCount,
      describe(): string {
        if (hrCheck.allInvalid && onlyZeros) {
          return hrCheck.invalidCount === 1
            ? 'The only heart rate reading is 0 bpm, so no real heart rate was recorded. Clearing it removes the empty heart rate stream.'
            : `All ${hrCheck.invalidCount} heart rate readings are 0 bpm, so no real heart rate was recorded. Clearing them removes the empty heart rate stream.`;
        }
        if (hrCheck.allInvalid) {
          return hrCheck.invalidCount === 1
            ? 'The only heart rate reading falls outside 30–250 bpm. Clearing it removes the empty heart rate stream.'
            : `All ${hrCheck.invalidCount} heart rate readings fall outside 30–250 bpm. Clearing them removes the empty heart rate stream.`;
        }
        if (onlyDropouts) {
          return hrCheck.invalidCount === 1
            ? 'One heart rate reading drops below 30 bpm. Clearing it keeps your heart rate average accurate.'
            : `${hrCheck.invalidCount} heart rate readings drop below 30 bpm. Clearing them keeps your heart rate average accurate.`;
        }
        if (onlySpikes) {
          return hrCheck.invalidCount === 1
            ? 'One heart rate reading spikes above 250 bpm. Clearing it keeps your heart rate average and maximum accurate.'
            : `${hrCheck.invalidCount} heart rate readings spike above 250 bpm. Clearing them keeps your heart rate average and maximum accurate.`;
        }
        return `${hrCheck.invalidCount} heart rate readings fall outside 30–250 bpm. Clearing them keeps your heart rate average and maximum accurate.`;
      },
    });
  }

  // 5. Elevation spikes and cold-start altitude glitches
  const eleSpikes = detectElevationSpikes(activity);
  if (eleSpikes.spikeCount > 0) {
    issues.push({
      id: `${activity.id}:elevation`,
      fileId: activity.id,
      filename: activity.filename,
      type: 'elevation',
      title:
        eleSpikes.spikeCount === 1
          ? 'Fix an elevation spike'
          : `Fix ${eleSpikes.spikeCount} elevation spikes`,
      spikeIndices: eleSpikes.spikeIndices,
      repairedElevations: eleSpikes.repairedElevations,
      spikeCount: eleSpikes.spikeCount,
      pointCount: eleSpikes.pointCount,
      fakeGainMeters: eleSpikes.fakeGainMeters,
      fakeLossMeters: eleSpikes.fakeLossMeters,
      describe(imperial: boolean): string {
        if (eleSpikes.fakeGainMeters >= 1) {
          const gainStr = formatElevation(eleSpikes.fakeGainMeters, imperial);
          return eleSpikes.spikeCount === 1
            ? `A sudden altitude jump adds ${gainStr} of fake elevation gain.`
            : `${eleSpikes.spikeCount} sudden altitude jumps add ${gainStr} of fake elevation gain.`;
        }
        if (eleSpikes.fakeLossMeters >= 1) {
          const lossStr = formatElevation(eleSpikes.fakeLossMeters, imperial);
          return eleSpikes.spikeCount === 1
            ? `A sudden altitude drop adds ${lossStr} of fake elevation loss.`
            : `${eleSpikes.spikeCount} sudden altitude drops add ${lossStr} of fake elevation loss.`;
        }
        return eleSpikes.spikeCount === 1
          ? 'A sudden altitude jump distorts this elevation profile.'
          : `${eleSpikes.spikeCount} sudden altitude jumps distort this elevation profile.`;
      },
    });
  }

  return issues;
}

function clearLapHrRawFloats(lap: Lap): void {
  if (lap.rawFloats === undefined) return;
  delete lap.rawFloats.avgHr;
  delete lap.rawFloats.maxHr;
  if (Object.keys(lap.rawFloats).length === 0) {
    delete lap.rawFloats;
  }
}

function recomputeLapsHeartRate(
  laps: Lap[],
  points: readonly TrackPoint[],
): void {
  if (laps.length === 0) return;

  if (points.length > 0 && points.every((pt) => pt.hr === null)) {
    for (const lap of laps) {
      lap.avgHr = null;
      lap.maxHr = null;
      clearLapHrRawFloats(lap);
    }
    return;
  }

  const updateLapFromPoints = (
    lap: Lap,
    lapPoints: readonly TrackPoint[],
  ): void => {
    let hrSum = 0;
    let hrCount = 0;
    let maxHr = 0;
    for (const pt of lapPoints) {
      if (pt.hr !== null && Number.isFinite(pt.hr)) {
        hrSum += pt.hr;
        hrCount++;
        if (pt.hr > maxHr) maxHr = pt.hr;
      }
    }
    if (hrCount > 0) {
      lap.avgHr = Math.round(hrSum / hrCount);
      lap.maxHr = Math.round(maxHr);
    } else {
      lap.avgHr = null;
      lap.maxHr = null;
    }
    clearLapHrRawFloats(lap);
  };

  if (laps.length === 1) {
    if (points.length > 0) {
      updateLapFromPoints(laps[0], points);
    } else {
      if (isInvalidHeartRate(laps[0].avgHr)) {
        laps[0].avgHr = null;
        clearLapHrRawFloats(laps[0]);
      }
      if (isInvalidHeartRate(laps[0].maxHr)) {
        laps[0].maxHr = null;
        clearLapHrRawFloats(laps[0]);
      }
    }
    return;
  }

  const buckets: TrackPoint[][] = laps.map(() => []);
  for (const pt of points) {
    if (pt.time === null) continue;
    let assigned = -1;
    for (let i = 0; i < laps.length; i++) {
      const lap = laps[i];
      const nextStart = laps[i + 1]?.startTime ?? null;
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
      let best = -1;
      let bestDiff = Infinity;
      for (let i = 0; i < laps.length; i++) {
        const start = laps[i].startTime;
        if (start === null) continue;
        const diff = Math.abs(pt.time - start);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = i;
        }
      }
      if (best !== -1) assigned = best;
    }
    if (assigned !== -1) {
      buckets[assigned].push(pt);
    }
  }

  for (let i = 0; i < laps.length; i++) {
    if (buckets[i].length > 0) {
      updateLapFromPoints(laps[i], buckets[i]);
    } else if (
      isInvalidHeartRate(laps[i].avgHr) ||
      isInvalidHeartRate(laps[i].maxHr)
    ) {
      laps[i].avgHr = null;
      laps[i].maxHr = null;
      clearLapHrRawFloats(laps[i]);
    }
  }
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
  let fixHeart: InvalidHeartRateIssue | null = null;
  let fixElevation: ElevationSpikeIssue | null = null;

  for (const issue of issues) {
    if (!selectedRepairIds.has(issue.id)) continue;
    if (issue.type === 'jump') fixJump = issue;
    else if (issue.type === 'repeat') fixRepeat = issue;
    else if (issue.type === 'number') fixNumber = issue;
    else if (issue.type === 'heart') fixHeart = issue;
    else if (issue.type === 'elevation') fixElevation = issue;
  }

  if (
    fixJump === null &&
    fixRepeat === null &&
    fixNumber === null &&
    fixHeart === null &&
    fixElevation === null
  ) {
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
        if (
          prev.hr === null &&
          dup.hr !== null &&
          !(fixHeart !== null && isInvalidHeartRate(dup.hr))
        ) {
          prev.hr = fixNumber !== null ? Math.round(dup.hr) : dup.hr;
        }
        if (prev.cad === null && dup.cad !== null) {
          prev.cad = fixNumber !== null ? Math.round(dup.cad) : dup.cad;
        }
        if (prev.power === null && dup.power !== null) {
          prev.power = fixNumber !== null ? Math.round(dup.power) : dup.power;
        }
        if (prev.ele === null && dup.ele !== null) {
          prev.ele =
            fixElevation !== null
              ? (fixElevation.repairedElevations.get(i) ?? dup.ele)
              : dup.ele;
        }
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
    const clearHr = fixHeart !== null && fixHeart.invalidIndices.has(i);
    if (clearHr) {
      clone.hr = null;
    }
    if (fixElevation !== null) {
      const repairedEle = fixElevation.repairedElevations.get(i);
      if (repairedEle !== undefined) {
        clone.ele = repairedEle;
      }
    }
    if (fixNumber !== null) {
      if (clone.hr !== null) clone.hr = Math.round(clone.hr);
      if (clone.cad !== null) clone.cad = Math.round(clone.cad);
      if (clone.power !== null) clone.power = Math.round(clone.power);
      delete clone.rawFloats;
    } else if (src.rawFloats !== undefined) {
      const nextRawFloats = { ...src.rawFloats };
      if (clearHr) {
        delete nextRawFloats.hr;
      }
      if (Object.keys(nextRawFloats).length > 0) {
        clone.rawFloats = nextRawFloats;
      } else {
        delete clone.rawFloats;
      }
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

  if (fixHeart !== null) {
    recomputeLapsHeartRate(nextLaps, nextPoints);
  }

  let nextAvailableStreams = activity.availableStreams;
  if (fixHeart !== null) {
    const hasRemainingHr =
      nextPoints.some((pt) => pt.hr !== null && Number.isFinite(pt.hr)) ||
      nextLaps.some(
        (l) =>
          (l.avgHr !== undefined &&
            l.avgHr !== null &&
            Number.isFinite(l.avgHr)) ||
          (l.maxHr !== undefined &&
            l.maxHr !== null &&
            Number.isFinite(l.maxHr)),
      );
    if (!hasRemainingHr) {
      nextAvailableStreams = activity.availableStreams.filter(
        (s) => s !== 'heart',
      );
    }
  }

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
    availableStreams: nextAvailableStreams,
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
