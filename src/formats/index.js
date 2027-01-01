// Unified format dispatcher for parsing and encoding FIT, GPX, and TCX files.

import { parseFit, parseGpx, parseTcx, warmupWasm } from './wasm-parser.js';
import { encodeFit } from './fit-encoder.js';
import { encodeGpx } from './gpx-encoder.js';
import { encodeTcx } from './tcx-encoder.js';

export function detectExtension(filename) {
  const match = /\.([^.]+)$/.exec(String(filename || ''));
  return match ? match[1].toUpperCase() : '';
}

export function isSupportedExtension(ext) {
  return ext === 'FIT' || ext === 'GPX' || ext === 'TCX';
}

/**
 * Parse a raw ArrayBuffer, Uint8Array, or string into a canonical ParsedActivity.
 */
export function parseActivityFile(data, filename, id) {
  const ext = detectExtension(filename);
  if (!isSupportedExtension(ext)) {
    throw new Error(
      `Couldn't open ${filename}. Only FIT, GPX, and TCX files are supported.`
    );
  }

  if (ext === 'FIT') {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    if (bytes.byteLength === 0) {
      throw new Error(`Couldn't open ${filename}. The file is empty.`);
    }
    return parseFit(bytes, filename, id);
  }

  if (typeof data === 'string') {
    if (!data || !data.trim()) {
      throw new Error(`Couldn't open ${filename}. The file is empty.`);
    }
  } else {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    if (bytes.byteLength === 0) {
      throw new Error(`Couldn't open ${filename}. The file is empty.`);
    }
  }

  if (ext === 'GPX') {
    return parseGpx(data, filename, id);
  }
  return parseTcx(data, filename, id);
}

/**
 * Encode an export activity to FIT (Uint8Array), GPX (string), or TCX (string).
 * Returns { content, mimeType, byteLength }.
 */
export function encodeActivityFile(activity, format, options = {}) {
  const fmt = String(format || 'FIT').toUpperCase();
  if (fmt === 'FIT') {
    const bytes = encodeFit(activity, options);
    return {
      content: bytes,
      mimeType: 'application/vnd.ant.fit',
      byteLength: bytes.byteLength,
    };
  }
  if (fmt === 'TCX') {
    const xml = encodeTcx(activity, options);
    return {
      content: xml,
      mimeType: 'application/vnd.garmin.tcx+xml',
      byteLength: new TextEncoder().encode(xml).length,
    };
  }
  const xml = encodeGpx(activity, options);
  return {
    content: xml,
    mimeType: 'application/gpx+xml',
    byteLength: new TextEncoder().encode(xml).length,
  };
}

export { parseFit, parseGpx, parseTcx, warmupWasm, encodeFit, encodeGpx, encodeTcx };
