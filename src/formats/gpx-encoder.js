// Spec-compliant GPX 1.1 XML encoder (specs/gpx/gpx-1.1.xsd & TrackPointExtensionv1.xsd)

import { escapeXml } from './xml-util.js';

function formatIsoUtc(ms) {
  const d = new Date(ms);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function clampLat(lat) {
  return Math.max(-90, Math.min(90, lat));
}

function clampLon(lon) {
  // GPX 1.1 XSD: longitudeType minInclusive=-180.0, maxExclusive=180.0
  if (lon >= 180) return -180;
  if (lon < -180) return -180;
  return lon;
}

function formatIntField(val, rawVal, keepRawFloat, min, max) {
  if (keepRawFloat && rawVal != null) {
    return String(rawVal);
  }
  const n = Math.round(val);
  return String(Math.max(min, Math.min(max, n)));
}

/**
 * Encode a merged/processed activity into a GPX 1.1 XML string.
 * @param {object} activity - Output from pipeline.buildExportActivity
 * @param {object} options - { enabledStreams: Set<string>, keepUnrepairedFloats: boolean }
 */
export function encodeGpx(activity, options = {}) {
  const enabled = options.enabledStreams || new Set(['heart', 'cadence', 'elevation']);
  const keepRawFloat = Boolean(options.keepUnrepairedFloats);

  const includeEle = enabled.has('elevation');
  const includeHr = enabled.has('heart');
  const includeCad = enabled.has('cadence');

  const points = activity.points || [];
  let usesTpx = false;
  for (const pt of points) {
    if ((includeHr && pt.hr != null && pt.hr >= 1) || (includeCad && pt.cad != null && pt.cad >= 0)) {
      usesTpx = true;
      break;
    }
  }

  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');

  const nsAttrs = [
    'version="1.1"',
    'creator="Patch Kit"',
    'xmlns="http://www.topografix.com/GPX/1/1"',
  ];
  if (usesTpx) {
    nsAttrs.push('xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1"');
  }
  lines.push(`<gpx ${nsAttrs.join(' ')}>`);

  // <metadata> (sequence: name, ..., time)
  lines.push('  <metadata>');
  if (activity.name) {
    lines.push(`    <name>${escapeXml(activity.name)}</name>`);
  }
  if (activity.startTime != null) {
    lines.push(`    <time>${formatIsoUtc(activity.startTime)}</time>`);
  }
  lines.push('  </metadata>');

  // <trk> (sequence: name, ..., number, type, trkseg+)
  lines.push('  <trk>');
  if (activity.name) {
    lines.push(`    <name>${escapeXml(activity.name)}</name>`);
  }
  if (keepRawFloat && activity.sourceMeta?.trackRawNumber != null) {
    lines.push(`    <number>${escapeXml(activity.sourceMeta.trackRawNumber)}</number>`);
  }
  if (activity.sport && activity.sport !== 'Other') {
    lines.push(`    <type>${escapeXml(activity.sport.toLowerCase())}</type>`);
  }

  // Group points by segIndex so pauses / merged file boundaries become distinct <trkseg> elements
  const segments = [];
  let currentSeg = null;
  let lastSegIdx = null;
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
      const lat = pt.lat != null ? clampLat(pt.lat) : 0;
      const lon = pt.lon != null ? clampLon(pt.lon) : 0;

      const inner = [];
      if (includeEle && pt.ele != null && Number.isFinite(pt.ele)) {
        inner.push(`        <ele>${pt.ele.toFixed(2)}</ele>`);
      }
      if (pt.time != null && Number.isFinite(pt.time)) {
        inner.push(`        <time>${formatIsoUtc(pt.time)}</time>`);
      }

      const tpx = [];
      if (includeHr && pt.hr != null && Number.isFinite(pt.hr) && pt.hr >= 1) {
        const v = formatIntField(pt.hr, pt.rawFloats?.hr, keepRawFloat, 1, 255);
        tpx.push(`            <gpxtpx:hr>${v}</gpxtpx:hr>`);
      }
      if (includeCad && pt.cad != null && Number.isFinite(pt.cad) && pt.cad >= 0) {
        const v = formatIntField(pt.cad, pt.rawFloats?.cad, keepRawFloat, 0, 254);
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
        lines.push(`      <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}"/>`);
      } else {
        lines.push(`      <trkpt lat="${lat.toFixed(7)}" lon="${lon.toFixed(7)}">`);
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
