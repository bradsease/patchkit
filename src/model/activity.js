// Canonical internal activity model, math helpers, and formatting utilities.

export const STREAM_KEYS = ['heart', 'cadence', 'power', 'elevation', 'calories', 'laps'];

export const STREAM_LABELS = {
  heart: 'Heart rate',
  cadence: 'Cadence',
  power: 'Power',
  elevation: 'Elevation',
  calories: 'Calories',
  laps: 'Laps',
};

export const FORMAT_INFO = {
  FIT: 'Compact Garmin format. Keeps all included data.',
  TCX: 'Keeps heart rate, cadence, calories and laps.',
  GPX: 'Works with a wide range of mapping and activity apps.',
};

// Format capability matrix matching SPEC.md and DESIGN.md
export const FORMAT_SUPPORTED_STREAMS = {
  FIT: new Set(['heart', 'cadence', 'power', 'elevation', 'calories', 'laps']),
  TCX: new Set(['heart', 'cadence', 'elevation', 'calories', 'laps']),
  GPX: new Set(['heart', 'cadence', 'elevation']),
};

export const METERS_PER_MILE = 1609.344;
export const FEET_PER_METER = 3.280839895;

// Earth radius in meters (WGS84 mean)
const EARTH_RADIUS_M = 6371008.8;

/**
 * Haversine distance between two WGS84 coordinates in meters.
 */
export function haversineMeters(lat1, lon1, lat2, lon2) {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lon1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lon2)
  ) {
    return 0;
  }
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) *
      Math.cos(lat2 * toRad) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_M * c;
}

/**
 * Check if a raw numeric string from XML represents a non-integer decimal
 * where the format specification expects an integer (e.g. "142.5" or "42.0").
 */
export function isNonStandardFloatText(raw) {
  if (raw == null) return false;
  const s = String(raw).trim();
  if (!s) return false;
  // Valid integer: optional leading +/-, digits only
  if (/^[+-]?\d+$/.test(s)) return false;
  // Numeric with decimal point or scientific notation
  const n = Number(s);
  return Number.isFinite(n) && (s.includes('.') || /[eE]/.test(s));
}

/**
 * Compute cumulative distances along a list of TrackPoints in meters.
 * Uses recorded device distance when present and monotonically sensible,
 * otherwise computes from Haversine GPS coordinates.
 */
export function normalizeTrackDistances(points) {
  if (!points.length) {
    return { totalDistance: 0, hasRecordedDistance: false };
  }

  // Check if points carry usable recorded cumulative distance
  let recordedCount = 0;
  let maxRecorded = 0;
  for (const pt of points) {
    if (Number.isFinite(pt.dist) && pt.dist >= 0) {
      recordedCount++;
      if (pt.dist > maxRecorded) maxRecorded = pt.dist;
    }
  }
  const hasRecordedDistance = recordedCount >= Math.max(2, Math.floor(points.length * 0.5)) && maxRecorded > 0;

  if (hasRecordedDistance) {
    // Normalize so cumulative distance starts at 0 if the first point had a non-zero offset,
    // while keeping non-decreasing progression and filling any missing gaps via GPS.
    let firstValidDist = null;
    for (const pt of points) {
      if (Number.isFinite(pt.dist)) {
        firstValidDist = pt.dist;
        break;
      }
    }
    const baseOffset = firstValidDist != null && firstValidDist > 0 ? firstValidDist : 0;
    let prevDist = 0;
    let prevLat = null;
    let prevLon = null;
    for (let i = 0; i < points.length; i++) {
      const pt = points[i];
      if (Number.isFinite(pt.dist)) {
        const adj = Math.max(0, pt.dist - baseOffset);
        prevDist = Math.max(prevDist, adj);
        pt.dist = prevDist;
      } else if (
        prevLat != null &&
        prevLon != null &&
        pt.lat != null &&
        pt.lon != null &&
        pt.segIndex === points[i - 1]?.segIndex
      ) {
        prevDist += haversineMeters(prevLat, prevLon, pt.lat, pt.lon);
        pt.dist = prevDist;
      } else {
        pt.dist = prevDist;
      }
      if (pt.lat != null && pt.lon != null) {
        prevLat = pt.lat;
        prevLon = pt.lon;
      }
    }
    return { totalDistance: prevDist, hasRecordedDistance: true };
  }

  // Otherwise compute distance from GPS coordinates
  let cum = 0;
  let prevLat = null;
  let prevLon = null;
  let prevSeg = null;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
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
  return { totalDistance: cum, hasRecordedDistance: false };
}

