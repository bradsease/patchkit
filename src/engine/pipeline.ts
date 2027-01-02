// Pure functional pipeline for Patch Kit:
// Applies selected repairs, detects file-pair gaps/conflicts, evaluates one or
// more output activities built from independently trimmed input-file slices,
// computes elevation profiles and overlap handoff targets, evaluates lossy
// conversion warnings, and constructs export activities.

import {
  FORMAT_SUPPORTED_STREAMS,
  STREAM_KEYS,
  computeActiveDurationMs,
  deduplicateFilename,
  formatGapDuration,
  sanitizeExportBaseName,
  stripExtension,
  type ActivityFormat,
  type ExportActivity,
  type Lap,
  type ParsedActivity,
  type StreamKey,
  type TrackPoint,
} from '../model/activity.ts';
import {
  applyRepairsToActivity,
  isRequiredIssue,
  type RepairIssue,
} from './repairs.ts';

export interface LoadedFileEntry {
  raw: ParsedActivity;
  issues: RepairIssue[];
}

export interface RepairedFileEntry {
  id: string;
  raw: ParsedActivity;
  repaired: ParsedActivity;
  issues: RepairIssue[];
  remainingIssues: RepairIssue[];
}

export type FilePairType =
  'no-time' | 'pause' | 'contiguous' | 'out-of-order' | 'overlap';

export interface FilePair {
  index: number;
  prevFile: string;
  nextFile: string;
  type: FilePairType;
  gapMs: number | null;
  label: string;
  conflictMessage: string | null;
  boundaryDistance: number;
}

export interface ElevationSample {
  x: number;
  ele: number;
}

export interface ElevationProfile {
  samples: ElevationSample[];
  minEle: number;
  maxEle: number;
}

export interface ActivitySliceInput {
  id: string;
  fileId: string;
  trimStart: number;
  trimEnd: number;
}

export interface OutputActivityInput {
  id: string;
  slices: readonly ActivitySliceInput[];
  customBaseName?: string;
}

export interface SliceOverlapSpan {
  startDist: number;
  endDist: number;
}

export interface SliceSnapTarget {
  meters: number;
  side: 'start' | 'end' | 'both';
  kind: 'same-file' | 'handoff';
}

export interface ComputedSlice {
  id: string;
  fileId: string;
  fileIndex: number;
  filename: string;
  format: ActivityFormat;
  totalDistance: number;
  minRetainedMeters: number;
  canTrimByDistance: boolean;
  trimStart: number;
  trimEnd: number;
  keptDistance: number;
  startTime: number | null;
  endTime: number | null;
  durationMs: number | null;
  fileStartTime: number | null;
  fileEndTime: number | null;
  hasGps: boolean;
  hasTimestamps: boolean;
  elevationProfile: ElevationProfile | null;
  overlapSpans: SliceOverlapSpan[];
  snapTargets: SliceSnapTarget[];
  keptPoints: TrackPoint[];
  keptLaps: Lap[];
  calories: number | null;
  hasUnrepairedFloats: boolean;
  availableStreams: StreamKey[];
}

export type SliceTransitionType =
  'no-time' | 'pause' | 'contiguous' | 'overlap';

export interface SliceTransition {
  prevSliceId: string;
  nextSliceId: string;
  type: SliceTransitionType;
  gapMs: number | null;
  overlapStartTime: number | null;
  overlapEndTime: number | null;
  overlapPrevEndDist: number | null;
  overlapNextStartDist: number | null;
  midpointTime: number | null;
  midpointPrevDist: number | null;
  midpointNextDist: number | null;
  label: string;
}

export interface OutputActivityResult {
  id: string;
  index: number;
  slices: ComputedSlice[];
  transitions: SliceTransition[];
  overlaps: SliceTransition[];
  keptDistance: number;
  exportDistance: number;
  durationMs: number | null;
  startTime: number | null;
  endTime: number | null;
  availableStreams: StreamKey[];
  activeStreams: StreamKey[];
  lostStreams: StreamKey[];
  formatNotices: string[];
  hasGps: boolean;
  hasTimestamps: boolean;
  hasUnrepairedFloats: boolean;
  outputBaseName: string;
  outputFilename: string;
  estimatedBytes: number;
  exportActivity: ExportActivity | null;
}

export interface PipelineInput {
  // Opt in only when parsed inputs and issue lists are immutable between edits.
  previous?: Pick<PipelineResult, 'files' | 'fileElevationProfiles'>;
  loadedFiles: readonly LoadedFileEntry[];
  selectedRepairIds: ReadonlySet<string>;
  disabledStreams: ReadonlySet<StreamKey>;
  trimStart?: number;
  trimEnd?: number;
  activities?: readonly OutputActivityInput[];
  exportFormat: ActivityFormat;
}

export interface PipelineResult {
  files: RepairedFileEntry[];
  allIssues: RepairIssue[];
  selectedFixCount: number;
  pairs: FilePair[];
  conflicts: FilePair[];
  totalDistance: number;
  minRetainedMeters: number;
  trimStart: number;
  trimEnd: number;
  keptDistance: number;
  exportDistance: number;
  availableStreams: StreamKey[];
  activeStreams: StreamKey[];
  lostStreams: StreamKey[];
  formatNotices: string[];
  hasGps: boolean;
  hasTimestamps: boolean;
  canTrimByDistance: boolean;
  elevationProfile: ElevationProfile | null;
  fileElevationProfiles: Record<string, ElevationProfile | null>;
  boundariesInTrim: FilePair[];
  keptPoints: TrackPoint[];
  keptLaps: Lap[];
  outputFilename: string;
  zipFilename: string;
  estimatedBytes: number;
  totalEstimatedBytes: number;
  exportActivity: ExportActivity | null;
  hasUnrepairedFloats: boolean;
  activities: OutputActivityResult[];
  nonEmptyActivities: OutputActivityResult[];
  hasAnyOverlap: boolean;
}

/**
 * Determine minimum retained distance in meters.
 * Uses 100 m for activities >= 500 m, scales proportionally down to 10 m for short tracks,
 * and returns 0 when the activity has no distance data.
 */
export function computeMinRetainedMeters(totalDistance: number): number {
  if (!Number.isFinite(totalDistance) || totalDistance <= 0) return 0;
  if (totalDistance >= 500) return 100;
  return Math.min(totalDistance, Math.max(10, totalDistance * 0.2));
}

/**
 * Find the largest unused distance interval [start, end] for a given file across
 * all current output activities. Used when pulling an already-used input file into
 * another activity or adding a second slice from the same file.
 */
export function findLargestUnusedRange(
  fileId: string,
  totalDistance: number,
  activities: readonly OutputActivityInput[],
): { trimStart: number; trimEnd: number } {
  if (!Number.isFinite(totalDistance) || totalDistance <= 0) {
    return { trimStart: 0, trimEnd: 0 };
  }
  const minKeep = computeMinRetainedMeters(totalDistance);
  const used: Array<[number, number]> = [];
  for (const act of activities) {
    for (const sl of act.slices) {
      if (sl.fileId !== fileId) continue;
      const s = Math.max(0, Math.min(totalDistance, sl.trimStart));
      const e = Math.max(
        s,
        Math.min(
          totalDistance,
          Number.isFinite(sl.trimEnd) ? sl.trimEnd : totalDistance,
        ),
      );
      if (e > s) used.push([s, e]);
    }
  }
  if (used.length === 0) return { trimStart: 0, trimEnd: totalDistance };

  used.sort((a, b) => a[0] - b[0]);
  const gaps: Array<[number, number]> = [];
  let cursor = 0;
  for (const [s, e] of used) {
    if (s - cursor >= minKeep) gaps.push([cursor, s]);
    cursor = Math.max(cursor, e);
  }
  if (totalDistance - cursor >= minKeep) gaps.push([cursor, totalDistance]);

  if (gaps.length === 0) return { trimStart: 0, trimEnd: totalDistance };
  gaps.sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
  return { trimStart: gaps[0][0], trimEnd: gaps[0][1] };
}

