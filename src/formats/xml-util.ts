// Zero-dependency XML escaping and formatting helpers for GPX and TCX encoders.

import type { RawFloatValue } from '../model/activity.ts';

export function escapeXml(str: string | number | null | undefined): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatIsoUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

export function clampLat(lat: number): number {
  return Math.max(-90, Math.min(90, lat));
}

export function clampLon(lon: number): number {
  // GPX 1.1 / TCX XSD: longitude minInclusive=-180.0, maxExclusive=180.0
  if (lon >= 180 || lon < -180) return -180;
  return lon;
}

export function formatIntField(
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
