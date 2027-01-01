// Rust/WASM bridge for FIT, GPX, and TCX activity file parsing.
// Uses a flat Float64Array linear-memory ABI for points + compact JSON for metadata.

import { WASM_BASE64 } from './wasm-binary.js';

const POINT_STRIDE = 11;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const B64_LOOKUP = new Uint8Array(128).fill(255);
{
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i++) {
    B64_LOOKUP[alphabet.charCodeAt(i)] = i;
  }
}

/**
 * Pure-JS base64 decoder so the bundle has zero dependency on `atob` or Node `Buffer`.
 */
function decodeBase64(b64) {
  const len = b64.length;
  let pad = 0;
  if (len >= 1 && b64.charCodeAt(len - 1) === 61) pad++;
  if (len >= 2 && b64.charCodeAt(len - 2) === 61) pad++;
  const outLen = ((len * 3) >> 2) - pad;
  const out = new Uint8Array(outLen);

  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const a = B64_LOOKUP[b64.charCodeAt(i)];
    const b = B64_LOOKUP[b64.charCodeAt(i + 1)];
    const c = B64_LOOKUP[b64.charCodeAt(i + 2)];
    const d = B64_LOOKUP[b64.charCodeAt(i + 3)];
    out[o++] = (a << 2) | (b >> 4);
    if (o < outLen) out[o++] = ((b & 15) << 4) | (c >> 2);
    if (o < outLen) out[o++] = ((c & 3) << 6) | d;
  }
  return out;
}

let wasmExports = null;
let cachedWasmBytes = null;

function getWasmBytes() {
  if (!cachedWasmBytes) {
    cachedWasmBytes = decodeBase64(WASM_BASE64);
  }
  return cachedWasmBytes;
}

function getWasm() {
  if (wasmExports) return wasmExports;
  const mod = new WebAssembly.Module(getWasmBytes());
  const instance = new WebAssembly.Instance(mod, {});
  wasmExports = instance.exports;
  return wasmExports;
}

/**
 * Optional async pre-warm for browser startup so compilation happens off-path.
 */
export function warmupWasm() {
  if (wasmExports) return Promise.resolve();
  return WebAssembly.instantiate(getWasmBytes(), {}).then((res) => {
    if (!wasmExports) wasmExports = res.instance.exports;
  });
}

function writeBinaryInput(wasm, data) {
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
  const len = bytes.byteLength;
  const ptr = wasm.alloc_input(len);
  new Uint8Array(wasm.memory.buffer, ptr, len).set(bytes);
  return len;
}

function writeTextOrBinaryInput(wasm, data) {
  if (typeof data !== 'string') {
    return writeBinaryInput(wasm, data);
  }
  const strLen = data.length;
  if (strLen === 0) {
    return 0;
  }
  // Fast path: encode directly into WASM memory without allocating an intermediate Uint8Array.
  let ptr = wasm.alloc_input(strLen);
  let target = new Uint8Array(wasm.memory.buffer, ptr, strLen);
  let { read, written } = textEncoder.encodeInto(data, target);
  if (read < strLen) {
    // Non-ASCII characters present: grow buffer preserving 0..written and encode remainder.
    const maxCap = written + (strLen - read) * 3;
    ptr = wasm.alloc_input(maxCap);
    target = new Uint8Array(wasm.memory.buffer, ptr + written, maxCap - written);
    const rest = textEncoder.encodeInto(data.slice(read), target);
    written += rest.written;
  }
  return written;
}

function runWasmParse(format, data, filename, id) {
  const wasm = getWasm();
  const inputLen =
    format === 0 ? writeBinaryInput(wasm, data) : writeTextOrBinaryInput(wasm, data);

  const fnStr = String(filename ?? '');
  const idStr = String(id ?? '');
  const fnBytes = textEncoder.encode(fnStr);
  const idBytes = textEncoder.encode(idStr);
  const argsLen = fnBytes.byteLength + idBytes.byteLength;
  const argsPtr = wasm.alloc_args(argsLen);
  const argsView = new Uint8Array(wasm.memory.buffer, argsPtr, argsLen);
  argsView.set(fnBytes, 0);
  argsView.set(idBytes, fnBytes.byteLength);

  const status =
    format === 0
      ? wasm.parse_fit(inputLen, fnBytes.byteLength, idBytes.byteLength)
      : format === 1
        ? wasm.parse_gpx(inputLen, fnBytes.byteLength, idBytes.byteLength)
        : wasm.parse_tcx(inputLen, fnBytes.byteLength, idBytes.byteLength);

  const metaPtr = wasm.get_meta_ptr();
  const metaLen = wasm.get_meta_len();
  const metaText = textDecoder.decode(new Uint8Array(wasm.memory.buffer, metaPtr, metaLen));

  if (status !== 0) {
    throw new Error(metaText);
  }

  const meta = JSON.parse(metaText);
  const ptCount = wasm.get_points_count();
  const ptPtr = wasm.get_points_ptr();
  const f64 = new Float64Array(wasm.memory.buffer, ptPtr, ptCount * POINT_STRIDE);

  const points = new Array(ptCount);
  for (let i = 0, o = 0; i < ptCount; i++, o += POINT_STRIDE) {
    const time = f64[o];
    const lat = f64[o + 1];
    const lon = f64[o + 2];
    const ele = f64[o + 3];
    const dist = f64[o + 4];
    const hr = f64[o + 5];
    const cad = f64[o + 6];
    const power = f64[o + 7];
    const speed = f64[o + 8];
    const temp = f64[o + 9];
    points[i] = {
      time: time === time ? time : null,
      lat: lat === lat ? lat : null,
      lon: lon === lon ? lon : null,
      ele: ele === ele ? ele : null,
      dist: dist === dist ? dist : null,
      hr: hr === hr ? hr : null,
      cad: cad === cad ? cad : null,
      power: power === power ? power : null,
      speed: speed === speed ? speed : null,
      temp: temp === temp ? temp : null,
      segIndex: f64[o + 10],
    };
  }

  if (meta.pointRawFloats) {
    const list = meta.pointRawFloats;
    for (let i = 0; i < list.length; i++) {
      const pair = list[i];
      points[pair[0]].rawFloats = pair[1];
    }
    delete meta.pointRawFloats;
  }

  meta.points = points;
  return meta;
}

export function parseFit(arrayBuffer, filename = 'activity.fit', id = 'fit-1') {
  return runWasmParse(0, arrayBuffer, filename, id);
}

export function parseGpx(xmlData, filename = 'activity.gpx', id = 'gpx-1') {
  return runWasmParse(1, xmlData, filename, id);
}

export function parseTcx(xmlData, filename = 'activity.tcx', id = 'tcx-1') {
  return runWasmParse(2, xmlData, filename, id);
}