/**
 * Snap a dragged trim distance to the nearest eligible overlaid boundary
 * within `thresholdMeters`, respecting the slice's valid bounds and minimum
 * retained range.
 */
export function snapTrimDistance(
  rawMeters: number,
  side: 'start' | 'end',
  totalDistance: number,
  minRetainedMeters: number,
  oppositeBound: number,
  snapTargets: readonly SliceSnapTarget[],
  thresholdMeters: number,
): { meters: number; snappedTo: SliceSnapTarget | null } {
  const minAllowed = side === 'start' ? 0 : oppositeBound + minRetainedMeters;
  const maxAllowed =
    side === 'start' ? oppositeBound - minRetainedMeters : totalDistance;
  const clamped = Math.max(minAllowed, Math.min(maxAllowed, rawMeters));

  if (thresholdMeters <= 0 || snapTargets.length === 0) {
    return { meters: clamped, snappedTo: null };
  }

  let bestTarget: SliceSnapTarget | null = null;
  let bestDiff = thresholdMeters;

  for (const target of snapTargets) {
    if (target.side !== 'both' && target.side !== side) continue;
    if (
      target.meters < minAllowed - 1e-3 ||
      target.meters > maxAllowed + 1e-3
    ) {
      continue;
    }
    const diff = Math.abs(clamped - target.meters);
    if (diff <= bestDiff) {
      bestDiff = diff;
      bestTarget = target;
    }
  }

  if (bestTarget !== null) {
    const snappedMeters = Math.max(
      minAllowed,
      Math.min(maxAllowed, bestTarget.meters),
    );
    return { meters: snappedMeters, snappedTo: bestTarget };
  }

  return { meters: clamped, snappedTo: null };
}

/**
 * Analyze time gaps and timing conflicts between consecutive repaired files.
 */
function analyzeFilePairs(
  repairedFiles: readonly ParsedActivity[],
): FilePair[] {
  const pairs: FilePair[] = [];
  let cumDistance = 0;

  for (let i = 0; i < repairedFiles.length; i++) {
    cumDistance += repairedFiles[i].totalDistance || 0;
    if (i === repairedFiles.length - 1) break;

    const prev = repairedFiles[i];
    const next = repairedFiles[i + 1];

    let type: FilePairType = 'no-time';
    let gapMs: number | null = null;
    let label = 'Time gap unavailable';
    let conflictMessage: string | null = null;

    if (prev.endTime !== null && next.startTime !== null) {
      gapMs = next.startTime - prev.endTime;
      if (gapMs > 1000) {
        type = 'pause';
        label = `${formatGapDuration(gapMs)} pause`;
      } else if (gapMs >= 0) {
        type = 'contiguous';
        label = 'Continuous recording';
      } else if (prev.startTime !== null && next.startTime < prev.startTime) {
        type = 'out-of-order';
        label = 'Out of order';
        conflictMessage = `${next.filename} starts earlier than ${prev.filename}. They will be ordered by timestamp when joined, or you can assign them to separate activities in Trim & Join.`;
      } else {
        type = 'overlap';
        const overlapStr = formatGapDuration(-gapMs);
        label = `${overlapStr} overlap`;
        conflictMessage = `${next.filename} starts ${overlapStr} before ${prev.filename} ends. You can trim each file independently in Trim & Join, or export them as separate activities.`;
      }
    }

    pairs.push({
      index: i,
      prevFile: prev.filename,
      nextFile: next.filename,
      type,
      gapMs,
      label,
      conflictMessage,
      boundaryDistance: cumDistance,
    });
  }

  return pairs;
}

/**
 * Build downsampled elevation profile for Trim & Join visualization.
 */
function buildElevationProfile(
  points: readonly TrackPoint[],
  totalDistance: number,
  maxSamples = 240,
): ElevationProfile | null {
  if (totalDistance <= 0) return null;
  // Keep references instead of allocating a new object for every trackpoint.
  const elePts = points.filter(
    (p): p is TrackPoint & { ele: number } =>
      p.ele !== null && Number.isFinite(p.ele),
  );
  if (elePts.length < 2) return null;

  let minEle = Infinity;
  let maxEle = -Infinity;
  for (const p of elePts) {
    if (p.ele < minEle) minEle = p.ele;
    if (p.ele > maxEle) maxEle = p.ele;
  }

  const samples: ElevationSample[] = [];
  const sampleCount = Math.min(maxSamples, Math.max(40, elePts.length));
  let ptr = 0;

  for (let i = 0; i < sampleCount; i++) {
    const targetDist = (i / (sampleCount - 1)) * totalDistance;
    while (
      ptr < elePts.length - 2 &&
      (elePts[ptr + 1].dist ?? 0) < targetDist
    ) {
      ptr++;
    }
    const a = elePts[ptr];
    const b = elePts[Math.min(ptr + 1, elePts.length - 1)];
    const dA = a.dist ?? 0;
    const dB = b.dist ?? 0;
    let ele = a.ele;
    if (dB > dA) {
      const t = Math.max(0, Math.min(1, (targetDist - dA) / (dB - dA)));
      ele = a.ele + (b.ele - a.ele) * t;
    }
    samples.push({ x: targetDist / totalDistance, ele });
  }

  return { samples, minEle, maxEle };
}

/**
 * Map a target timestamp (ms) to a distance (meters) along a file's trackpoints.
 * - bias === 'before': returns the distance of the last point strictly before targetTime
 *   so trimming end to this distance guarantees endTime < targetTime.
 * - bias === 'after': returns the distance of the first point strictly after targetTime
 *   so trimming start to this distance guarantees startTime > targetTime.
 * - bias === 'exact': linear interpolation for overlay visualization.
 */
function findDistanceAtTime(
  points: readonly TrackPoint[],
  targetTime: number,
  totalDistance: number,
  bias: 'before' | 'after' | 'exact',
): number {
  const timed: TrackPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (points[i].time !== null) timed.push(points[i]);
  }
  if (timed.length === 0 || totalDistance <= 0) return 0;

  const firstTime = timed[0].time;
  const lastTime = timed[timed.length - 1].time;
  if (firstTime === null || lastTime === null) return 0;

  if (targetTime <= firstTime) return timed[0].dist ?? 0;
  if (targetTime >= lastTime)
    return timed[timed.length - 1].dist ?? totalDistance;

  if (bias === 'before') {
    let best: TrackPoint = timed[0];
    for (let i = 0; i < timed.length; i++) {
      const t = timed[i].time;
      if (t !== null && t < targetTime) {
        best = timed[i];
      } else if (t !== null && t >= targetTime) {
        break;
      }
    }
    return Math.max(0, Math.min(totalDistance, best.dist ?? 0));
  }

  if (bias === 'after') {
    for (let i = 0; i < timed.length; i++) {
      const t = timed[i].time;
      if (t !== null && t > targetTime) {
        return Math.max(
          0,
          Math.min(totalDistance, timed[i].dist ?? totalDistance),
        );
      }
    }
    return totalDistance;
  }

  // Exact interpolation for overlap span shading
  for (let i = 1; i < timed.length; i++) {
    const prev = timed[i - 1];
    const cur = timed[i];
    if (prev.time === null || cur.time === null) continue;
    if (cur.time >= targetTime) {
      const dt = cur.time - prev.time;
      const d0 = prev.dist ?? 0;
      const d1 = cur.dist ?? d0;
      if (dt <= 0) return d0;
      const frac = Math.max(0, Math.min(1, (targetTime - prev.time) / dt));
      return Math.max(0, Math.min(totalDistance, d0 + (d1 - d0) * frac));
    }
  }
  return totalDistance;
}

