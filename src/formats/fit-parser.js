// Official FIT binary protocol decoder (specs/fit/protocol.html & Profile.xlsx)

import {
  BASE_TYPE_INFO,
  FIT_INTEGER_FIELDS,
  MESG_NUM,
  SEMICIRCLE_TO_DEG,
  fitCrc16,
  fitTimestampToMs,
} from './fit-constants.js';
import { finalizeParsedActivity, mapFitSportToCanonical } from '../model/activity.js';

const textDecoder = new TextDecoder('utf-8');

function readFieldValue(view, offset, size, baseType, littleEndian) {
  const baseNum = baseType & 0x1f;
  const info = BASE_TYPE_INFO[baseNum];
  if (!info || size <= 0) return null;

  if (baseNum === 7) {
    // Null-terminated UTF-8 string
    const slice = new Uint8Array(view.buffer, view.byteOffset + offset, size);
    let end = slice.indexOf(0);
    if (end === -1) end = size;
    if (end === 0) return null;
    return textDecoder.decode(slice.subarray(0, end));
  }

  const elemSize = info.size;
  if (size < elemSize) return null;

  const count = Math.floor(size / elemSize);
  const readSingle = (pos) => {
    switch (baseNum) {
      case 0: // enum
      case 2: // uint8
      case 10: // uint8z
      case 13: { // byte
        const v = view.getUint8(pos);
        return v === info.invalid ? null : v;
      }
      case 1: { // sint8
        const v = view.getInt8(pos);
        return v === info.invalid ? null : v;
      }
      case 3: { // sint16
        const v = view.getInt16(pos, littleEndian);
        return v === info.invalid ? null : v;
      }
      case 4: // uint16
      case 11: { // uint16z
        const v = view.getUint16(pos, littleEndian);
        return v === info.invalid ? null : v;
      }
      case 5: { // sint32
        const v = view.getInt32(pos, littleEndian);
        return v === info.invalid ? null : v;
      }
      case 6: // uint32
      case 12: { // uint32z
        const v = view.getUint32(pos, littleEndian);
        return v === info.invalid ? null : v;
      }
      case 8: { // float32
        const raw = view.getUint32(pos, littleEndian);
        if (raw === 0xffffffff) return null;
        const v = view.getFloat32(pos, littleEndian);
        return Number.isFinite(v) ? v : null;
      }
      case 9: { // float64
        const hi = view.getUint32(pos + (littleEndian ? 4 : 0), littleEndian);
        const lo = view.getUint32(pos + (littleEndian ? 0 : 4), littleEndian);
        if (hi === 0xffffffff && lo === 0xffffffff) return null;
        const v = view.getFloat64(pos, littleEndian);
        return Number.isFinite(v) ? v : null;
      }
      case 14: { // sint64
        const v = view.getBigInt64(pos, littleEndian);
        return v === 0x7fffffffffffffffn ? null : Number(v);
      }
      case 15: { // uint64
        const v = view.getBigUint64(pos, littleEndian);
        return v === 0xffffffffffffffffn ? null : Number(v);
      }
      case 16: { // uint64z
        const v = view.getBigUint64(pos, littleEndian);
        return v === 0n ? null : Number(v);
      }
      default:
        return null;
    }
  };

  if (count === 1) {
    return readSingle(offset);
  }
  const arr = [];
  let anyValid = false;
  for (let i = 0; i < count; i++) {
    const val = readSingle(offset + i * elemSize);
    if (val != null) anyValid = true;
    arr.push(val);
  }
  return anyValid ? arr : null;
}

function mapLapTrigger(v) {
  switch (v) {
    case 1: return 'Time';
    case 2: return 'Distance';
    case 3:
    case 4:
    case 5:
    case 6: return 'Location';
    default: return 'Manual';
  }
}

/**
 * Parse a FIT binary file (supports chained FIT files, 12/14-byte headers,
 * compressed timestamps, developer fields, and nonstandard float-in-int detection).
 */
