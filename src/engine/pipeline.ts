// Pure functional pipeline for Patch Kit:
// Applies selected repairs, detects file-pair gaps/conflicts, builds combined
// distance timeline, applies start/end trim, computes elevation profile,
// evaluates lossy conversion warnings, and constructs the merged export activity.

import {
  FORMAT_SUPPORTED_STREAMS,
  STREAM_KEYS,
  formatGapDuration,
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

export interface PipelineInput {
  loadedFiles: readonly LoadedFileEntry[];
  selectedRepairIds: ReadonlySet<string>;
  disabledStreams: ReadonlySet<StreamKey>;
  trimStart: number;
  trimEnd: number;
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
  boundariesInTrim: FilePair[];
  keptPoints: TrackPoint[];
  keptLaps: Lap[];
  outputFilename: string;
  estimatedBytes: number;
  exportActivity: ExportActivity | null;
  hasUnrepairedFloats: boolean;
}

interface ElevationPoint {
  dist: number;
  ele: number;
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
        conflictMessage = `${next.filename} starts earlier than ${prev.filename}. Remove one file or export in chronological order.`;
      } else {
        type = 'overlap';
        const overlapStr = formatGapDuration(-gapMs);
        label = `${overlapStr} overlap`;
        conflictMessage = `${next.filename} starts ${overlapStr} before ${prev.filename} ends. Overlapping points will be trimmed on export, or you can remove one file.`;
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
  const elePts: ElevationPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p.ele !== null && Number.isFinite(p.ele)) {
      elePts.push({ dist: p.dist ?? 0, ele: p.ele });
    }
  }
  if (elePts.length < 2 || totalDistance <= 0) {
    return null;
  }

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
    while (ptr < elePts.length - 2 && elePts[ptr + 1].dist < targetDist) {
      ptr++;
    }
    const a = elePts[ptr];
    const b = elePts[Math.min(ptr + 1, elePts.length - 1)];
    const dA = a.dist;
    const dB = b.dist;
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
 * Compute full derived workspace state from current inputs.
 */
export function computePipeline({
  loadedFiles,
  selectedRepairIds,
  disabledStreams,
  trimStart,
  trimEnd,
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
      boundariesInTrim: [],
      keptPoints: [],
      keptLaps: [],
      outputFilename: '',
      estimatedBytes: 0,
      exportActivity: null,
      hasUnrepairedFloats: false,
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

  // 1. Apply selected repairs per file
  const repairedEntries: RepairedFileEntry[] = loadedFiles.map((entry) => {
    const repaired = applyRepairsToActivity(
      entry.raw,
      entry.issues,
      effectiveSelectedRepairIds,
    );
    const remainingIssues = entry.issues.filter(
      (iss) => !effectiveSelectedRepairIds.has(iss.id),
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

  // 2. Analyze pairwise pauses and timing conflicts
  const pairs = analyzeFilePairs(repairedFiles);
  const conflicts = pairs.filter(
    (p) => p.type === 'overlap' || p.type === 'out-of-order',
  );

  // 3. Build combined distance timeline across all loaded files (in loading order)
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
      globalSegIndex++; // New file starts a new segment so pauses are preserved!
    }

    // Collect laps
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

  // 4. Clamp trim bounds cleanly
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

  // 5. Slice kept points within [safeStart, safeEnd]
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
    // Guarantee at least 2 points if available so the track never collapses empty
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

  // Re-zero distance of kept points starting at 0 for clean export
  const baseKeptDist = keptPoints.length > 0 ? (keptPoints[0].dist ?? 0) : 0;
  let exportPoints: TrackPoint[] = keptPoints.map((pt) => ({
    ...pt,
    dist: Math.max(0, (pt.dist ?? 0) - baseKeptDist),
  }));

  // 6. Resolve out-of-order or overlapping timestamps cleanly for export so output timestamps are always valid
  if (repairedFiles.length > 1 && conflicts.length > 0) {
    exportPoints = resolveTimestampConflicts(exportPoints);
  }

  // 7. Filter/adjust laps to trimmed range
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

  // Sort laps chronologically when conflicts were resolved so TCX/FIT lap order stays strictly monotonic
  if (conflicts.length > 0 && keptLaps.length > 1) {
    keptLaps.sort(
      (a, b) => (a.startTime ?? Infinity) - (b.startTime ?? Infinity),
    );
  }

  // Actual post-conflict-resolution export distance
  const exportDistance =
    conflicts.length > 0 && exportPoints.length >= 2
      ? Math.max(
          0,
          (exportPoints[exportPoints.length - 1].dist ?? 0) -
            (exportPoints[0].dist ?? 0),
        )
      : keptDistance;

  // Compute total calories scaled by kept fraction if trimmed
  let totalCalories: number | null = null;
  const rawCalSum = repairedFiles.reduce(
    (acc, f) => acc + (f.totalCalories ?? 0),
    0,
  );
  if (rawCalSum > 0) {
    totalCalories = Math.round(rawCalSum * keptFraction);
  }

  // 8. Stream availability and lossy conversion check
  const availableSet = new Set<StreamKey>();
  for (const f of repairedFiles) {
    for (const s of f.availableStreams) availableSet.add(s);
  }
  const availableStreams = STREAM_KEYS.filter((k) => availableSet.has(k));
  const activeStreams = availableStreams.filter((k) => !disabledStreams.has(k));

  const format: ActivityFormat =
    exportFormat || repairedFiles[0].format || 'FIT';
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

  // Which file boundaries (pauses) fall inside the kept trim range
  const boundariesInTrim = pairs.filter(
    (p) => p.boundaryDistance > safeStart && p.boundaryDistance < safeEnd,
  );

  // Elevation profile across full combined track
  const elevationProfile = availableSet.has('elevation')
    ? buildElevationProfile(combinedPoints, totalDistance)
    : null;

  // Automatic output filename (not user-customizable per SPEC.md)
  const baseName = stripExtension(repairedFiles[0].filename);
  const suffix = repairedFiles.length > 1 ? '_joined' : '_edited';
  const outputFilename = `${baseName}${suffix}.${format.toLowerCase()}`;

  // Build export activity object
  const primary = repairedFiles[0];
  const hasUnrepairedFloats = repairedFiles.some((f) =>
    Boolean(f.hasUnrepairedFloats),
  );
  const exportActivity: ExportActivity = {
    name: repairedFiles.length > 1 ? `${baseName} (joined)` : primary.name,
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

  // Accurate size estimation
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
    boundariesInTrim,
    keptPoints: exportPoints,
    keptLaps,
    outputFilename,
    estimatedBytes,
    exportActivity,
    hasUnrepairedFloats,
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