function sliceFileData(
  file: ParsedActivity,
  fileIndex: number,
  sliceId: string,
  rawTrimStart: number,
  rawTrimEnd: number,
  elevationProfile: ElevationProfile | null,
): ComputedSlice {
  const totalDistance = file.totalDistance || 0;
  const minRetainedMeters = computeMinRetainedMeters(totalDistance);
  const canTrimByDistance = totalDistance > 0 && file.points.length >= 2;

  let safeStart = Number.isFinite(rawTrimStart) ? rawTrimStart : 0;
  let safeEnd = Number.isFinite(rawTrimEnd) ? rawTrimEnd : totalDistance;
  if (!canTrimByDistance) {
    safeStart = 0;
    safeEnd = totalDistance;
  } else {
    safeStart = Math.max(
      0,
      Math.min(safeStart, totalDistance - minRetainedMeters),
    );
    safeEnd = Math.min(
      totalDistance,
      Math.max(safeEnd, safeStart + minRetainedMeters),
    );
  }
  const keptDistance = Math.max(0, safeEnd - safeStart);

  const isTrimmed = canTrimmedRange(
    canTrimByDistance,
    safeStart,
    safeEnd,
    totalDistance,
  );
  let keptPoints: TrackPoint[] = file.points;
  if (isTrimmed) {
    const eps = 1e-3;
    keptPoints = file.points.filter((pt) => {
      const d = pt.dist ?? 0;
      return d >= safeStart - eps && d <= safeEnd + eps;
    });
    if (keptPoints.length < 2 && file.points.length >= 2) {
      const nearestIdx = findNearestPointIndex(file.points, safeStart);
      const nextIdx = Math.min(file.points.length - 1, nearestIdx + 1);
      keptPoints =
        nearestIdx === nextIdx
          ? [file.points[Math.max(0, nearestIdx - 1)], file.points[nearestIdx]]
          : [file.points[nearestIdx], file.points[nextIdx]];
    }
  }

  let startTime: number | null = null;
  let endTime: number | null = null;
  for (let i = 0; i < keptPoints.length; i++) {
    const t = keptPoints[i].time;
    if (t !== null) {
      startTime = t;
      break;
    }
  }
  for (let i = keptPoints.length - 1; i >= 0; i--) {
    const t = keptPoints[i].time;
    if (t !== null) {
      endTime = t;
      break;
    }
  }

  const elapsedMs =
    startTime !== null && endTime !== null && endTime >= startTime
      ? endTime - startTime
      : null;
  const durationMs =
    keptPoints.length >= 2
      ? computeActiveDurationMs(keptPoints, elapsedMs)
      : elapsedMs;

  const keptFraction =
    totalDistance > 0
      ? Math.max(0, Math.min(1, keptDistance / totalDistance))
      : 1;

  const fileLaps: Lap[] =
    file.laps.length > 0
      ? file.laps
      : file.points.length > 0
        ? [
            {
              startTime: file.startTime,
              endTime: file.endTime,
              totalElapsedTime:
                file.elapsedMs !== null ? file.elapsedMs / 1000 : 0,
              totalTimerTime:
                file.durationMs !== null ? file.durationMs / 1000 : 0,
              totalDistance: file.totalDistance,
              calories: file.totalCalories,
              intensity: 'Active',
              trigger: 'Manual',
            },
          ]
        : [];

  const keptLaps: Lap[] = [];
  for (const lap of fileLaps) {
    if (
      startTime !== null &&
      endTime !== null &&
      lap.startTime !== null &&
      lap.endTime !== null
    ) {
      if (lap.endTime < startTime || lap.startTime > endTime) continue;
      const origSpan = Math.max(1, lap.endTime - lap.startTime);
      const clampedStart = Math.max(lap.startTime, startTime);
      const clampedEnd = Math.min(lap.endTime, endTime);
      const lapRatio = Math.max(
        0,
        Math.min(1, (clampedEnd - clampedStart) / origSpan),
      );
      keptLaps.push({
        ...lap,
        fileIndex,
        startTime: clampedStart,
        endTime: clampedEnd,
        calories:
          lap.calories !== null ? Math.round(lap.calories * lapRatio) : null,
      });
    } else {
      keptLaps.push({
        ...lap,
        fileIndex,
        calories:
          lap.calories !== null
            ? Math.round(lap.calories * keptFraction)
            : null,
      });
    }
  }

  const calories =
    file.totalCalories !== null && file.totalCalories > 0
      ? Math.round(file.totalCalories * keptFraction)
      : null;

  return {
    id: sliceId,
    fileId: file.id,
    fileIndex,
    filename: file.filename,
    format: file.format,
    totalDistance,
    minRetainedMeters,
    canTrimByDistance,
    trimStart: safeStart,
    trimEnd: safeEnd,
    keptDistance,
    startTime,
    endTime,
    durationMs,
    fileStartTime: file.startTime,
    fileEndTime: file.endTime,
    hasGps: file.hasGps,
    hasTimestamps: file.hasTimestamps,
    elevationProfile,
    overlapSpans: [],
    snapTargets: [],
    keptPoints,
    keptLaps,
    calories,
    hasUnrepairedFloats: Boolean(file.hasUnrepairedFloats),
    availableStreams: [...file.availableStreams],
  };
}

