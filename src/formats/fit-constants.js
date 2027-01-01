// Official FIT Protocol constants derived from specs/fit/protocol.html and specs/fit/sdk/Profile.xlsx

// FIT epoch: 1989-12-31T00:00:00Z in Unix seconds
export const FIT_EPOCH_SEC = 631065600;
export const FIT_EPOCH_MS = FIT_EPOCH_SEC * 1000;

// Semicircle conversion: degrees = semicircles * (180 / 2^31)
export const SEMICIRCLE_TO_DEG = 180 / 2147483648;
export const DEG_TO_SEMICIRCLE = 2147483648 / 180;

// Global Message Numbers (mesg_num)
export const MESG_NUM = {
  FILE_ID: 0,
  SESSION: 18,
  LAP: 19,
  RECORD: 20,
  EVENT: 21,
  DEVICE_INFO: 23,
  ACTIVITY: 34,
  HR: 132,
  FIELD_DESCRIPTION: 206,
  DEVELOPER_DATA_ID: 207,
};

// FIT Base Types (Table 7 of FIT Protocol)
export const BASE_TYPE = {
  ENUM: 0x00,
  SINT8: 0x01,
  UINT8: 0x02,
  SINT16: 0x83,
  UINT16: 0x84,
  SINT32: 0x85,
  UINT32: 0x86,
  STRING: 0x07,
  FLOAT32: 0x88,
  FLOAT64: 0x89,
  UINT8Z: 0x0a,
  UINT16Z: 0x8b,
  UINT32Z: 0x8c,
  BYTE: 0x0d,
  SINT64: 0x8e,
  UINT64: 0x8f,
  UINT64Z: 0x90,
};

// Base type metadata keyed by base type number (bits 0..4)
export const BASE_TYPE_INFO = {
  0: { name: 'enum', size: 1, invalid: 0xff },
  1: { name: 'sint8', size: 1, invalid: 0x7f },
  2: { name: 'uint8', size: 1, invalid: 0xff },
  3: { name: 'sint16', size: 2, invalid: 0x7fff },
  4: { name: 'uint16', size: 2, invalid: 0xffff },
  5: { name: 'sint32', size: 4, invalid: 0x7fffffff },
  6: { name: 'uint32', size: 4, invalid: 0xffffffff },
  7: { name: 'string', size: 1, invalid: 0x00 },
  8: { name: 'float32', size: 4, invalid: 0xffffffff },
  9: { name: 'float64', size: 8, invalid: null },
  10: { name: 'uint8z', size: 1, invalid: 0x00 },
  11: { name: 'uint16z', size: 2, invalid: 0x0000 },
  12: { name: 'uint32z', size: 4, invalid: 0x00000000 },
  13: { name: 'byte', size: 1, invalid: 0xff },
  14: { name: 'sint64', size: 8, invalid: null },
  15: { name: 'uint64', size: 8, invalid: null },
  16: { name: 'uint64z', size: 8, invalid: null },
};

// Integer-expected FIT fields per message (for detecting nonstandard float encoding)
export const FIT_INTEGER_FIELDS = {
  [MESG_NUM.RECORD]: {
    3: { field: 'hr', label: 'heart rate' },
    4: { field: 'cad', label: 'cadence' },
    7: { field: 'power', label: 'power' },
    33: { field: 'calories', label: 'calories' },
  },
  [MESG_NUM.LAP]: {
    11: { field: 'calories', label: 'lap calories' },
    15: { field: 'avgHr', label: 'average heart rate' },
    16: { field: 'maxHr', label: 'maximum heart rate' },
    17: { field: 'avgCad', label: 'average cadence' },
    18: { field: 'maxCad', label: 'maximum cadence' },
    19: { field: 'avgPower', label: 'average power' },
    20: { field: 'maxPower', label: 'maximum power' },
    21: { field: 'totalAscent', label: 'total ascent' },
    22: { field: 'totalDescent', label: 'total descent' },
    254: { field: 'messageIndex', label: 'lap index' },
  },
  [MESG_NUM.SESSION]: {
    11: { field: 'calories', label: 'total calories' },
    16: { field: 'avgHr', label: 'average heart rate' },
    17: { field: 'maxHr', label: 'maximum heart rate' },
    18: { field: 'avgCad', label: 'average cadence' },
    19: { field: 'maxCad', label: 'maximum cadence' },
    20: { field: 'avgPower', label: 'average power' },
    21: { field: 'maxPower', label: 'maximum power' },
    22: { field: 'totalAscent', label: 'total ascent' },
    23: { field: 'totalDescent', label: 'total descent' },
    25: { field: 'firstLapIndex', label: 'first lap index' },
    26: { field: 'numLaps', label: 'lap count' },
  },
  [MESG_NUM.ACTIVITY]: {
    1: { field: 'numSessions', label: 'session count' },
  },
};

// Official FIT CRC-16 lookup table from specs/fit/protocol.html
const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

/**
 * Compute FIT 16-bit CRC over bytes[start..end).
 */
export function fitCrc16(bytes, start = 0, end = bytes.length) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = bytes[i];
    let tmp = CRC_TABLE[crc & 0xf];
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[byte & 0xf];

    tmp = CRC_TABLE[crc & 0xf];
    crc = (crc >> 4) & 0x0fff;
    crc = crc ^ tmp ^ CRC_TABLE[(byte >> 4) & 0xf];
  }
  return crc & 0xffff;
}

export function fitTimestampToMs(ts) {
  if (ts == null || ts === 0xffffffff || ts === 0) return null;
  // FIT timestamps < 0x10000000 are relative system timestamps, not UTC date_time
  if (ts < 0x10000000) return null;
  return (ts + FIT_EPOCH_SEC) * 1000;
}

export function msToFitTimestamp(ms) {
  if (ms == null || !Number.isFinite(ms)) return 0xffffffff;
  const sec = Math.round(ms / 1000) - FIT_EPOCH_SEC;
  if (sec < 0) return 0;
  return sec >>> 0;
}
