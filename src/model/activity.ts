// Canonical internal activity model, math helpers, and formatting utilities.

export type StreamKey =
  'heart' | 'cadence' | 'power' | 'elevation' | 'calories' | 'laps';

export type ActivityFormat = 'FIT' | 'TCX' | 'GPX';

export type TcxSport = 'Running' | 'Biking' | 'Other';

export type RawFloatValue = number | string;

export type RawFloatMap = Partial<Record<string, RawFloatValue>>;

export interface TrackPoint {
  time: number | null;
  lat: number | null;
  lon: number | null;
  ele: number | null;
  dist: number | null;
  hr: number | null;
  cad: number | null;
  power: number | null;
  speed: number | null;
  temp: number | null;
  segIndex: number;
  fileIndex?: number;
  rawFloats?: RawFloatMap;
}

export interface TimedTrackPoint extends TrackPoint {
  time: number;
}

export interface Lap {
  startTime: number | null;
  endTime: number | null;
  totalElapsedTime: number | null;
  totalTimerTime: number | null;
  totalDistance: number | null;
  calories: number | null;
  avgHr?: number | null;
  maxHr?: number | null;
  avgCad?: number | null;
  maxCad?: number | null;
  avgPower?: number | null;
  maxPower?: number | null;
  maxSpeed?: number | null;
  intensity: string;
  trigger: string;
  fileIndex?: number;
  rawFloats?: RawFloatMap;
}

export type SalvageReason =
  | 'bad-header-crc'
  | 'bad-file-crc'
  | 'unexpected-eof'
  | 'corrupt-chained-header'
  | 'corrupt-record';

export interface SalvageInfo {
  reasons: SalvageReason[];
  recoveredPoints: number;
  bytesRead: number;
  totalBytes: number;
}

export interface FloatFinding {
  scope: string;
  mesgNum?: number;
  fieldNum?: number;
  field: string;
  label: string;
  sampleValue: string;
  count: number;
}

export interface SourceMeta {
  manufacturer?: number;
  product?: number;
  serialNumber?: number;
  timeCreated?: number | null;
  localOffsetSec?: number;
  creator?: string;
  hadExplicitLaps?: boolean;
  trackRawNumber?: string | null;
  sessionRawFloats?: RawFloatMap;
  activityRawFloats?: RawFloatMap;
}

export interface ParsedActivity {
  id: string;
  filename: string;
  format: ActivityFormat;
  fileSize: number;
  name: string;
  sport: string;
  fitSport: number;
  fitSubSport: number;
  points: TrackPoint[];
  laps: Lap[];
  totalCalories: number | null;
  hasGps: boolean;
  hasTimestamps: boolean;
  hasRecordedDistance: boolean;
  totalDistance: number;
  durationMs: number | null;
  elapsedMs: number | null;
  startTime: number | null;
  endTime: number | null;
  availableStreams: StreamKey[];
  floatFindings: FloatFinding[];
  sourceMeta: SourceMeta;
  salvage?: SalvageInfo;
  hasUnrepairedFloats?: boolean;
}

export interface ExportActivity {
  name: string;
  sport: string;
  fitSport?: number;
  fitSubSport?: number;
  points: TrackPoint[];
  laps: Lap[];
  totalCalories: number | null;
  startTime: number | null;
  endTime: number | null;
  hasGps: boolean;
  hasTimestamps: boolean;
  hasUnrepairedFloats?: boolean;
  sourceMeta?: SourceMeta;
}

export interface EncodeOptions {
  enabledStreams?: ReadonlySet<StreamKey>;
  keepUnrepairedFloats?: boolean;
}

export const STREAM_KEYS: readonly StreamKey[] = [
  'heart',
  'cadence',
  'power',
  'elevation',
  'calories',
  'laps',
];

export const STREAM_LABELS: Readonly<Record<StreamKey, string>> = {
  heart: 'Heart rate',
  cadence: 'Cadence',
  power: 'Power',
  elevation: 'Elevation',
  calories: 'Calories',
  laps: 'Laps',
};