function computeOutputActivity(
  actInput: OutputActivityInput,
  actIndex: number,
  totalNonEmptyCount: number,
  repairedById: ReadonlyMap<
    string,
    { file: ParsedActivity; index: number; profile: ElevationProfile | null }
  >,
  disabledStreams: ReadonlySet<StreamKey>,
  exportFormat: ActivityFormat,
): OutputActivityResult {
  const rawSlices: ComputedSlice[] = [];
  for (const sl of actInput.slices) {
    const ref = repairedById.get(sl.fileId);
    if (ref === undefined) continue;
    rawSlices.push(
      sliceFileData(
        ref.file,
        ref.index,
        sl.id,
        sl.trimStart,
        sl.trimEnd,
        ref.profile,
      ),
    );
  }

  // Sort slices chronologically when timestamps are available, preserving order for ties / no-time
  const allHaveTimes =
    rawSlices.length > 1 && rawSlices.every((s) => s.startTime !== null);
  const slices = allHaveTimes
    ? [...rawSlices].sort((a, b) => {
        const ta = a.startTime ?? Infinity;
        const tb = b.startTime ?? Infinity;
        if (ta !== tb) return ta - tb;
        return (a.endTime ?? Infinity) - (b.endTime ?? Infinity);
      })
    : rawSlices;

  if (slices.length === 0) {
    return {
      id: actInput.id,
      index: actIndex,
      slices: [],
      transitions: [],
      overlaps: [],
      keptDistance: 0,
      exportDistance: 0,
      durationMs: null,
      startTime: null,
      endTime: null,
      availableStreams: [],
      activeStreams: [],
      lostStreams: [],
      formatNotices: [],
      hasGps: false,
      hasTimestamps: false,
      hasUnrepairedFloats: false,
      outputBaseName: '',
      outputFilename: '',
      estimatedBytes: 0,
      exportActivity: null,
    };
  }

  // Analyze pairwise transitions and compute exact handoff distances for any overlaps
  const transitions: SliceTransition[] = [];
  for (let i = 0; i < slices.length - 1; i++) {
    const prev = slices[i];
    const next = slices[i + 1];
    const prevRef = repairedById.get(prev.fileId);
    const nextRef = repairedById.get(next.fileId);

    let type: SliceTransitionType = 'no-time';
    let gapMs: number | null = null;
    let overlapStartTime: number | null = null;
    let overlapEndTime: number | null = null;
    let overlapPrevEndDist: number | null = null;
    let overlapNextStartDist: number | null = null;
    let midpointTime: number | null = null;
    let midpointPrevDist: number | null = null;
    let midpointNextDist: number | null = null;
    let label = 'Joined in order';

    if (
      prev.startTime !== null &&
      prev.endTime !== null &&
      next.startTime !== null &&
      next.endTime !== null
    ) {
      gapMs = next.startTime - prev.endTime;
      if (gapMs > 1000) {
        type = 'pause';
        label = `${formatGapDuration(gapMs)} pause preserved`;
      } else if (gapMs >= 0) {
        type = 'contiguous';
        label = 'Clean handoff · 0 min gap';
      } else {
        type = 'overlap';
        overlapStartTime = Math.max(prev.startTime, next.startTime);
        overlapEndTime = Math.min(prev.endTime, next.endTime);
        const ovMs = Math.max(0, overlapEndTime - overlapStartTime);
        label = `${formatGapDuration(ovMs)} overlap`;
        midpointTime = Math.round((overlapStartTime + overlapEndTime) / 2);

        if (prevRef !== undefined && prev.canTrimByDistance) {
          const candPrevEnd = findDistanceAtTime(
            prevRef.file.points,
            overlapStartTime,
            prev.totalDistance,
            'before',
          );
          if (candPrevEnd >= prev.trimStart + prev.minRetainedMeters - 1e-3) {
            overlapPrevEndDist = candPrevEnd;
          }
          const candMidPrev = findDistanceAtTime(
            prevRef.file.points,
            midpointTime,
            prev.totalDistance,
            'before',
          );
          if (candMidPrev >= prev.trimStart + prev.minRetainedMeters - 1e-3) {
            midpointPrevDist = candMidPrev;
          }
          const spanStart = findDistanceAtTime(
            prevRef.file.points,
            overlapStartTime,
            prev.totalDistance,
            'exact',
          );
          const spanEnd = findDistanceAtTime(
            prevRef.file.points,
            overlapEndTime,
            prev.totalDistance,
            'exact',
          );
          if (spanEnd > spanStart) {
            prev.overlapSpans.push({ startDist: spanStart, endDist: spanEnd });
          }
        }

        if (nextRef !== undefined && next.canTrimByDistance) {
          const candNextStart = findDistanceAtTime(
            nextRef.file.points,
            overlapEndTime,
            next.totalDistance,
            'after',
          );
          if (candNextStart <= next.trimEnd - next.minRetainedMeters + 1e-3) {
            overlapNextStartDist = candNextStart;
          }
          const candMidNext = findDistanceAtTime(
            nextRef.file.points,
            midpointTime,
            next.totalDistance,
            'after',
          );
          if (candMidNext <= next.trimEnd - next.minRetainedMeters + 1e-3) {
            midpointNextDist = candMidNext;
          }
          const spanStart = findDistanceAtTime(
            nextRef.file.points,
            overlapStartTime,
            next.totalDistance,
            'exact',
          );
          const spanEnd = findDistanceAtTime(
            nextRef.file.points,
            overlapEndTime,
            next.totalDistance,
            'exact',
          );
          if (spanEnd > spanStart) {
            next.overlapSpans.push({ startDist: spanStart, endDist: spanEnd });
          }
        }
      }
    }

    transitions.push({
      prevSliceId: prev.id,
      nextSliceId: next.id,
      type,
      gapMs,
      overlapStartTime,
      overlapEndTime,
      overlapPrevEndDist,
      overlapNextStartDist,
      midpointTime,
      midpointPrevDist,
      midpointNextDist,
      label,
    });
  }

  const overlaps = transitions.filter((t) => t.type === 'overlap');

  // Assemble combined trackpoints across all slices in this activity
  const combinedPoints: TrackPoint[] = [];
  const combinedLaps: Lap[] = [];
  let distanceOffset = 0;
  let globalSegIndex = 0;

  for (let sIdx = 0; sIdx < slices.length; sIdx++) {
    const sl = slices[sIdx];
    const pts = sl.keptPoints;
    const baseDist = pts.length > 0 ? (pts[0].dist ?? sl.trimStart) : 0;
    let lastLocalSeg: number | null = null;

    for (let pIdx = 0; pIdx < pts.length; pIdx++) {
      const pt = pts[pIdx];
      if (pIdx > 0 && pt.segIndex !== lastLocalSeg) {
        globalSegIndex++;
      }
      lastLocalSeg = pt.segIndex;
      combinedPoints.push({
        ...pt,
        dist: distanceOffset + Math.max(0, (pt.dist ?? baseDist) - baseDist),
        segIndex: globalSegIndex,
        fileIndex: sl.fileIndex,
      });
    }

    if (pts.length > 0) {
      globalSegIndex++;
      const lastPt = combinedPoints[combinedPoints.length - 1];
      distanceOffset =
        lastPt !== undefined ? (lastPt.dist ?? distanceOffset) : distanceOffset;
    }

    for (const lap of sl.keptLaps) {
      combinedLaps.push(lap);
    }
  }

  let exportPoints: TrackPoint[] = combinedPoints;
  if (slices.length > 1 && overlaps.length > 0) {
    exportPoints = resolveTimestampConflicts(combinedPoints);
  }

  if (overlaps.length > 0 && combinedLaps.length > 1) {
    combinedLaps.sort(
      (a, b) => (a.startTime ?? Infinity) - (b.startTime ?? Infinity),
    );
  }

  const keptDistance = slices.reduce((sum, s) => sum + s.keptDistance, 0);
  const exportDistance =
    overlaps.length > 0 && exportPoints.length >= 2
      ? Math.max(
          0,
          (exportPoints[exportPoints.length - 1].dist ?? 0) -
            (exportPoints[0].dist ?? 0),
        )
      : keptDistance;

  let startTime: number | null = null;
  let endTime: number | null = null;
  for (let i = 0; i < exportPoints.length; i++) {
    const t = exportPoints[i].time;
    if (t !== null) {
      startTime = t;
      break;
    }
  }
  for (let i = exportPoints.length - 1; i >= 0; i--) {
    const t = exportPoints[i].time;
    if (t !== null) {
      endTime = t;
      break;
    }
  }

  const elapsedMs =
    startTime !== null && endTime !== null && endTime >= startTime
      ? endTime - startTime
      : null;
  const durationMs =
    exportPoints.length >= 2
      ? computeActiveDurationMs(exportPoints, elapsedMs)
      : elapsedMs;

  let totalCalories: number | null = null;
  let calSum = 0;
  for (const sl of slices) {
    if (sl.calories !== null) calSum += sl.calories;
  }
  if (calSum > 0) totalCalories = calSum;

  const availableSet = new Set<StreamKey>();
  for (const sl of slices) {
    for (const st of sl.availableStreams) availableSet.add(st);
  }
  const availableStreams = STREAM_KEYS.filter((k) => availableSet.has(k));
  const activeStreams = availableStreams.filter((k) => !disabledStreams.has(k));
  const supported = FORMAT_SUPPORTED_STREAMS[exportFormat];
  const lostStreams = activeStreams.filter((k) => !supported.has(k));

  const hasGps = slices.some((s) => s.hasGps);
  const hasTimestamps = slices.some((s) => s.hasTimestamps);
  const hasUnrepairedFloats = slices.some((s) => s.hasUnrepairedFloats);

  const formatNotices: string[] = [];
  if (!hasGps && exportFormat === 'GPX') {
    formatNotices.push(
      'GPX requires GPS coordinates. Indoor distance data is better preserved in FIT or TCX.',
    );
  }
  if (!hasTimestamps && (exportFormat === 'FIT' || exportFormat === 'TCX')) {
    formatNotices.push(
      `${exportFormat} requires timestamps. Sequential placeholder timestamps will be added for compatibility.`,
    );
  }
  if (overlaps.length > 0) {
    formatNotices.push(
      'Sections with overlapping times will keep the earlier recording in the overlap zone on export.',
    );
  }

  const firstRef = repairedById.get(slices[0].fileId);
  const primary = firstRef !== undefined ? firstRef.file : null;
  const baseName = stripExtension(slices[0].filename);
  const ext = exportFormat.toLowerCase();
  const defaultBaseName =
    sanitizeExportBaseName(
      totalNonEmptyCount > 1
        ? `${baseName}_activity${actIndex + 1}`
        : `${baseName}${slices.length > 1 ? '_joined' : '_edited'}`,
    ) || 'activity';
  const customBaseName =
    actInput.customBaseName !== undefined
      ? sanitizeExportBaseName(actInput.customBaseName)
      : '';
  const outputBaseName = customBaseName || defaultBaseName;
  const outputFilename = `${outputBaseName}.${ext}`;

  const exportActivity: ExportActivity | null =
    primary !== null
      ? {
          name:
            totalNonEmptyCount > 1
              ? `${baseName} (Activity ${actIndex + 1})`
              : slices.length > 1
                ? `${baseName} (joined)`
                : primary.name,
          sport: primary.sport,
          fitSport: primary.fitSport,
          fitSubSport: primary.fitSubSport,
          points: exportPoints,
          laps: combinedLaps,
          totalCalories,
          startTime,
          endTime,
          hasGps,
          hasTimestamps,
          hasUnrepairedFloats,
          sourceMeta: {
            ...primary.sourceMeta,
          },
        }
      : null;

  const hasSpeed = exportPoints.some(
    (p) => p.speed !== null && Number.isFinite(p.speed),
  );
  const estimatedBytes = estimateExportSize(
    exportPoints.length,
    combinedLaps.length,
    activeStreams,
    exportFormat,
    hasGps,
    hasSpeed,
  );

  return {
    id: actInput.id,
    index: actIndex,
    slices,
    transitions,
    overlaps,
    keptDistance,
    exportDistance,
    durationMs,
    startTime,
    endTime,
    availableStreams,
    activeStreams,
    lostStreams,
    formatNotices,
    hasGps,
    hasTimestamps,
    hasUnrepairedFloats,
    outputBaseName,
    outputFilename,
    estimatedBytes,
    exportActivity,
  };
}

