// TCX v2 XML parser (specs/tcx/TrainingCenterDatabasev2.xsd, ActivityExtensionv1/v2.xsd)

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

function mapTcxSport(attr) {
  const s = String(attr || '').toLowerCase();
  if (s === 'running') return 'Running';
  if (s === 'biking') return 'Cycling';
  return 'Other';
}

export function parseTcx(xmlText, filename = 'activity.tcx', id = 'tcx-1') {
  let root;
  try {
    root = parseXmlRoot(xmlText);
  } catch (err) {
    throw new Error(`Couldn't open ${filename}. ${err.message}`);
  }

  if (root.localName !== 'TrainingCenterDatabase') {
    throw new Error(
      `Couldn't open ${filename}. Expected a TCX file (<TrainingCenterDatabase> root element).`
    );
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

  // Find Activity elements (including inside MultiSportSession if present)
  const activities = findDescendants(root, 'Activity');
  if (activities.length === 0) {
    throw new Error(`Couldn't open ${filename}. No activities were found in this TCX file.`);
  }

  const primaryAct = activities[0];
  const sport = mapTcxSport(primaryAct.getAttribute('Sport'));
  const notes = childText(primaryAct, 'Notes');
  const creatorEl = firstChild(primaryAct, 'Creator');
  const creator = creatorEl ? childText(creatorEl, 'Name') : undefined;

  const points = [];
  const laps = [];
  let segIndex = 0;

  for (const act of activities) {
    const lapEls = childElements(act, 'Lap');
    for (const lapEl of lapEls) {
      const lapRawFloats = {};

      const lapStart = parseIsoTime(lapEl.getAttribute('StartTime'));
      const totalTimeSeconds = parseFinite(childText(lapEl, 'TotalTimeSeconds'));
      const distanceMeters = parseFinite(childText(lapEl, 'DistanceMeters'));
      const maxSpeed = parseFinite(childText(lapEl, 'MaximumSpeed'));

      // Calories (xsd:unsignedShort)
      const calText = childText(lapEl, 'Calories');
      const calories = parseFinite(calText);
      if (calories != null && isNonStandardFloatText(calText)) {
        addFloatFinding('lap', 'calories', 'lap calories', calText);
        lapRawFloats.calories = calText;
      }

      // AverageHeartRateBpm/Value & MaximumHeartRateBpm/Value (positiveByte)
      const avgHrEl = firstChild(lapEl, 'AverageHeartRateBpm');
      const avgHrText = avgHrEl ? childText(avgHrEl, 'Value') : null;
      const avgHr = parseFinite(avgHrText);
      if (avgHr != null && isNonStandardFloatText(avgHrText)) {
        addFloatFinding('lap', 'avgHr', 'average heart rate', avgHrText);
        lapRawFloats.avgHr = avgHrText;
      }

      const maxHrEl = firstChild(lapEl, 'MaximumHeartRateBpm');
      const maxHrText = maxHrEl ? childText(maxHrEl, 'Value') : null;
      const maxHr = parseFinite(maxHrText);
      if (maxHr != null && isNonStandardFloatText(maxHrText)) {
        addFloatFinding('lap', 'maxHr', 'maximum heart rate', maxHrText);
        lapRawFloats.maxHr = maxHrText;
      }

      // Cadence (CadenceValue_t = unsignedByte <= 254)
      const lapCadText = childText(lapEl, 'Cadence');
      let avgCad = parseFinite(lapCadText);
      if (avgCad != null && isNonStandardFloatText(lapCadText)) {
        addFloatFinding('lap', 'avgCad', 'lap cadence', lapCadText);
        lapRawFloats.avgCad = lapCadText;
      }

      let maxCad = null;
      let avgPower = null;
      let maxPower = null;

      // Lap Extensions (LX: AvgWatts, MaxWatts, MaxBikeCadence, AvgRunCadence, MaxRunCadence, Steps)
      const lapExt = firstChild(lapEl, 'Extensions');
      if (lapExt) {
        const avgWattsEls = findDescendants(lapExt, 'AvgWatts');
        if (avgWattsEls.length > 0) {
          const t = avgWattsEls[0].textContent.trim();
          avgPower = parseFinite(t);
          if (avgPower != null && isNonStandardFloatText(t)) {
            addFloatFinding('lap', 'avgPower', 'average power', t);
            lapRawFloats.avgPower = t;
          }
        }
        const maxWattsEls = findDescendants(lapExt, 'MaxWatts');
        if (maxWattsEls.length > 0) {
          const t = maxWattsEls[0].textContent.trim();
          maxPower = parseFinite(t);
          if (maxPower != null && isNonStandardFloatText(t)) {
            addFloatFinding('lap', 'maxPower', 'maximum power', t);
            lapRawFloats.maxPower = t;
          }
        }
        const avgRunCadEls = findDescendants(lapExt, 'AvgRunCadence');
        if (avgRunCadEls.length > 0 && avgCad == null) {
          const t = avgRunCadEls[0].textContent.trim();
          avgCad = parseFinite(t);
          if (avgCad != null && isNonStandardFloatText(t)) {
            addFloatFinding('lap', 'avgCad', 'lap cadence', t);
            lapRawFloats.avgCad = t;
          }
        }
        const maxCadEls = findDescendants(lapExt, 'MaxBikeCadence');
        const maxCadAlt = maxCadEls.length > 0 ? maxCadEls : findDescendants(lapExt, 'MaxRunCadence');
        if (maxCadAlt.length > 0) {
          const t = maxCadAlt[0].textContent.trim();
          maxCad = parseFinite(t);
          if (maxCad != null && isNonStandardFloatText(t)) {
            addFloatFinding('lap', 'maxCad', 'maximum cadence', t);
            lapRawFloats.maxCad = t;
          }
        }
        const stepsEls = findDescendants(lapExt, 'Steps');
        if (stepsEls.length > 0) {
          const t = stepsEls[0].textContent.trim();
          if (parseFinite(t) != null && isNonStandardFloatText(t)) {
            addFloatFinding('lap', 'steps', 'step count', t);
            lapRawFloats.steps = t;
          }
        }
      }

      const intensityRaw = childText(lapEl, 'Intensity');
      const intensity = intensityRaw === 'Resting' ? 'Resting' : 'Active';
      const triggerRaw = childText(lapEl, 'TriggerMethod');
      const validTriggers = ['Manual', 'Distance', 'Location', 'Time', 'HeartRate'];
      const trigger = validTriggers.includes(triggerRaw) ? triggerRaw : 'Manual';

      let lapEndTime =
        lapStart != null && totalTimeSeconds != null
          ? lapStart + Math.round(totalTimeSeconds * 1000)
          : null;

      const trackEls = childElements(lapEl, 'Track');
      for (const trackEl of trackEls) {
        const tpEls = childElements(trackEl, 'Trackpoint');
        let addedInTrack = 0;
        for (const tpEl of tpEls) {
          const rawFloats = {};
          const time = parseIsoTime(childText(tpEl, 'Time'));
          if (time != null && (lapEndTime == null || time > lapEndTime)) {
            lapEndTime = time;
          }

          let lat = null;
          let lon = null;
          const posEl = firstChild(tpEl, 'Position');
          if (posEl) {
            lat = parseFinite(childText(posEl, 'LatitudeDegrees'));
            lon = parseFinite(childText(posEl, 'LongitudeDegrees'));
          }

          const ele = parseFinite(childText(tpEl, 'AltitudeMeters'));
          const dist = parseFinite(childText(tpEl, 'DistanceMeters'));

          let hr = null;
          const hrEl = firstChild(tpEl, 'HeartRateBpm');
          if (hrEl) {
            const hrText = childText(hrEl, 'Value');
            hr = parseFinite(hrText);
            if (hr != null && isNonStandardFloatText(hrText)) {
              addFloatFinding('trackpoint', 'hr', 'heart rate', hrText);
              rawFloats.hr = hrText;
            }
          }

          let cad = null;
          const cadText = childText(tpEl, 'Cadence');
          if (cadText != null) {
            cad = parseFinite(cadText);
            if (cad != null && isNonStandardFloatText(cadText)) {
              addFloatFinding('trackpoint', 'cad', 'cadence', cadText);
              rawFloats.cad = cadText;
            }
          }

          let speed = null;
          let power = null;
          const extEl = firstChild(tpEl, 'Extensions');
          if (extEl) {
            const spdEls = findDescendants(extEl, 'Speed');
            if (spdEls.length > 0) {
              speed = parseFinite(spdEls[0].textContent.trim());
            }
            const runCadEls = findDescendants(extEl, 'RunCadence');
            if (runCadEls.length > 0 && cad == null) {
              const t = runCadEls[0].textContent.trim();
              cad = parseFinite(t);
              if (cad != null && isNonStandardFloatText(t)) {
                addFloatFinding('trackpoint', 'cad', 'cadence', t);
                rawFloats.cad = t;
              }
            }
            const wattsEls = findDescendants(extEl, 'Watts');
            if (wattsEls.length > 0) {
              const t = wattsEls[0].textContent.trim();
              power = parseFinite(t);
              if (power != null && isNonStandardFloatText(t)) {
                addFloatFinding('trackpoint', 'power', 'power', t);
                rawFloats.power = t;
              }
            }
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
            temp: null,
            segIndex,
          };
          if (Object.keys(rawFloats).length > 0) {
            pt.rawFloats = rawFloats;
          }
          points.push(pt);
          addedInTrack++;
        }
        if (addedInTrack > 0) {
          segIndex++;
        }
      }

      const lap = {
        startTime: lapStart,
        endTime: lapEndTime,
        totalElapsedTime: totalTimeSeconds,
        totalTimerTime: totalTimeSeconds,
        totalDistance: distanceMeters,
        calories,
        avgHr,
        maxHr,
        avgCad,
        maxCad,
        avgPower,
        maxPower,
        maxSpeed,
        intensity,
        trigger,
      };
      if (Object.keys(lapRawFloats).length > 0) {
        lap.rawFloats = lapRawFloats;
      }
      laps.push(lap);
    }
  }

  if (points.length === 0 && laps.length === 0) {
    throw new Error(`Couldn't open ${filename}. No trackpoints or laps were found in this TCX file.`);
  }

  return finalizeParsedActivity({
    id,
    filename,
    format: 'TCX',
    fileSize: new TextEncoder().encode(xmlText).length,
    name: notes || null,
    sport,
    fitSport: mapCanonicalSportToFit(sport),
    fitSubSport: 0,
    points,
    laps,
    totalCalories: null,
    floatFindings: Array.from(floatFindingMap.values()),
    sourceMeta: {
      creator,
      hadExplicitLaps: laps.length > 0,
    },
  });
}
