import { computePipeline } from '../src/engine/pipeline.ts';

/**
 * Test helper that runs the multi-activity pipeline for a single output
 * activity built from all loaded files and exposes its fields conveniently.
 */
export function runSinglePipeline({
  loadedFiles,
  selectedRepairIds = new Set(),
  disabledStreams = new Set(),
  trimStart = 0,
  trimEnd = Infinity,
  exportFormat,
}) {
  const pipe = computePipeline({
    loadedFiles,
    selectedRepairIds,
    disabledStreams,
    activities: [
      {
        id: 'activity-1',
        slices: loadedFiles.map((entry, idx) => ({
          id: `s${idx + 1}`,
          fileId: entry.raw.id,
          trimStart,
          trimEnd,
        })),
      },
    ],
    exportFormat,
  });
  const act = pipe.nonEmptyActivities[0];
  const firstSlice = act?.slices[0];
  const firstFile = pipe.files[0];
  return {
    ...pipe,
    act,
    minRetainedMeters: firstSlice?.minRetainedMeters ?? 0,
    trimStart: firstSlice?.trimStart ?? 0,
    trimEnd: firstSlice?.trimEnd ?? 0,
    hasGps: act?.hasGps ?? false,
    hasTimestamps: act?.hasTimestamps ?? false,
    elevationProfile:
      firstFile !== undefined
        ? (pipe.fileElevationProfiles[firstFile.id] ?? null)
        : null,
    keptPoints: act?.exportActivity?.points ?? [],
    keptLaps: act?.exportActivity?.laps ?? [],
    outputFilename: act?.outputFilename ?? '',
    exportActivity: act?.exportActivity ?? null,
    hasUnrepairedFloats: act?.hasUnrepairedFloats ?? false,
  };
}