/**
 * Compute full derived workspace state from current inputs.
 * Supports both legacy single-trim callers (trimStart/trimEnd) and the
 * multi-activity pull-in slice model (activities).
 */
export function computePipeline({
  previous,
  loadedFiles,
  selectedRepairIds,
  disabledStreams,
  trimStart = 0,
  trimEnd = Infinity,
  activities: activitiesInput,
  exportFormat,
}: PipelineInput): PipelineResult {
  if (loadedFiles.length === 0) {
    return {
      files: [],
      allIssues: [],
      selectedFixCount: 0,
      pairs: [],
      conflicts: [],
      totalDistance: 0,
      minRetainedMeters: 0,
      trimStart: 0,
      trimEnd: 0,
      keptDistance: 0,
      exportDistance: 0,
      availableStreams: [],
      activeStreams: [],
      lostStreams: [],
      formatNotices: [],
      hasGps: false,
      hasTimestamps: false,
      canTrimByDistance: false,
      elevationProfile: null,
      fileElevationProfiles: {},
      boundariesInTrim: [],
      keptPoints: [],
      keptLaps: [],
      outputFilename: '',
      zipFilename: '',
      estimatedBytes: 0,
      totalEstimatedBytes: 0,
      exportActivity: null,
      hasUnrepairedFloats: false,
      activities: [],
      nonEmptyActivities: [],
      hasAnyOverlap: false,
    };
  }

  const effectiveSelectedRepairIds = new Set<string>(selectedRepairIds);
  for (const entry of loadedFiles) {
    for (const iss of entry.issues) {
      if (isRequiredIssue(iss)) {
        effectiveSelectedRepairIds.add(iss.id);
      }
    }
  }

  // 1. Adding a file or editing an output does not change the repairs on
  // other recordings. Reuse only the previous result, never a history of edits.
  const prior = new Map(previous?.files.map((file) => [file.raw, file]));
  const repairedEntries: RepairedFileEntry[] = loadedFiles.map((entry) => {
    const remainingIssues = entry.issues.filter(
      (iss) => !effectiveSelectedRepairIds.has(iss.id),
    );
    const cached = prior.get(entry.raw);
    if (
      cached &&
      cached.issues === entry.issues &&
      remainingIssues.length === cached.remainingIssues.length &&
      remainingIssues.every((issue, i) => issue === cached.remainingIssues[i])
    ) {
      return cached;
    }
    const repaired = applyRepairsToActivity(
      entry.raw,
      entry.issues,
      effectiveSelectedRepairIds,
    );
    return {
      id: entry.raw.id,
      raw: entry.raw,
      repaired,
      issues: entry.issues,
      remainingIssues,
    };
  });

  const allIssues = loadedFiles.flatMap((e) => e.issues);
  const selectedFixCount = allIssues.filter((i) =>
    effectiveSelectedRepairIds.has(i.id),
  ).length;
  const repairedFiles = repairedEntries.map((e) => e.repaired);

  // 2. Analyze pairwise pauses and timing conflicts across loaded files
  const pairs = analyzeFilePairs(repairedFiles);
  const conflicts = pairs.filter(
    (p) => p.type === 'overlap' || p.type === 'out-of-order',
  );

  // 3. Build per-file elevation profiles & lookup map
  const fileElevationProfiles: Record<string, ElevationProfile | null> = {};
  const repairedById = new Map<
    string,
    { file: ParsedActivity; index: number; profile: ElevationProfile | null }
  >();
  let totalInputDistance = 0;

  for (let i = 0; i < repairedFiles.length; i++) {
    const file = repairedFiles[i];
    totalInputDistance += file.totalDistance || 0;
    const entry = repairedEntries[i];
    const profile =
      previous && prior.get(entry.raw) === entry
        ? previous.fileElevationProfiles[file.id]
        : file.availableStreams.includes('elevation')
          ? buildElevationProfile(file.points, file.totalDistance)
          : null;
    fileElevationProfiles[file.id] = profile;
    repairedById.set(file.id, { file, index: i, profile });
  }

  const format: ActivityFormat =
    exportFormat || repairedFiles[0].format || 'FIT';
  const baseFirst = stripExtension(repairedFiles[0].filename);
  const zipFilename = `${baseFirst}_activities.zip`;

  // 4A. Multi-activity mode (new Pull-in Activity Cards UI)
  if (activitiesInput !== undefined) {
    const nonEmptyInputCount = activitiesInput.filter((a) =>
      a.slices.some((s) => repairedById.has(s.fileId)),
    ).length;

    let nonEmptyIdx = 0;
    const computedActivities: OutputActivityResult[] = activitiesInput.map(
      (actIn) => {
        const hasValid = actIn.slices.some((s) => repairedById.has(s.fileId));
        const idxForName = hasValid ? nonEmptyIdx++ : 0;
        return computeOutputActivity(
          actIn,
          idxForName,
          Math.max(1, nonEmptyInputCount),
          repairedById,
          disabledStreams,
          format,
        );
      },
    );

    const nonEmptyActivities = computedActivities.filter(
      (a) => a.slices.length > 0,
    );

    // Deterministically deduplicate colliding output filenames across exported activities
    // so preview rows, individual downloads, and ZIP entries match exactly.
    const seenFilenames = new Set<string>();
    for (const act of nonEmptyActivities) {
      const uniqueFilename = deduplicateFilename(
        act.outputFilename,
        seenFilenames,
      );
      act.outputFilename = uniqueFilename;
      act.outputBaseName = stripExtension(uniqueFilename);
    }

    // Populate magnetic snap targets from overlaid same-file slices and same-activity handoffs
    for (const act of computedActivities) {
      for (const sl of act.slices) {
        if (!sl.canTrimByDistance || sl.totalDistance <= 0) continue;
        const targets: SliceSnapTarget[] = [];

        // 1. Overlaid boundaries from any other slice referencing the same input file
        for (const otherAct of computedActivities) {
          for (const otherSl of otherAct.slices) {
            if (otherSl.id === sl.id || otherSl.fileId !== sl.fileId) continue;
            if (
              otherSl.trimStart > 0.01 &&
              otherSl.trimStart < sl.totalDistance - 0.01
            ) {
              targets.push({
                meters: otherSl.trimStart,
                side: 'both',
                kind: 'same-file',
              });
            }
            if (
              otherSl.trimEnd > 0.01 &&
              otherSl.trimEnd < sl.totalDistance - 0.01
            ) {
              targets.push({
                meters: otherSl.trimEnd,
                side: 'both',
                kind: 'same-file',
              });
            }
          }
        }

        // 2. Time-aligned boundaries from other files inside the same activity
        const ref = repairedById.get(sl.fileId);
        if (
          ref !== undefined &&
          sl.hasTimestamps &&
          sl.fileStartTime !== null &&
          sl.fileEndTime !== null
        ) {
          for (const otherSl of act.slices) {
            if (
              otherSl.id === sl.id ||
              otherSl.fileId === sl.fileId ||
              !otherSl.hasTimestamps
            ) {
              continue;
            }
            if (
              otherSl.startTime !== null &&
              otherSl.startTime > sl.fileStartTime &&
              otherSl.startTime < sl.fileEndTime
            ) {
              const handoffEnd = findDistanceAtTime(
                ref.file.points,
                otherSl.startTime,
                sl.totalDistance,
                'before',
              );
              if (handoffEnd > 0.01 && handoffEnd < sl.totalDistance - 0.01) {
                targets.push({
                  meters: handoffEnd,
                  side: 'end',
                  kind: 'handoff',
                });
              }
            }
            if (
              otherSl.endTime !== null &&
              otherSl.endTime > sl.fileStartTime &&
              otherSl.endTime < sl.fileEndTime
            ) {
              const handoffStart = findDistanceAtTime(
                ref.file.points,
                otherSl.endTime,
                sl.totalDistance,
                'after',
              );
              if (
                handoffStart > 0.01 &&
                handoffStart < sl.totalDistance - 0.01
              ) {
                targets.push({
                  meters: handoffStart,
                  side: 'start',
                  kind: 'handoff',
                });
              }
            }
          }
        }

        sl.snapTargets = targets;
      }
    }

    // Union streams across active slices (or all loaded files if no slices yet)
    const availableSet = new Set<StreamKey>();
    if (nonEmptyActivities.length > 0) {
      for (const act of nonEmptyActivities) {
        for (const st of act.availableStreams) availableSet.add(st);
      }
    } else {
      for (const f of repairedFiles) {
        for (const st of f.availableStreams) availableSet.add(st);
      }
    }
    const availableStreams = STREAM_KEYS.filter((k) => availableSet.has(k));
    const activeStreams = availableStreams.filter(
      (k) => !disabledStreams.has(k),
    );
    const supported = FORMAT_SUPPORTED_STREAMS[format];
    const lostStreams = activeStreams.filter((k) => !supported.has(k));

    const noticeSet = new Set<string>();
    for (const act of nonEmptyActivities) {
      for (const n of act.formatNotices) noticeSet.add(n);
    }

    const totalKeptDistance = nonEmptyActivities.reduce(
      (sum, a) => sum + a.keptDistance,
      0,
    );
    const totalExportDistance = nonEmptyActivities.reduce(
      (sum, a) => sum + a.exportDistance,
      0,
    );
    const totalEstimatedBytes = nonEmptyActivities.reduce(
      (sum, a) => sum + a.estimatedBytes,
      0,
    );
    const hasAnyOverlap = nonEmptyActivities.some((a) => a.overlaps.length > 0);
    const firstAct = nonEmptyActivities[0] ?? null;

    return {
      files: repairedEntries,
      allIssues,
      selectedFixCount,
      pairs,
      conflicts,
      totalDistance: totalInputDistance,
      minRetainedMeters: computeMinRetainedMeters(totalInputDistance),
      trimStart: firstAct?.slices[0]?.trimStart ?? 0,
      trimEnd: firstAct?.slices[0]?.trimEnd ?? totalInputDistance,
      keptDistance: totalKeptDistance,
      exportDistance: totalExportDistance,
      availableStreams,
      activeStreams,
      lostStreams,
      formatNotices: Array.from(noticeSet),
      hasGps:
        nonEmptyActivities.length > 0
          ? nonEmptyActivities.some((a) => a.hasGps)
          : repairedFiles.some((f) => f.hasGps),
      hasTimestamps:
        nonEmptyActivities.length > 0
          ? nonEmptyActivities.some((a) => a.hasTimestamps)
          : repairedFiles.some((f) => f.hasTimestamps),
      canTrimByDistance: repairedFiles.some(
        (f) => f.totalDistance > 0 && f.points.length >= 2,
      ),
      elevationProfile: fileElevationProfiles[repairedFiles[0].id] ?? null,
      fileElevationProfiles,
      boundariesInTrim: pairs,
      keptPoints: firstAct?.exportActivity?.points ?? [],
      keptLaps: firstAct?.exportActivity?.laps ?? [],
      outputFilename: firstAct?.outputFilename ?? '',
      zipFilename,
      estimatedBytes: firstAct?.estimatedBytes ?? 0,
      totalEstimatedBytes,
      exportActivity: firstAct?.exportActivity ?? null,
      hasUnrepairedFloats: nonEmptyActivities.some(
        (a) => a.hasUnrepairedFloats,
      ),
      activities: computedActivities,
      nonEmptyActivities,
      hasAnyOverlap,
    };
  }

  // 4B. Legacy combined-timeline mode (backwards-compatible for single trimStart/trimEnd callers)
  const combinedPoints: TrackPoint[] = [];
  const combinedLaps: Lap[] = [];
  let distanceOffset = 0;
  let globalSegIndex = 0;

  for (let fIdx = 0; fIdx < repairedFiles.length; fIdx++) {
    const file = repairedFiles[fIdx];
    const pts = file.points;
    let lastLocalSeg: number | null = null;

    for (let pIdx = 0; pIdx < pts.length; pIdx++) {
      const pt = pts[pIdx];
      if (pIdx > 0 && pt.segIndex !== lastLocalSeg) {
        globalSegIndex++;
      }
      lastLocalSeg = pt.segIndex;
      combinedPoints.push({
        ...pt,
        dist: distanceOffset + (pt.dist ?? 0),
        segIndex: globalSegIndex,
        fileIndex: fIdx,
      });
    }

    if (pts.length > 0) {
      globalSegIndex++;
    }

    const fileLaps: Lap[] =
      file.laps.length > 0
        ? file.laps
        : pts.length > 0
          ? [
              {
                startTime: file.startTime,
                endTime: file.endTime,
                totalElapsedTime:
                  file.elapsedMs !== null ? file.elapsedMs / 1000 : 0,
                totalTimerTime:
                  file.durationMs !== null ? file.durationMs / 1000 : 0,
                totalDistance: file.totalDistance,
                calories: file.totalCalories,
                intensity: 'Active',
                trigger: 'Manual',
              },
            ]
          : [];

    for (const lap of fileLaps) {
      combinedLaps.push({ ...lap, fileIndex: fIdx });
    }

    distanceOffset += file.totalDistance || 0;
  }

  const totalDistance = distanceOffset;
  const minRetainedMeters = computeMinRetainedMeters(totalDistance);
  const canTrimByDistance = totalDistance > 0 && combinedPoints.length >= 2;

  let safeStart = Number.isFinite(trimStart) ? trimStart : 0;
  let safeEnd = Number.isFinite(trimEnd) ? trimEnd : totalDistance;
  if (!canTrimByDistance) {
    safeStart = 0;
    safeEnd = totalDistance;
  } else {
    safeStart = Math.max(
      0,
      Math.min(safeStart, totalDistance - minRetainedMeters),
    );
    safeEnd = Math.min(
      totalDistance,
      Math.max(safeEnd, safeStart + minRetainedMeters),
    );
  }
  const keptDistance = Math.max(0, safeEnd - safeStart);

  let keptPoints = combinedPoints;
  const isTrimmed = canTrimmedRange(
    canTrimByDistance,
    safeStart,
    safeEnd,
    totalDistance,
  );
  if (isTrimmed) {
    const eps = 1e-3;
    keptPoints = combinedPoints.filter((pt) => {
      const d = pt.dist ?? 0;
      return d >= safeStart - eps && d <= safeEnd + eps;
    });
    if (keptPoints.length < 2 && combinedPoints.length >= 2) {
      const nearestIdx = findNearestPointIndex(combinedPoints, safeStart);
      const nextIdx = Math.min(combinedPoints.length - 1, nearestIdx + 1);
      keptPoints =
        nearestIdx === nextIdx
          ? [
              combinedPoints[Math.max(0, nearestIdx - 1)],
              combinedPoints[nearestIdx],
            ]
          : [combinedPoints[nearestIdx], combinedPoints[nextIdx]];
    }
  }

  const baseKeptDist = keptPoints.length > 0 ? (keptPoints[0].dist ?? 0) : 0;
  let exportPoints: TrackPoint[] = keptPoints.map((pt) => ({
    ...pt,
    dist: Math.max(0, (pt.dist ?? 0) - baseKeptDist),
  }));

  if (repairedFiles.length > 1 && conflicts.length > 0) {
    exportPoints = resolveTimestampConflicts(exportPoints);
  }

  const trimMinTime = exportPoints.find((p) => p.time !== null)?.time ?? null;
  let trimMaxTime: number | null = null;
  for (let i = exportPoints.length - 1; i >= 0; i--) {
    const t = exportPoints[i].time;
    if (t !== null) {
      trimMaxTime = t;
      break;
    }
  }

  const keptFraction =
    totalDistance > 0
      ? Math.max(0, Math.min(1, keptDistance / totalDistance))
      : 1;
  const keptLaps: Lap[] = [];
  for (const lap of combinedLaps) {
    if (
      trimMinTime !== null &&
      trimMaxTime !== null &&
      lap.startTime !== null &&
      lap.endTime !== null
    ) {
      if (lap.endTime < trimMinTime || lap.startTime > trimMaxTime) continue;
      const origSpan = Math.max(1, lap.endTime - lap.startTime);
      const clampedStart = Math.max(lap.startTime, trimMinTime);
      const clampedEnd = Math.min(lap.endTime, trimMaxTime);
      const lapRatio = Math.max(
        0,
        Math.min(1, (clampedEnd - clampedStart) / origSpan),
      );
      keptLaps.push({
        ...lap,
        startTime: clampedStart,
        endTime: clampedEnd,
        calories:
          lap.calories !== null ? Math.round(lap.calories * lapRatio) : null,
      });
    } else {
      keptLaps.push({
        ...lap,
        calories:
          lap.calories !== null
            ? Math.round(lap.calories * keptFraction)
            : null,
      });
    }
  }

  if (conflicts.length > 0 && keptLaps.length > 1) {
    keptLaps.sort(
      (a, b) => (a.startTime ?? Infinity) - (b.startTime ?? Infinity),
    );
  }

  const exportDistance =
    conflicts.length > 0 && exportPoints.length >= 2
      ? Math.max(
          0,
          (exportPoints[exportPoints.length - 1].dist ?? 0) -
            (exportPoints[0].dist ?? 0),
        )
      : keptDistance;

  let totalCalories: number | null = null;
  const rawCalSum = repairedFiles.reduce(
    (acc, f) => acc + (f.totalCalories ?? 0),
    0,
  );
  if (rawCalSum > 0) {
    totalCalories = Math.round(rawCalSum * keptFraction);
  }

  const availableSet = new Set<StreamKey>();
  for (const f of repairedFiles) {
    for (const s of f.availableStreams) availableSet.add(s);
  }
  const availableStreams = STREAM_KEYS.filter((k) => availableSet.has(k));
  const activeStreams = availableStreams.filter((k) => !disabledStreams.has(k));

  const supported = FORMAT_SUPPORTED_STREAMS[format];
  const lostStreams = activeStreams.filter((k) => !supported.has(k));

  const hasGps = repairedFiles.some((f) => f.hasGps);
  const hasTimestamps = repairedFiles.some((f) => f.hasTimestamps);

  const formatNotices: string[] = [];
  if (!hasGps && format === 'GPX') {
    formatNotices.push(
      'GPX requires GPS coordinates. Indoor distance data is better preserved in FIT or TCX.',
    );
  }
  if (!hasTimestamps && (format === 'FIT' || format === 'TCX')) {
    formatNotices.push(
      `${format} requires timestamps. Sequential placeholder timestamps will be added for compatibility.`,
    );
  }
  if (conflicts.length > 0) {
    formatNotices.push(
      'Files with overlapping or out-of-order times will be sorted chronologically on export to keep timestamps valid.',
    );
  }

  const boundariesInTrim = pairs.filter(
    (p) => p.boundaryDistance > safeStart && p.boundaryDistance < safeEnd,
  );

  const elevationProfile = availableSet.has('elevation')
    ? buildElevationProfile(combinedPoints, totalDistance)
    : null;

  const suffix = repairedFiles.length > 1 ? '_joined' : '_edited';
  const outputBaseName =
    sanitizeExportBaseName(`${baseFirst}${suffix}`) || 'activity';
  const outputFilename = `${outputBaseName}.${format.toLowerCase()}`;

  const primary = repairedFiles[0];
  const hasUnrepairedFloats = repairedFiles.some((f) =>
    Boolean(f.hasUnrepairedFloats),
  );
  const exportActivity: ExportActivity = {
    name: repairedFiles.length > 1 ? `${baseFirst} (joined)` : primary.name,
    sport: primary.sport,
    fitSport: primary.fitSport,
    fitSubSport: primary.fitSubSport,
    points: exportPoints,
    laps: keptLaps,
    totalCalories,
    startTime: trimMinTime,
    endTime: trimMaxTime,
    hasGps,
    hasTimestamps,
    hasUnrepairedFloats,
    sourceMeta: {
      ...primary.sourceMeta,
    },
  };

  const hasSpeed = exportPoints.some(
    (p) => p.speed !== null && Number.isFinite(p.speed),
  );
  const estimatedBytes = estimateExportSize(
    exportPoints.length,
    keptLaps.length,
    activeStreams,
    format,
    hasGps,
    hasSpeed,
  );

  const singleResult: OutputActivityResult = {
    id: 'activity-1',
    index: 0,
    slices: [],
    transitions: [],
    overlaps: [],
    keptDistance,
    exportDistance,
    durationMs:
      exportPoints.length >= 2
        ? computeActiveDurationMs(
            exportPoints,
            trimMinTime !== null && trimMaxTime !== null
              ? trimMaxTime - trimMinTime
              : null,
          )
        : null,
    startTime: trimMinTime,
    endTime: trimMaxTime,
    availableStreams,
    activeStreams,
    lostStreams,
    formatNotices,
    hasGps,
    hasTimestamps,
    hasUnrepairedFloats,
    outputBaseName,
    outputFilename,
    estimatedBytes,
    exportActivity,
  };

  return {
    files: repairedEntries,
    allIssues,
    selectedFixCount,
    pairs,
    conflicts,
    totalDistance,
    minRetainedMeters,
    trimStart: safeStart,
    trimEnd: safeEnd,
    keptDistance,
    exportDistance,
    availableStreams,
    activeStreams,
    lostStreams,
    formatNotices,
    hasGps,
    hasTimestamps,
    canTrimByDistance,
    elevationProfile,
    fileElevationProfiles,
    boundariesInTrim,
    keptPoints: exportPoints,
    keptLaps,
    outputFilename,
    zipFilename,
    estimatedBytes,
    totalEstimatedBytes: estimatedBytes,
    exportActivity,
    hasUnrepairedFloats,
    activities: [singleResult],
    nonEmptyActivities: [singleResult],
    hasAnyOverlap: conflicts.some((c) => c.type === 'overlap'),
  };
}

