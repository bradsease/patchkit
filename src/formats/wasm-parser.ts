// Rust/WASM bridge for FIT, GPX, and TCX activity file parsing.
// Uses a flat Float64Array linear-memory ABI for points + compact JSON for metadata.

import {
  isActivityFormat,
  isSalvageReason,
  isStreamKey,
  type FloatFinding,
  type Lap,
  type ParsedActivity,
  type RawFloatMap,
  type SalvageInfo,
  type SalvageReason,
  type SourceMeta,
  type StreamKey,
  type TrackPoint,
} from '../model/activity.ts';
import { WASM_BASE64 } from './wasm-binary.ts';

export type BinaryInput = ArrayBuffer | ArrayBufferView;
export type ActivityFileInput = BinaryInput | string;

interface WasmExports {
  memory: WebAssembly.Memory;
  alloc_input: (len: number) => number;
  alloc_args: (len: number) => number;
  parse_fit: (inputLen: number, fnLen: number, idLen: number) => number;
  parse_gpx: (inputLen: number, fnLen: number, idLen: number) => number;
  parse_tcx: (inputLen: number, fnLen: number, idLen: number) => number;
  get_meta_ptr: () => number;
  get_meta_len: () => number;
  get_points_count: () => number;
  get_points_ptr: () => number;
}

const POINT_STRIDE = 11;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const B64_LOOKUP = new Uint8Array(128).fill(255);
{
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i++) {
    B64_LOOKUP[alphabet.charCodeAt(i)] = i;
  }
}

/**
 * Pure-JS base64 decoder so the bundle has zero dependency on `atob` or Node `Buffer`.
 */
function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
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

function expectNumber(value: unknown, name: string): number {
  if (typeof value !== 'number') {
    throw new Error(`WASM export ${name} did not return a number.`);
  }
  return value;
}

function bindFn0(exports: WebAssembly.Exports, name: string): () => number {
  const fn = exports[name];
  if (typeof fn !== 'function') {
    throw new Error(`Missing WASM export: ${name}`);
  }
  return () => expectNumber(fn(), name);
}

function bindFn1(
  exports: WebAssembly.Exports,
  name: string,
): (a: number) => number {
  const fn = exports[name];
  if (typeof fn !== 'function') {
    throw new Error(`Missing WASM export: ${name}`);
  }
  return (a: number) => expectNumber(fn(a), name);
}

function bindFn3(
  exports: WebAssembly.Exports,
  name: string,
): (a: number, b: number, c: number) => number {
  const fn = exports[name];
  if (typeof fn !== 'function') {
    throw new Error(`Missing WASM export: ${name}`);
  }
  return (a: number, b: number, c: number) => expectNumber(fn(a, b, c), name);
}

function extractWasmExports(exports: WebAssembly.Exports): WasmExports {
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('WASM module is missing exported linear memory.');
  }
  return {
    memory,
    alloc_input: bindFn1(exports, 'alloc_input'),
    alloc_args: bindFn1(exports, 'alloc_args'),
    parse_fit: bindFn3(exports, 'parse_fit'),
    parse_gpx: bindFn3(exports, 'parse_gpx'),
    parse_tcx: bindFn3(exports, 'parse_tcx'),
    get_meta_ptr: bindFn0(exports, 'get_meta_ptr'),
    get_meta_len: bindFn0(exports, 'get_meta_len'),
    get_points_count: bindFn0(exports, 'get_points_count'),
    get_points_ptr: bindFn0(exports, 'get_points_ptr'),
  };
}

let wasmExports: WasmExports | null = null;
let cachedWasmBytes: Uint8Array<ArrayBuffer> | null = null;

function getWasmBytes(): Uint8Array<ArrayBuffer> {
  if (cachedWasmBytes === null) {
    cachedWasmBytes = decodeBase64(WASM_BASE64);
  }
  return cachedWasmBytes;
}

function getWasm(): WasmExports {
  if (wasmExports !== null) return wasmExports;
  const mod = new WebAssembly.Module(getWasmBytes());
  const instance = new WebAssembly.Instance(mod, {});
  wasmExports = extractWasmExports(instance.exports);
  return wasmExports;
}

/**
 * Optional async pre-warm for browser startup so compilation happens off-path.
 */
