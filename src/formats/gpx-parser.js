// GPX 1.0 & 1.1 XML parser (specs/gpx/gpx-1.1.xsd, TrackPointExtensionv1/v2.xsd)

import {
  childElements,
  childText,
  findDescendants,
  firstChild,
  parseXmlRoot,
} from './xml-util.js';
import {
  finalizeParsedActivity,
  isNonStandardFloatText,
  mapCanonicalSportToFit,
} from '../model/activity.js';

function parseFinite(str) {
  if (str == null || str === '') return null;
  const n = Number(str);
  return Number.isFinite(n) ? n : null;
}

function parseIsoTime(str) {
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : null;
}

function inferSport(typeStr) {
  const s = String(typeStr || '').toLowerCase();
  if (s.includes('run') || s === '9') return 'Running';
  if (s.includes('cycl') || s.includes('bik') || s.includes('rid') || s === '1') return 'Cycling';
  return 'Other';
}

export function parseGpx(xmlText, filename = 'activity.gpx', id = 'gpx-1') {
  let root;
  try {
    root = parseXmlRoot(xmlText);
  } catch (err) {
    throw new Error(`Couldn't open ${filename}. ${err.message}`);
  }

  if (root.localName !== 'gpx') {
    throw new Error(`Couldn't open ${filename}. Expected a GPX file (<gpx> root element).`);
  }

  const floatFindingMap = new Map();
  const addFloatFinding = (scope, field, label, sampleValue) => {
    const key = `${scope}:${field}`;
    const existing = floatFindingMap.get(key);
    if (existing) {
      existing.count++;
    } else {
      floatFindingMap.set(key, {
        scope,
        field,
        label,
        sampleValue: String(sampleValue).trim(),
        count: 1,
      });
    }
  };

  const metadata = firstChild(root, 'metadata');
  let activityName = metadata ? childText(metadata, 'name') : null;
  let sport = 'Other';
  const points = [];
  let segIndex = 0;

  const trks = childElements(root, 'trk');
  let trackRawNumber = null;

  for (const trk of trks) {
    if (!activityName) {
      const tn = childText(trk, 'name');
      if (tn) activityName = tn;
    }
    const trkType = childText(trk, 'type');
    if (trkType && sport === 'Other') {
      sport = inferSport(trkType);
    }

    // Check <number> (xsd:nonNegativeInteger)
    const numText = childText(trk, 'number');
    if (numText != null && isNonStandardFloatText(numText)) {
      addFloatFinding('track', 'number', 'track number', numText);
      trackRawNumber = numText;
    }

    const trksegs = childElements(trk, 'trkseg');
    for (const seg of trksegs) {
      const trkpts = childElements(seg, 'trkpt');
      let addedInSeg = 0;
      for (const ptEl of trkpts) {
        const lat = parseFinite(ptEl.getAttribute('lat'));
        const lon = parseFinite(ptEl.getAttribute('lon'));
        const ele = parseFinite(childText(ptEl, 'ele'));
        const time = parseIsoTime(childText(ptEl, 'time'));

        const rawFloats = {};

        // Check integer fields on wptType: sat (xsd:nonNegativeInteger), dgpsid (xsd:integer)
        const satText = childText(ptEl, 'sat');
        if (satText != null && isNonStandardFloatText(satText)) {
          addFloatFinding('trackpoint', 'sat', 'satellite count', satText);
          rawFloats.sat = satText;
        }
        const dgpsText = childText(ptEl, 'dgpsid');
        if (dgpsText != null && isNonStandardFloatText(dgpsText)) {
          addFloatFinding('trackpoint', 'dgpsid', 'DGPS station ID', dgpsText);
          rawFloats.dgpsid = dgpsText;
        }

        let hr = null;
        let cad = null;
        let power = null;
        let speed = null;
        let temp = null;

        const extEl = firstChild(ptEl, 'extensions');
        if (extEl) {
          // Garmin TrackPointExtension v1/v2 or direct extension tags
          const hrEls = findDescendants(extEl, 'hr');
          if (hrEls.length > 0) {
            const hrText = hrEls[0].textContent.trim();
            hr = parseFinite(hrText);
            if (hr != null && isNonStandardFloatText(hrText)) {
              addFloatFinding('trackpoint', 'hr', 'heart rate', hrText);
              rawFloats.hr = hrText;
            }
          }

          const cadEls = findDescendants(extEl, 'cad');
          const cadAlt = cadEls.length > 0 ? cadEls : findDescendants(extEl, 'cadence');
          if (cadAlt.length > 0) {
            const cadText = cadAlt[0].textContent.trim();
            cad = parseFinite(cadText);
            if (cad != null && isNonStandardFloatText(cadText)) {
              addFloatFinding('trackpoint', 'cad', 'cadence', cadText);
              rawFloats.cad = cadText;
            }
          }

          const pwrEls = findDescendants(extEl, 'power');
          const pwrAlt = pwrEls.length > 0 ? pwrEls : findDescendants(extEl, 'PowerInWatts');
          const pwrAlt2 = pwrAlt.length > 0 ? pwrAlt : findDescendants(extEl, 'watts');
          if (pwrAlt2.length > 0) {
            const pwrText = pwrAlt2[0].textContent.trim();
            power = parseFinite(pwrText);
            if (power != null && isNonStandardFloatText(pwrText)) {
              addFloatFinding('trackpoint', 'power', 'power', pwrText);
              rawFloats.power = pwrText;
            }
          }

          const spdEls = findDescendants(extEl, 'speed');
          if (spdEls.length > 0) {
            speed = parseFinite(spdEls[0].textContent.trim());
          }

          const tempEls = findDescendants(extEl, 'atemp');
          if (tempEls.length > 0) {
            temp = parseFinite(tempEls[0].textContent.trim());
          }
        }

        // Treat (0, 0) only as valid GPS if other points exist nearby; otherwise store as parsed
        const pt = {
          time,
          lat,
          lon,
          ele,
          dist: null,
          hr,
          cad,
          power,
          speed,
          temp,
          segIndex,
        };
        if (Object.keys(rawFloats).length > 0) {
          pt.rawFloats = rawFloats;
        }
        points.push(pt);
        addedInSeg++;
      }
      if (addedInSeg > 0) {
        segIndex++;
      }
    }
  }

  // Fallback: support GPX files with <rte>/<rtept> if no <trkpt> exist
  if (points.length === 0) {
    const rtes = childElements(root, 'rte');
    for (const rte of rtes) {
      if (!activityName) {
        const rn = childText(rte, 'name');
        if (rn) activityName = rn;
      }
      const numText = childText(rte, 'number');
      if (numText != null && isNonStandardFloatText(numText)) {
        addFloatFinding('track', 'number', 'route number', numText);
        trackRawNumber = numText;
      }
      const rtepts = childElements(rte, 'rtept');
      for (const ptEl of rtepts) {
        const lat = parseFinite(ptEl.getAttribute('lat'));
        const lon = parseFinite(ptEl.getAttribute('lon'));
        const ele = parseFinite(childText(ptEl, 'ele'));
        const time = parseIsoTime(childText(ptEl, 'time'));
        points.push({
          time,
          lat,
          lon,
          ele,
          dist: null,
          hr: null,
          cad: null,
          power: null,
          speed: null,
          temp: null,
          segIndex,
        });
      }
      if (rtepts.length > 0) segIndex++;
    }
  }

  if (points.length === 0) {
    throw new Error(`Couldn't open ${filename}. No trackpoints were found in this GPX file.`);
  }

  return finalizeParsedActivity({
    id,
    filename,
    format: 'GPX',
    fileSize: new TextEncoder().encode(xmlText).length,
    name: activityName,
    sport,
    fitSport: mapCanonicalSportToFit(sport),
    fitSubSport: 0,
    points,
    laps: [],
    totalCalories: null,
    floatFindings: Array.from(floatFindingMap.values()),
    sourceMeta: {
      creator: root.getAttribute('creator') || undefined,
      hadExplicitLaps: false,
      trackRawNumber,
    },
  });
}