function canTrimmedRange(
  canTrim: boolean,
  start: number,
  end: number,
  total: number,
): boolean {
  if (!canTrim) return false;
  return start > 0.01 || end < total - 0.01;
}

function findNearestPointIndex(
  points: readonly TrackPoint[],
  targetDist: number,
): number {
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < points.length; i++) {
    const diff = Math.abs((points[i].dist ?? 0) - targetDist);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
}

/**
 * When merged files arrive out of order or with overlapping timestamps,
 * group by segment, sort segments chronologically by first timestamp,
 * and drop overlapping points from later segments so timestamps stay strictly valid.
 */
function resolveTimestampConflicts(
  points: readonly TrackPoint[],
): TrackPoint[] {
  const segMap = new Map<number, TrackPoint[]>();
  for (const pt of points) {
    const s = pt.segIndex ?? 0;
    const list = segMap.get(s);
    if (list !== undefined) {
      list.push(pt);
    } else {
      segMap.set(s, [pt]);
    }
  }

  const segments = Array.from(segMap.values());
  segments.sort((a, b) => {
    const tA = a.find((p) => p.time !== null)?.time ?? Infinity;
    const tB = b.find((p) => p.time !== null)?.time ?? Infinity;
    return tA - tB;
  });

  const resolved: TrackPoint[] = [];
  let maxTimeSeen = -Infinity;
  let segCounter = 0;
  let distOffset = 0;

  for (const seg of segments) {
    const filtered = seg.filter(
      (pt) => pt.time === null || pt.time > maxTimeSeen,
    );
    if (filtered.length === 0) continue;

    const segBaseDist = filtered[0].dist ?? 0;
    for (const pt of filtered) {
      if (pt.time !== null && pt.time > maxTimeSeen) maxTimeSeen = pt.time;
      resolved.push({
        ...pt,
        segIndex: segCounter,
        dist: distOffset + Math.max(0, (pt.dist ?? 0) - segBaseDist),
      });
    }
    const lastDist = resolved[resolved.length - 1].dist ?? distOffset;
    distOffset = lastDist;
    segCounter++;
  }

  return resolved;
}