export function warmupWasm(): Promise<void> {
  if (wasmExports !== null) return Promise.resolve();
  return WebAssembly.instantiate(getWasmBytes(), {}).then((res) => {
    if (wasmExports === null) {
      wasmExports = extractWasmExports(res.instance.exports);
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== 'string') {
    throw new Error(`Invalid WASM metadata: expected string for ${key}.`);
  }
  return val;
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== 'number') {
    throw new Error(`Invalid WASM metadata: expected number for ${key}.`);
  }
  return val;
}

function readNullableNumber(
  obj: Record<string, unknown>,
  key: string,
): number | null {
  const val = obj[key];
  if (val === null || val === undefined) return null;
  if (typeof val !== 'number') {
    throw new Error(
      `Invalid WASM metadata: expected number or null for ${key}.`,
    );
  }
  return val;
}

function readBoolean(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid WASM metadata: expected boolean for ${key}.`);
  }
  return val;
}

function decodeRawFloatMap(value: unknown): RawFloatMap {
  const map: RawFloatMap = {};
  if (!isRecord(value)) return map;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'number' || typeof v === 'string') {
      map[k] = v;
    }
  }
  return map;
}

function decodeLap(raw: unknown): Lap {
  if (!isRecord(raw)) {
    throw new Error('Invalid WASM metadata: malformed lap entry.');
  }
  const lap: Lap = {
    startTime: readNullableNumber(raw, 'startTime'),
    endTime: readNullableNumber(raw, 'endTime'),
    totalElapsedTime: readNullableNumber(raw, 'totalElapsedTime'),
    totalTimerTime: readNullableNumber(raw, 'totalTimerTime'),
    totalDistance: readNullableNumber(raw, 'totalDistance'),
    calories: readNullableNumber(raw, 'calories'),
    avgHr: readNullableNumber(raw, 'avgHr'),
    maxHr: readNullableNumber(raw, 'maxHr'),
    avgCad: readNullableNumber(raw, 'avgCad'),
    maxCad: readNullableNumber(raw, 'maxCad'),
    avgPower: readNullableNumber(raw, 'avgPower'),
    maxPower: readNullableNumber(raw, 'maxPower'),
    maxSpeed: readNullableNumber(raw, 'maxSpeed'),
    intensity: readString(raw, 'intensity'),
    trigger: readString(raw, 'trigger'),
  };
  if (isRecord(raw.rawFloats)) {
    lap.rawFloats = decodeRawFloatMap(raw.rawFloats);
  }
  return lap;
}

function decodeFloatFinding(raw: unknown): FloatFinding {
  if (!isRecord(raw)) {
    throw new Error('Invalid WASM metadata: malformed float finding.');
  }
  const finding: FloatFinding = {
    scope: readString(raw, 'scope'),
    field: readString(raw, 'field'),
    label: readString(raw, 'label'),
    sampleValue: readString(raw, 'sampleValue'),
    count: readNumber(raw, 'count'),
  };
  if (typeof raw.mesgNum === 'number') finding.mesgNum = raw.mesgNum;
  if (typeof raw.fieldNum === 'number') finding.fieldNum = raw.fieldNum;
  return finding;
}

function decodeSourceMeta(raw: unknown): SourceMeta {
  const meta: SourceMeta = {};
  if (!isRecord(raw)) return meta;
  if (typeof raw.manufacturer === 'number') {
    meta.manufacturer = raw.manufacturer;
  }
  if (typeof raw.product === 'number') meta.product = raw.product;
  if (typeof raw.serialNumber === 'number') {
    meta.serialNumber = raw.serialNumber;
  }
  if ('timeCreated' in raw) {
    meta.timeCreated =
      typeof raw.timeCreated === 'number' ? raw.timeCreated : null;
  }
  if (typeof raw.localOffsetSec === 'number') {
    meta.localOffsetSec = raw.localOffsetSec;
  }
  if (typeof raw.creator === 'string') meta.creator = raw.creator;
  if (typeof raw.hadExplicitLaps === 'boolean') {
    meta.hadExplicitLaps = raw.hadExplicitLaps;
  }
  if ('trackRawNumber' in raw) {
    meta.trackRawNumber =
      typeof raw.trackRawNumber === 'string' ? raw.trackRawNumber : null;
  }
  if (isRecord(raw.sessionRawFloats)) {
    meta.sessionRawFloats = decodeRawFloatMap(raw.sessionRawFloats);
  }
  if (isRecord(raw.activityRawFloats)) {
    meta.activityRawFloats = decodeRawFloatMap(raw.activityRawFloats);
  }
  return meta;
}

function decodeSalvageInfo(raw: unknown): SalvageInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const reasons: SalvageReason[] = [];
  if (Array.isArray(raw.reasons)) {
    for (const entry of raw.reasons) {
      if (typeof entry === 'string' && isSalvageReason(entry)) {
        reasons.push(entry);
      }
    }
  }
  return {
    reasons,
    recoveredPoints: readNumber(raw, 'recoveredPoints'),
    bytesRead: readNumber(raw, 'bytesRead'),
    totalBytes: readNumber(raw, 'totalBytes'),
  };
}

function decodeParsedActivity(
  raw: unknown,
  points: TrackPoint[],
): ParsedActivity {
  if (!isRecord(raw)) {
    throw new Error('Invalid WASM metadata: expected object.');
  }
  const formatStr = readString(raw, 'format');
  if (!isActivityFormat(formatStr)) {
    throw new Error(`Invalid WASM metadata: unknown format ${formatStr}.`);
  }

  const availableStreams: StreamKey[] = [];
  if (Array.isArray(raw.availableStreams)) {
    for (const entry of raw.availableStreams) {
      if (typeof entry === 'string' && isStreamKey(entry)) {
        availableStreams.push(entry);
      }
    }
  }

  const laps: Lap[] = [];
  if (Array.isArray(raw.laps)) {
    for (const item of raw.laps) {
      laps.push(decodeLap(item));
    }
  }

  const floatFindings: FloatFinding[] = [];
  if (Array.isArray(raw.floatFindings)) {
    for (const item of raw.floatFindings) {
      floatFindings.push(decodeFloatFinding(item));
    }
  }

  if (Array.isArray(raw.pointRawFloats)) {
    for (const pair of raw.pointRawFloats) {
      if (Array.isArray(pair) && typeof pair[0] === 'number') {
        const pt = points[pair[0]];
        if (pt !== undefined && isRecord(pair[1])) {
          pt.rawFloats = decodeRawFloatMap(pair[1]);
        }
      }
    }
  }

  const activity: ParsedActivity = {
    id: readString(raw, 'id'),
    filename: readString(raw, 'filename'),
    format: formatStr,
    fileSize: readNumber(raw, 'fileSize'),
    name: readString(raw, 'name'),
    sport: readString(raw, 'sport'),
    fitSport: readNumber(raw, 'fitSport'),
    fitSubSport: readNumber(raw, 'fitSubSport'),
    points,
    laps,
    totalCalories: readNullableNumber(raw, 'totalCalories'),
    hasGps: readBoolean(raw, 'hasGps'),
    hasTimestamps: readBoolean(raw, 'hasTimestamps'),
    hasRecordedDistance: readBoolean(raw, 'hasRecordedDistance'),
    totalDistance: readNumber(raw, 'totalDistance'),
    durationMs: readNullableNumber(raw, 'durationMs'),
    elapsedMs: readNullableNumber(raw, 'elapsedMs'),
    startTime: readNullableNumber(raw, 'startTime'),
    endTime: readNullableNumber(raw, 'endTime'),
    availableStreams,
    floatFindings,
    sourceMeta: decodeSourceMeta(raw.sourceMeta),
  };

  if (raw.salvage !== undefined) {
    const salvage = decodeSalvageInfo(raw.salvage);
    if (salvage !== undefined) {
      activity.salvage = salvage;
    }
  }

  return activity;
}

function writeBinaryInput(wasm: WasmExports, data: BinaryInput): number {
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
  const len = bytes.byteLength;
  const ptr = wasm.alloc_input(len);
  new Uint8Array(wasm.memory.buffer, ptr, len).set(bytes);
  return len;
}

function writeTextOrBinaryInput(
  wasm: WasmExports,
  data: ActivityFileInput,
): number {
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
  const firstPass = textEncoder.encodeInto(data, target);
  const read = firstPass.read;
  let written = firstPass.written;
  if (read < strLen) {
    // Non-ASCII characters present: grow buffer preserving 0..written and encode remainder.
    const maxCap = written + (strLen - read) * 3;
    ptr = wasm.alloc_input(maxCap);
    target = new Uint8Array(
      wasm.memory.buffer,
      ptr + written,
      maxCap - written,
    );
    const rest = textEncoder.encodeInto(data.slice(read), target);
    written += rest.written;
  }
  return written;
}

function runWasmParse(
  format: 0 | 1 | 2,
  data: ActivityFileInput,
  filename: string,
  id: string,
): ParsedActivity {
  const wasm = getWasm();
  const inputLen =
    format === 0
      ? writeBinaryInput(
          wasm,
          typeof data === 'string' ? textEncoder.encode(data) : data,
        )
      : writeTextOrBinaryInput(wasm, data);

  const fnBytes = textEncoder.encode(String(filename ?? ''));
  const idBytes = textEncoder.encode(String(id ?? ''));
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
  const metaText = textDecoder.decode(
    new Uint8Array(wasm.memory.buffer, metaPtr, metaLen),
  );

  if (status !== 0) {
    throw new Error(metaText);
  }

  const parsedMeta: unknown = JSON.parse(metaText);
  const ptCount = wasm.get_points_count();
  const ptPtr = wasm.get_points_ptr();
  const f64 = new Float64Array(
    wasm.memory.buffer,
    ptPtr,
    ptCount * POINT_STRIDE,
  );

  const points: TrackPoint[] = new Array<TrackPoint>(ptCount);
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

  return decodeParsedActivity(parsedMeta, points);
}

export function parseFit(
  arrayBuffer: BinaryInput,
  filename = 'activity.fit',
  id = 'fit-1',
): ParsedActivity {
  return runWasmParse(0, arrayBuffer, filename, id);
}

export function parseGpx(
  xmlData: ActivityFileInput,
  filename = 'activity.gpx',
  id = 'gpx-1',
): ParsedActivity {
  return runWasmParse(1, xmlData, filename, id);
}

export function parseTcx(
  xmlData: ActivityFileInput,
  filename = 'activity.tcx',
  id = 'tcx-1',
): ParsedActivity {
  return runWasmParse(2, xmlData, filename, id);
}
