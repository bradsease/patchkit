// Spec-compliant GPX 1.1 XML encoder (specs/gpx/gpx-1.1.xsd & TrackPointExtensionv1.xsd)

import type {
  EncodeOptions,
  ExportActivity,
  RawFloatValue,
  StreamKey,
  TrackPoint,
} from '../model/activity.ts';
import { escapeXml } from './xml-util.ts';

function formatIsoUtc(ms: number): string {
  const d = new Date(ms);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function clampLat(lat: number): number {
  return Math.max(-90, Math.min(90, lat));
}

function clampLon(lon: number): number {
  // GPX 1.1 XSD: longitudeType minInclusive=-180.0, maxExclusive=180.0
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

/**
 * Encode a merged/processed activity into a GPX 1.1 XML string.
 */
export function encodeGpx(
  activity: ExportActivity,
  options: EncodeOptions = {},
): string {
  const enabled: ReadonlySet<StreamKey> =
    options.enabledStreams ??
    new Set<StreamKey>(['heart', 'cadence', 'elevation']);
  const keepRawFloat = Boolean(options.keepUnrepairedFloats);

  const includeEle = enabled.has('elevation');
  const includeHr = enabled.has('heart');
  const includeCad = enabled.has('cadence');

  const points = activity.points;
  let usesTpx = false;
  for (const pt of points) {
    if (
      (includeHr && pt.hr !== null && pt.hr >= 1) ||
      (includeCad && pt.cad !== null && pt.cad >= 0)
    ) {
      usesTpx = true;
      break;
    }
  }

  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');

  const nsAttrs = [
    'version="1.1"',
    'creator="Patch Kit"',
    'xmlns="http://www.topografix.com/GPX/1/1"',
  ];
  if (usesTpx) {
    nsAttrs.push(
      'xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1"',
    );
  }
  lines.push(`<gpx ${nsAttrs.join(' ')}>`);

  // <metadata> (sequence: name, ..., time)
  lines.push('  <metadata>');
  if (activity.name) {
    lines.push(`    <name>${escapeXml(activity.name)}</name>`);
  }
  if (activity.startTime !== null) {
    lines.push(`    <time>${formatIsoUtc(activity.startTime)}</time>`);
  }
  lines.push('  </metadata>');

  // <trk> (sequence: name, ..., number, type, trkseg+)
  lines.push('  <trk>');
  if (activity.name) {
    lines.push(`    <name>${escapeXml(activity.name)}</name>`);
  }
  const trackRawNumber = activity.sourceMeta?.trackRawNumber;
  if (keepRawFloat && trackRawNumber !== undefined && trackRawNumber !== null) {
    lines.push(`    <number>${escapeXml(trackRawNumber)}</number>`);
  }
  if (activity.sport && activity.sport !== 'Other') {
    lines.push(`    <type>${escapeXml(activity.sport.toLowerCase())}</type>`);
  }

  // Group points by segIndex so pauses / merged file boundaries become distinct <trkseg> elements
  const segments: TrackPoint[][] = [];
  let currentSeg: TrackPoint[] | null = null;
  let lastSegIdx: number | null = null;
  for (const pt of points) {
    const sIdx = pt.segIndex ?? 0;
    if (currentSeg === null || sIdx !== lastSegIdx) {
      currentSeg = [];
      segments.push(currentSeg);
      lastSegIdx = sIdx;
    }
    currentSeg.push(pt);
  }

  for (const seg of segments) {
    if (seg.length === 0) continue;
    lines.push('    <trkseg>');
    for (const pt of seg) {
      // GPX 1.1 requires lat & lon attributes on trkpt (wptType).
      // For indoor/no-GPS activities confirmed by user, fall back to 0.000000, 0.000000.
      const lat = pt.lat !== null ? clampLat(pt.lat) : 0;
      const lon = pt.lon !== null ? clampLon(pt.lon) : 0;

      const inner: string[] = [];
      if (includeEle && pt.ele !== null && Number.isFinite(pt.ele)) {
        inner.push(`        <ele>${pt.ele.toFixed(2)}</ele>`);
      }
      if (pt.time !== null && Number.isFinite(pt.time)) {
        inner.push(`        <time>${formatIsoUtc(pt.time)}</time>`);
      }

      const tpx: string[] = [];
      if (includeHr && pt.hr !== null && Number.isFinite(pt.hr) && pt.hr >= 1) {
        const v = formatIntField(pt.hr, pt.rawFloats?.hr, keepRawFloat, 1, 255);
        tpx.push(`            <gpxtpx:hr>${v}</gpxtpx:hr>`);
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
        tpx.push(`            <gpxtpx:cad>${v}</gpxtpx:cad>`);
      }

      if (tpx.length > 0) {
        inner.push('        <extensions>');
        inner.push('          <gpxtpx:TrackPointExtension>');
        inner.push(...tpx);
        inner.push('          </gpxtpx:TrackPointExtension>');
        inner.push('        </extensions>');
      }

      if (inner.length === 0) {
        lines.push(
          `      <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}"/>`,
        );
      } else {
        lines.push(
          `      <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}">`,
        );
        lines.push(...inner);
        lines.push('      </trkpt>');
      }
    }
    lines.push('    </trkseg>');
  }

  lines.push('  </trk>');
  lines.push('</gpx>');
  return lines.join('\n') + '\n';
}
