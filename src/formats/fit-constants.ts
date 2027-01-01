// Official FIT Protocol constants derived from specs/fit/protocol.html and specs/fit/sdk/Profile.xlsx

// FIT epoch: 1989-12-31T00:00:00Z in Unix seconds
export const FIT_EPOCH_SEC = 631065600;

// Semicircle conversion: semicircles = degrees * (2^31 / 180)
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

// Official FIT CRC-16 lookup table from specs/fit/protocol.html
const CRC_TABLE: readonly number[] = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001,
  0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

/**
 * Compute FIT 16-bit CRC over bytes[start..end).
 */
export function fitCrc16(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): number {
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

export function msToFitTimestamp(ms: number | null): number {
  if (ms === null || !Number.isFinite(ms)) return 0xffffffff;
  const sec = Math.round(ms / 1000) - FIT_EPOCH_SEC;
  if (sec < 0) return 0;
  return sec >>> 0;
}