export const FORMAT_INFO: Readonly<Record<ActivityFormat, string>> = {
  FIT: 'Compact Garmin format. Keeps all included data.',
  TCX: 'Keeps heart rate, cadence, calories and laps.',
  GPX: 'Works with a wide range of mapping and activity apps.',
};

// Format capability matrix matching SPEC.md and DESIGN.md
export const FORMAT_SUPPORTED_STREAMS: Readonly<
  Record<ActivityFormat, ReadonlySet<StreamKey>>
> = {
  FIT: new Set<StreamKey>([
    'heart',
    'cadence',
    'power',
    'elevation',
    'calories',
    'laps',
  ]),
  TCX: new Set<StreamKey>([
    'heart',
    'cadence',
    'elevation',
    'calories',
    'laps',
  ]),
  GPX: new Set<StreamKey>(['heart', 'cadence', 'elevation']),
};

export const METERS_PER_MILE = 1609.344;
const FEET_PER_METER = 3.280839895;
export const FALLBACK_EPOCH_MS = Date.UTC(2020, 0, 1, 0, 0, 0);

function hasFiniteTime(p: TrackPoint): p is TimedTrackPoint {
  return p.time !== null && Number.isFinite(p.time);
}

export function ensurePointTimestamps(
  points: readonly TrackPoint[],
): TimedTrackPoint[] {
  if (!points.some(hasFiniteTime)) {
    return points.map((p, idx) => ({
      ...p,
      time: FALLBACK_EPOCH_MS + idx * 1000,
    }));
  }
  // Fill any isolated missing timestamps monotonically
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

export function formatListEn(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// Earth radius in meters (WGS84 mean)
const EARTH_RADIUS_M = 6371008.8;

export function isStreamKey(value: string): value is StreamKey {
  return (
    value === 'heart' ||
    value === 'cadence' ||
    value === 'power' ||
    value === 'elevation' ||
    value === 'calories' ||
    value === 'laps'
  );
}

export function isActivityFormat(value: string): value is ActivityFormat {
  return value === 'FIT' || value === 'TCX' || value === 'GPX';
}

export function isSalvageReason(value: string): value is SalvageReason {
  return (
    value === 'bad-header-crc' ||
    value === 'bad-file-crc' ||
    value === 'unexpected-eof' ||
    value === 'corrupt-chained-header' ||
    value === 'corrupt-record'
  );
}

/**
 * Haversine distance between two WGS84 coordinates in meters.
 */
export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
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

export function computeActiveDurationMs(
  points: readonly TrackPoint[],
  fallbackElapsedMs: number | null = null,
): number | null {
  let active = 0;
  let hasAny = false;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    if (prev.time !== null && cur.time !== null && cur.time >= prev.time) {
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

export function stripExtension(filename: string): string {
  return String(filename || 'activity').replace(/\.[^.]+$/, '') || 'activity';
}

const MAX_EXPORT_BASENAME_BYTES = 180;
const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ACTIVITY_EXT_SUFFIX_RE = /\.(?:fit|gpx|tcx)$/i;

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function truncateUtf8Bytes(str: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)) continue;
    const chBytes = utf8CodePointBytes(cp);
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/**
 * Sanitize a user-entered export base name so downloaded files and ZIP entries
 * remain valid across macOS, Windows, and Linux.
 * Returns an empty string when the input is empty or contains no valid filename
 * characters so callers can revert to the previous/default name.
 */
export function sanitizeExportBaseName(raw: string): string {
  let name = String(raw ?? '');

  // Replace whitespace control characters with spaces and strip other ASCII control chars.
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\t\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]+/g, '');
  name = name.trim();

  // Strip an accidentally typed activity extension (.fit, .gpx, .tcx).
  name = name.replace(ACTIVITY_EXT_SUFFIX_RE, '');

  // Remove leading/trailing whitespace, dots, and OS-disallowed filename characters.
  name = name.replace(/^[\s.<>:"/\\|?*]+|[\s.<>:"/\\|?*]+$/g, '');
  if (name.length === 0) return '';

  // Replace remaining internal invalid filename characters with underscores.
  name = name.replace(/\s*[<>:"/\\|?*]+\s*/g, '_');

  // Collapse consecutive spaces and strip any trailing/leading dots or whitespace.
  name = name.replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '');
  if (name.length === 0) return '';

  // Avoid Windows reserved device names (including dotted forms like CON.foo or CON .foo).
  const dotIdx = name.indexOf('.');
  const firstSegment = (dotIdx === -1 ? name : name.slice(0, dotIdx)).trimEnd();
  if (WINDOWS_RESERVED_BASENAME_RE.test(firstSegment)) {
    name =
      dotIdx === -1
        ? `${firstSegment}_`
        : `${firstSegment}_${name.slice(dotIdx)}`;
  }

  // Keep filenames well within cross-OS 255-byte UTF-8 filename limits without splitting surrogates.
  name = truncateUtf8Bytes(name, MAX_EXPORT_BASENAME_BYTES).replace(
    /[.\s]+$/g,
    '',
  );
  if (name.length === 0) return '';

  return name;
}

/**
 * Ensure a filename is unique within a set of already-claimed filenames
 * (checked case-insensitively for Windows/macOS archive compatibility),
 * appending `_2`, `_3`, ... before the extension on collision.
 */
export function deduplicateFilename(
  rawName: string,
  seenLower: Set<string>,
): string {
  const clean = rawName.replace(/[\\/]+/g, '_').trim() || 'activity.fit';
  const lower = clean.toLowerCase();
  if (!seenLower.has(lower)) {
    seenLower.add(lower);
    return clean;
  }
  const dotIdx = clean.lastIndexOf('.');
  const stem = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  const ext = dotIdx > 0 ? clean.slice(dotIdx) : '';
  let counter = 2;
  let candidate = `${stem}_${counter}${ext}`;
  while (seenLower.has(candidate.toLowerCase())) {
    counter++;
    candidate = `${stem}_${counter}${ext}`;
  }
  seenLower.add(candidate.toLowerCase());
  return candidate;
}

export function formatDistance(
  meters: number,
  imperial = false,
  decimals = 2,
): string {
  const safe = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  const val = imperial ? safe / METERS_PER_MILE : safe / 1000;
  return `${val.toFixed(decimals)} ${imperial ? 'mi' : 'km'}`;
}

export function distanceNumber(
  meters: number,
  imperial = false,
  decimals = 2,
): string {
  const safe = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  const val = imperial ? safe / METERS_PER_MILE : safe / 1000;
  return val.toFixed(decimals);
}

export function formatElevation(meters: number, imperial = false): string {
  const safe = Number.isFinite(meters) ? meters : 0;
  if (imperial) {
    return `${Math.round(safe * FEET_PER_METER)} ft`;
  }
  return `${Math.round(safe)} m`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return 'Duration unavailable';
  }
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

export function formatGapDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'Time gap unavailable';
  const absSec = Math.round(Math.abs(ms) / 1000);
  if (absSec < 60) return `${absSec} s`;
  const hours = Math.floor(absSec / 3600);
  const mins = Math.floor((absSec % 3600) / 60);
  if (hours > 0) {
    return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
  }
  return `${mins} min`;
}

export function formatClockTime(
  ms: number | null,
  includeSeconds = false,
): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (includeSeconds) {
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  return `${hh}:${mm}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '< 1 KB';
  if (bytes < 1024) return `${Math.max(1, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024)
    return `~${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `~${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function mapSportToTcx(sport: string): TcxSport {
  const s = String(sport || '').toLowerCase();
  if (s === 'running' || s === 'run') return 'Running';
  if (s === 'cycling' || s === 'biking' || s === 'bike' || s === 'ride') {
    return 'Biking';
  }
  return 'Other';
}

export function mapCanonicalSportToFit(sport: string): number {
  const s = String(sport || '').toLowerCase();
  if (s === 'running' || s === 'run') return 1;
  if (s === 'cycling' || s === 'biking' || s === 'bike' || s === 'ride') {
    return 2;
  }
  if (s === 'swimming' || s === 'swim') return 5;
  if (s === 'walking' || s === 'walk') return 11;
  if (s === 'hiking' || s === 'hike') return 17;
  return 0;
}