/**
 * Recompute cumulative distance strictly from GPS points (after GPS repair)
 * or adjust recorded distance by removing spike deltas.
 */
export function recomputePointDistances(points, preferGps = false) {
  if (!points.length) return 0;
  if (preferGps) {
    let cum = 0;
    let prevLat = null;
    let prevLon = null;
    let prevSeg = null;
    for (const pt of points) {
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
    return cum;
  }
  return normalizeTrackDistances(points).totalDistance;
}

/**
 * Compute summary fields for a parsed activity.
 */
export function finalizeParsedActivity(raw) {
  const points = raw.points || [];
  const laps = raw.laps || [];
  const { totalDistance, hasRecordedDistance } = normalizeTrackDistances(points);

  let hasGps = false;
  let hasTimestamps = false;
  let hasHr = false;
  let hasCad = false;
  let hasPower = false;
  let hasEle = false;
  let startTime = null;
  let endTime = null;

  for (const pt of points) {
    if (pt.lat != null && pt.lon != null) hasGps = true;
    if (pt.time != null && Number.isFinite(pt.time)) {
      hasTimestamps = true;
      if (startTime == null || pt.time < startTime) startTime = pt.time;
      if (endTime == null || pt.time > endTime) endTime = pt.time;
    }
    if (pt.hr != null) hasHr = true;
    if (pt.cad != null) hasCad = true;
    if (pt.power != null) hasPower = true;
    if (pt.ele != null) hasEle = true;
  }

  let lapCalories = 0;
  let hasCalories = raw.totalCalories != null && raw.totalCalories > 0;
  let lapTimerMs = 0;
  let hasLapTimer = false;
  let lapDistance = 0;

  for (const lap of laps) {
    if (lap.calories != null && lap.calories > 0) {
      hasCalories = true;
      lapCalories += lap.calories;
    }
    if (lap.avgHr != null || lap.maxHr != null) hasHr = true;
    if (lap.avgCad != null || lap.maxCad != null) hasCad = true;
    if (lap.avgPower != null || lap.maxPower != null) hasPower = true;
    if (lap.totalTimerTime != null && lap.totalTimerTime > 0) {
      lapTimerMs += lap.totalTimerTime * 1000;
      hasLapTimer = true;
    }
    if (lap.totalDistance != null && lap.totalDistance > 0) {
      lapDistance += lap.totalDistance;
    }
    if (lap.startTime != null && (startTime == null || lap.startTime < startTime)) {
      startTime = lap.startTime;
      hasTimestamps = true;
    }
    if (lap.endTime != null && (endTime == null || lap.endTime > endTime)) {
      endTime = lap.endTime;
      hasTimestamps = true;
    }
  }

  const finalDistance = totalDistance > 0 ? totalDistance : lapDistance;
  const elapsedMs =
    startTime != null && endTime != null && endTime >= startTime ? endTime - startTime : null;

  // Active duration: prefer session timer time if available, else lap timer sum, else elapsed minus >60s segment pauses
  let durationMs = null;
  if (raw.sessionTimerMs != null && raw.sessionTimerMs > 0) {
    durationMs = raw.sessionTimerMs;
  } else if (hasLapTimer && lapTimerMs > 0) {
    durationMs = lapTimerMs;
  } else if (elapsedMs != null) {
    durationMs = computeActiveDurationMs(points, elapsedMs);
  }

  const totalCalories =
    raw.totalCalories != null && raw.totalCalories > 0
      ? raw.totalCalories
      : lapCalories > 0
        ? lapCalories
        : null;

  const availableStreams = [];
  if (hasHr) availableStreams.push('heart');
  if (hasCad) availableStreams.push('cadence');
  if (hasPower) availableStreams.push('power');
  if (hasEle) availableStreams.push('elevation');
  if (hasCalories) availableStreams.push('calories');
  if (raw.sourceMeta?.hadExplicitLaps && laps.length > 0) availableStreams.push('laps');

  return {
    id: raw.id,
    filename: raw.filename,
    format: raw.format,
    fileSize: raw.fileSize || 0,
    name: raw.name || stripExtension(raw.filename),
    sport: raw.sport || 'Other',
    fitSport: raw.fitSport ?? 0,
    fitSubSport: raw.fitSubSport ?? 0,
    points,
    laps,
    totalCalories,
    hasGps,
    hasTimestamps,
    hasRecordedDistance,
    totalDistance: finalDistance,
    durationMs,
    elapsedMs,
    startTime,
    endTime,
    availableStreams,
    floatFindings: raw.floatFindings || [],
    sourceMeta: raw.sourceMeta || {},
  };
}

export function computeActiveDurationMs(points, fallbackElapsedMs = null) {
  let active = 0;
  let hasAny = false;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    if (prev.time != null && cur.time != null && cur.time >= prev.time) {
      hasAny = true;
      // If a segment break has a gap, don't count that pause in active timer time
      if (cur.segIndex === prev.segIndex) {
        active += cur.time - prev.time;
      }
    }
  }
  if (hasAny) return active;
  return fallbackElapsedMs;
}