function estimateExportSize(
  pointCount: number,
  lapCount: number,
  activeStreams: readonly StreamKey[],
  format: ActivityFormat,
  hasGps: boolean,
  hasSpeed = false,
): number {
  const active = new Set(activeStreams);
  if (format === 'FIT') {
    let bytesPerRec = 9; // header + ts + dist
    if (hasGps) bytesPerRec += 8;
    if (active.has('elevation')) bytesPerRec += 6;
    if (active.has('heart')) bytesPerRec += 1;
    if (active.has('cadence')) bytesPerRec += 1;
    if (active.has('power')) bytesPerRec += 2;
    if (hasSpeed) bytesPerRec += 4;
    return Math.round(350 + pointCount * bytesPerRec + lapCount * 45);
  }
  if (format === 'TCX') {
    let bytesPerPt = 135; // Trackpoint + Time + DistanceMeters + indentation
    if (hasGps) bytesPerPt += 155;
    if (active.has('elevation')) bytesPerPt += 54;
    if (active.has('heart')) bytesPerPt += 105;
    if (active.has('cadence')) bytesPerPt += 42;
    if (hasSpeed) bytesPerPt += 140;
    return Math.round(500 + pointCount * bytesPerPt + lapCount * 450);
  }
  // GPX
  let bytesPerPt = 95; // trkpt + time
  if (active.has('elevation')) bytesPerPt += 32;
  if (active.has('heart') || active.has('cadence')) bytesPerPt += 140;
  return Math.round(380 + pointCount * bytesPerPt);
}