export function parseFit(arrayBuffer, filename = 'activity.fit', id = 'fit-1') {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (bytes.length < 14) {
    throw new Error(`Couldn't open ${filename}. The file is too small to be a valid FIT file.`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const points = [];
  const laps = [];
  const sessions = [];
  const fileIds = [];
  const deviceInfos = [];
  const activities = [];
  const devFieldDescriptions = new Map(); // `${devIdx}:${fieldNum}` -> desc

  // Track nonstandard float fields keyed by `${mesgNum}:${fieldNum}`
  const floatFindingMap = new Map();
  const recordFloatFinding = (scope, mesgNum, fieldNum, fieldMeta, value) => {
    const key = `${mesgNum}:${fieldNum}`;
    const existing = floatFindingMap.get(key);
    if (existing) {
      existing.count++;
    } else {
      floatFindingMap.set(key, {
        scope,
        mesgNum,
        fieldNum,
        field: fieldMeta.field,
        label: fieldMeta.label,
        sampleValue: String(Number(value.toFixed(3))),
        count: 1,
      });
    }
  };

  let offset = 0;
  let segIndex = 0;
  let timerStopped = false;
  let chainCount = 0;
  let lastTimestamp = 0;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) {
      if (chainCount > 0) break;
      throw new Error(`Couldn't open ${filename}. The file header is truncated.`);
    }

    const headerSize = bytes[offset];
    if (headerSize < 12 || offset + headerSize > bytes.length) {
      throw new Error(`Couldn't open ${filename}. The FIT header size is invalid.`);
    }

    // Check ".FIT" signature at bytes 8..11
    const sig = String.fromCharCode(
      bytes[offset + 8],
      bytes[offset + 9],
      bytes[offset + 10],
      bytes[offset + 11]
    );
    if (sig !== '.FIT') {
      throw new Error(`Couldn't open ${filename}. It does not appear to be a valid FIT file.`);
    }

    // Optional header CRC check when 14-byte header has non-zero CRC
    if (headerSize >= 14) {
      const headerCrc = view.getUint16(offset + 12, true);
      if (headerCrc !== 0) {
        const computedHeaderCrc = fitCrc16(bytes, offset, offset + 12);
        if (headerCrc !== computedHeaderCrc) {
          throw new Error(`Couldn't open ${filename}. The file header checksum does not match.`);
        }
      }
    }

    const dataSize = view.getUint32(offset + 4, true);
    const dataStart = offset + headerSize;
    const dataEnd = dataStart + dataSize;

    if (dataSize === 0 || dataEnd + 2 > bytes.length) {
      throw new Error(
        `Couldn't open ${filename}. The file ends early. Try exporting it again from your device.`
      );
    }

    // Validate 2-byte file CRC (per FIT spec: over header + data, or data only when header CRC is present;
    // CRC of header(0..11) + headerCrc(12..13) is 0, so fitCrc16(offset..dataEnd) === fitCrc16(dataStart..dataEnd) when headerCrc is valid!)
    const storedCrc = view.getUint16(dataEnd, true);
    const crcFull = fitCrc16(bytes, offset, dataEnd);
    const crcDataOnly = fitCrc16(bytes, dataStart, dataEnd);
    if (storedCrc !== crcFull && storedCrc !== crcDataOnly) {
      throw new Error(
        `Couldn't open ${filename}. The file appears damaged (checksum mismatch). Try exporting it again from your device.`
      );
    }

    const localDefs = new Map();
    let pos = dataStart;
    lastTimestamp = 0;

    while (pos < dataEnd) {
      const recordHeader = bytes[pos++];
      const isCompressedTs = (recordHeader & 0x80) !== 0;

      if (isCompressedTs) {
        const localMsgType = (recordHeader >> 5) & 0x03;
        const timeOffset = recordHeader & 0x1f;
        const def = localDefs.get(localMsgType);
        if (!def) {
          throw new Error(`Couldn't open ${filename}. The file contains an undefined FIT data record.`);
        }

        // Reconstruct compressed timestamp per FIT Protocol Section 4.1.2
        const prevLow = lastTimestamp & 0x1f;
        if (timeOffset >= prevLow) {
          lastTimestamp = ((lastTimestamp & 0xffffffe0) + timeOffset) >>> 0;
        } else {
          lastTimestamp = ((lastTimestamp & 0xffffffe0) + timeOffset + 0x20) >>> 0;
        }

        if (pos + def.totalSize > dataEnd) {
          throw new Error(`Couldn't open ${filename}. The file ends early inside a data record.`);
        }

        decodeDataMessage(def, pos, lastTimestamp);
        pos += def.totalSize;
        continue;
      }

      const isDefinition = (recordHeader & 0x40) !== 0;
      const hasDevData = (recordHeader & 0x20) !== 0;
      const localMsgType = recordHeader & 0x0f;

      if (isDefinition) {
        if (pos + 5 > dataEnd) {
          throw new Error(`Couldn't open ${filename}. The file ends early inside a definition record.`);
        }
        pos++; // reserved byte
        const arch = bytes[pos++];
        const littleEndian = arch === 0;
        const globalMsgNum = view.getUint16(pos, littleEndian);
        pos += 2;
        const numFields = bytes[pos++];

        if (pos + numFields * 3 > dataEnd) {
          throw new Error(`Couldn't open ${filename}. The file ends early inside field definitions.`);
        }

        const fields = [];
        let totalSize = 0;
        for (let i = 0; i < numFields; i++) {
          const num = bytes[pos++];
          const size = bytes[pos++];
          const baseType = bytes[pos++];
          fields.push({ num, size, baseType, offset: totalSize });
          totalSize += size;
        }

        const devFields = [];
        if (hasDevData) {
          if (pos + 1 > dataEnd) {
            throw new Error(`Couldn't open ${filename}. Truncated developer field definitions.`);
          }
          const numDevFields = bytes[pos++];
          if (pos + numDevFields * 3 > dataEnd) {
            throw new Error(`Couldn't open ${filename}. Truncated developer field definitions.`);
          }
          for (let i = 0; i < numDevFields; i++) {
            const num = bytes[pos++];
            const size = bytes[pos++];
            const devDataIndex = bytes[pos++];
            devFields.push({ num, size, devDataIndex, offset: totalSize });
            totalSize += size;
          }
        }

        localDefs.set(localMsgType, {
          globalMsgNum,
          littleEndian,
          fields,
          devFields,
          totalSize,
        });
      } else {
        // Normal Data Message
        const def = localDefs.get(localMsgType);
        if (!def) {
          throw new Error(`Couldn't open ${filename}. The file contains an undefined FIT data record.`);
        }
        if (pos + def.totalSize > dataEnd) {
          throw new Error(`Couldn't open ${filename}. The file ends early inside a data record.`);
        }
        decodeDataMessage(def, pos, null);
        pos += def.totalSize;
      }
    }

    offset = dataEnd + 2;
    chainCount++;
  }

  function decodeDataMessage(def, msgStart, compressedTs) {
    const g = def.globalMsgNum;
    const raw = Object.create(null);
    const rawFloatFields = Object.create(null);
    const intCheckMap = FIT_INTEGER_FIELDS[g] || null;

    for (let i = 0; i < def.fields.length; i++) {
      const f = def.fields[i];
      const val = readFieldValue(view, msgStart + f.offset, f.size, f.baseType, def.littleEndian);
      if (val != null) {
        raw[f.num] = val;
        // Detect nonstandard float baseType (float32 = 8, float64 = 9) on integer fields
        const baseNum = f.baseType & 0x1f;
        if (intCheckMap && intCheckMap[f.num] && (baseNum === 8 || baseNum === 9) && typeof val === 'number') {
          const scope =
            g === MESG_NUM.RECORD ? 'trackpoint' :
            g === MESG_NUM.LAP ? 'lap' :
            g === MESG_NUM.SESSION ? 'session' : 'activity';
          recordFloatFinding(scope, g, f.num, intCheckMap[f.num], val);
          rawFloatFields[intCheckMap[f.num].field] = val;
        }
      }
    }

    // Check developer fields (some override native fields via native_mesg_num/native_field_num)
    for (let i = 0; i < def.devFields.length; i++) {
      const df = def.devFields[i];
      const desc = devFieldDescriptions.get(`${df.devDataIndex}:${df.num}`);
      if (desc && desc.baseType != null) {
        const val = readFieldValue(view, msgStart + df.offset, df.size, desc.baseType, def.littleEndian);
        if (val != null && desc.nativeMesgNum === g && desc.nativeFieldNum != null) {
          if (raw[desc.nativeFieldNum] == null) {
            raw[desc.nativeFieldNum] = val;
          }
          const baseNum = desc.baseType & 0x1f;
          if (intCheckMap && intCheckMap[desc.nativeFieldNum] && (baseNum === 8 || baseNum === 9) && typeof val === 'number') {
            const scope =
              g === MESG_NUM.RECORD ? 'trackpoint' :
              g === MESG_NUM.LAP ? 'lap' :
              g === MESG_NUM.SESSION ? 'session' : 'activity';
            recordFloatFinding(scope, g, desc.nativeFieldNum, intCheckMap[desc.nativeFieldNum], val);
            rawFloatFields[intCheckMap[desc.nativeFieldNum].field] = val;
          }
        }
      }
    }

    // Update lastTimestamp reference from field 253
    if (raw[253] != null && typeof raw[253] === 'number') {
      lastTimestamp = raw[253];
    }
    const tsVal = compressedTs != null ? compressedTs : raw[253];

    if (g === MESG_NUM.FIELD_DESCRIPTION) {
      const devIdx = raw[0];
      const fieldDefNum = raw[1];
      if (devIdx != null && fieldDefNum != null) {
        devFieldDescriptions.set(`${devIdx}:${fieldDefNum}`, {
          baseType: raw[2],
          fieldName: raw[3],
          units: raw[8],
          nativeMesgNum: raw[14],
          nativeFieldNum: raw[15],
        });
      }
      return;
    }

    if (g === MESG_NUM.FILE_ID) {
      fileIds.push({
        type: raw[0],
        manufacturer: raw[1],
        product: raw[2],
        serialNumber: raw[3],
        timeCreated: fitTimestampToMs(raw[4]),
        productName: raw[8],
      });
      return;
    }

    if (g === MESG_NUM.DEVICE_INFO) {
      deviceInfos.push({
        deviceIndex: raw[0],
        manufacturer: raw[2],
        serialNumber: raw[3],
        product: raw[4],
        productName: raw[27],
      });
      return;
    }

    if (g === MESG_NUM.EVENT) {
      // event=0 (timer): event_type=1 (stop) or 4 (stop_all) vs 0 (start)
      if (raw[0] === 0) {
        if (raw[1] === 1 || raw[1] === 4) {
          timerStopped = true;
        } else if (raw[1] === 0 && timerStopped && points.length > 0) {
          segIndex++;
          timerStopped = false;
        }
      }
      return;
    }

    if (g === MESG_NUM.RECORD) {
      const time = fitTimestampToMs(tsVal);
      const lat = raw[0] != null ? raw[0] * SEMICIRCLE_TO_DEG : null;
      const lon = raw[1] != null ? raw[1] * SEMICIRCLE_TO_DEG : null;

      // Prefer enhanced_altitude (field 78) over legacy altitude (field 2)
      let ele = null;
      if (raw[78] != null) ele = raw[78] / 5 - 500;
      else if (raw[2] != null) ele = raw[2] / 5 - 500;

      // Prefer enhanced_speed (field 73) over legacy speed (field 6)
      let speed = null;
      if (raw[73] != null) speed = raw[73] / 1000;
      else if (raw[6] != null) speed = raw[6] / 1000;

      const dist = raw[5] != null ? raw[5] / 100 : null;
      const hr = raw[3] != null ? raw[3] : null;
      const cad = raw[4] != null ? raw[4] : null;
      const power = raw[7] != null ? raw[7] : null;
      const temp = raw[13] != null ? raw[13] : null;

      // Ignore completely empty record
      if (
        time == null &&
        lat == null &&
        lon == null &&
        ele == null &&
        dist == null &&
        hr == null &&
        cad == null &&
        power == null
      ) {
        return;
      }

      const pt = {
        time,
        lat,
        lon,
        ele,
        dist,
        hr,
        cad,
        power,
        speed,
        temp,
        segIndex,
      };
      if (Object.keys(rawFloatFields).length > 0) {
        pt.rawFloats = rawFloatFields;
      }
      points.push(pt);
      return;
    }

    if (g === MESG_NUM.LAP) {
      const lapStart = fitTimestampToMs(raw[2]);
      const lapEnd = fitTimestampToMs(tsVal);
      const totalElapsedTime = raw[7] != null ? raw[7] / 1000 : null;
      const totalTimerTime = raw[8] != null ? raw[8] / 1000 : null;
      const totalDistance = raw[9] != null ? raw[9] / 100 : null;
      const maxSpeed =
        raw[111] != null ? raw[111] / 1000 : raw[14] != null ? raw[14] / 1000 : null;

      const lap = {
        startTime: lapStart,
        endTime:
          lapEnd ??
          (lapStart != null && totalElapsedTime != null
            ? lapStart + Math.round(totalElapsedTime * 1000)
            : null),
        totalElapsedTime,
        totalTimerTime,
        totalDistance,
        calories: raw[11] != null ? raw[11] : null,
        avgHr: raw[15] != null ? raw[15] : null,
        maxHr: raw[16] != null ? raw[16] : null,
        avgCad: raw[17] != null ? raw[17] : null,
        maxCad: raw[18] != null ? raw[18] : null,
        avgPower: raw[19] != null ? raw[19] : null,
        maxPower: raw[20] != null ? raw[20] : null,
        maxSpeed,
        intensity: raw[23] === 1 ? 'Resting' : 'Active',
        trigger: mapLapTrigger(raw[24]),
      };
      if (Object.keys(rawFloatFields).length > 0) {
        lap.rawFloats = rawFloatFields;
      }
      laps.push(lap);
      return;
    }

    if (g === MESG_NUM.SESSION) {
      sessions.push({
        startTime: fitTimestampToMs(raw[2]),
        timestamp: fitTimestampToMs(tsVal),
        sport: raw[5] ?? 0,
        subSport: raw[6] ?? 0,
        totalElapsedTime: raw[7] != null ? raw[7] / 1000 : null,
        totalTimerTime: raw[8] != null ? raw[8] / 1000 : null,
        totalDistance: raw[9] != null ? raw[9] / 100 : null,
        totalCalories: raw[11] != null ? raw[11] : null,
        numLaps: raw[26] != null ? raw[26] : null,
        rawFloats: Object.keys(rawFloatFields).length > 0 ? rawFloatFields : undefined,
      });
      return;
    }

    if (g === MESG_NUM.ACTIVITY) {
      const ts = raw[253];
      const localTs = raw[5];
      activities.push({
        timestamp: fitTimestampToMs(ts),
        totalTimerTime: raw[0] != null ? raw[0] / 1000 : null,
        numSessions: raw[1] ?? null,
        localOffsetSec:
          ts != null && localTs != null && ts !== 0xffffffff && localTs !== 0xffffffff
            ? localTs - ts
            : 0,
        rawFloats: Object.keys(rawFloatFields).length > 0 ? rawFloatFields : undefined,
      });
    }
  }

  // Validate that this is an activity file (type 4) if file_id was present
  const primaryFileId = fileIds[0];
  if (primaryFileId && primaryFileId.type != null && primaryFileId.type !== 4) {
    throw new Error(
      `Couldn't open ${filename}. This FIT file is not an activity recording (file type ${primaryFileId.type}).`
    );
  }

  if (points.length === 0 && laps.length === 0 && sessions.length === 0) {
    throw new Error(`Couldn't open ${filename}. No activity trackpoints were found in this FIT file.`);
  }

  const primarySession = sessions[0] || {};
  const primaryActivity = activities[0] || {};
  const fitSport = primarySession.sport ?? 0;
  const fitSubSport = primarySession.subSport ?? 0;

  let totalCalories = null;
  if (sessions.length > 0) {
    const sumCal = sessions.reduce((acc, s) => acc + (s.totalCalories || 0), 0);
    if (sumCal > 0) totalCalories = sumCal;
  }

  let sessionTimerMs = null;
  if (sessions.length > 0) {
    const sumTimer = sessions.reduce((acc, s) => acc + (s.totalTimerTime || 0), 0);
    if (sumTimer > 0) sessionTimerMs = Math.round(sumTimer * 1000);
  } else if (primaryActivity.totalTimerTime != null && primaryActivity.totalTimerTime > 0) {
    sessionTimerMs = Math.round(primaryActivity.totalTimerTime * 1000);
  }

  const creatorDevice = deviceInfos.find((d) => d.deviceIndex === 0) || deviceInfos[0];

  return finalizeParsedActivity({
    id,
    filename,
    format: 'FIT',
    fileSize: bytes.length,
    sport: mapFitSportToCanonical(fitSport),
    fitSport,
    fitSubSport,
    points,
    laps,
    totalCalories,
    sessionTimerMs,
    floatFindings: Array.from(floatFindingMap.values()),
    sourceMeta: {
      manufacturer: primaryFileId?.manufacturer ?? creatorDevice?.manufacturer,
      product: primaryFileId?.product ?? creatorDevice?.product,
      serialNumber: primaryFileId?.serialNumber ?? creatorDevice?.serialNumber,
      timeCreated: primaryFileId?.timeCreated ?? null,
      localOffsetSec: primaryActivity.localOffsetSec ?? 0,
      hadExplicitLaps: laps.length > 0,
      sessionRawFloats: primarySession.rawFloats,
      activityRawFloats: primaryActivity.rawFloats,
    },
  });
}