export function stripExtension(filename) {
  return String(filename || 'activity').replace(/\.[^.]+$/, '') || 'activity';
}

export function formatDistance(meters, imperial = false, decimals = 2) {
  const safe = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  const val = imperial ? safe / METERS_PER_MILE : safe / 1000;
  return `${val.toFixed(decimals)} ${imperial ? 'mi' : 'km'}`;
}

export function distanceNumber(meters, imperial = false, decimals = 2) {
  const safe = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  const val = imperial ? safe / METERS_PER_MILE : safe / 1000;
  return val.toFixed(decimals);
}

export function formatElevation(meters, imperial = false) {
  const safe = Number.isFinite(meters) ? meters : 0;
  if (imperial) {
    return `${Math.round(safe * FEET_PER_METER)} ft`;
  }
  return `${Math.round(safe)} m`;
}

export function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return 'Duration unavailable';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours} h ${String(mins).padStart(2, '0')} min`;
  }
  if (mins >= 10 || secs === 0) {
    return `${mins} min`;
  }
  return `${mins} min ${secs} s`;
}

export function formatGapDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'Time gap unavailable';
  const absSec = Math.round(Math.abs(ms) / 1000);
  if (absSec < 60) return `${absSec} s`;
  const hours = Math.floor(absSec / 3600);
  const mins = Math.floor((absSec % 3600) / 60);
  if (hours > 0) {
    return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  }
  return `${mins} min`;
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '< 1 KB';
  if (bytes < 1024) return `${Math.max(1, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `~${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `~${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function mapSportToTcx(sport) {
  const s = String(sport || '').toLowerCase();
  if (s === 'running' || s === 'run') return 'Running';
  if (s === 'cycling' || s === 'biking' || s === 'bike' || s === 'ride') return 'Biking';
  return 'Other';
}

export function mapFitSportToCanonical(sportEnum) {
  if (sportEnum === 1) return 'Running';
  if (sportEnum === 2) return 'Cycling';
  return 'Other';
}

export function mapCanonicalSportToFit(sport) {
  const s = String(sport || '').toLowerCase();
  if (s === 'running' || s === 'run') return 1;
  if (s === 'cycling' || s === 'biking' || s === 'bike' || s === 'ride') return 2;
  if (s === 'swimming' || s === 'swim') return 5;
  if (s === 'walking' || s === 'walk') return 11;
  if (s === 'hiking' || s === 'hike') return 17;
  return 0;
}
