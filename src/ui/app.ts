// Patch Kit UI Controller — Field guide workflow (Files -> Repair -> Trim & Join -> Export)
// Zero network requests; all file reading, inspection, repair, trimming, merging, and export run locally.

import {
  FORMAT_INFO,
  METERS_PER_MILE,
  STREAM_LABELS,
  distanceNumber,
  formatDistance,
  formatDuration,
  formatElevation,
  formatFileSize,
  isActivityFormat,
  isStreamKey,
  type ActivityFormat,
  type StreamKey,
} from '../model/activity.ts';
import {
  encodeActivityFile,
  parseActivityFile,
  warmupWasm,
} from '../formats/index.ts';
import { detectIssues, isRequiredIssue } from '../engine/repairs.ts';
import {
  computePipeline,
  type LoadedFileEntry,
  type PipelineResult,
} from '../engine/pipeline.ts';
import { brandMark, icon, mountainsIllustration } from './icons.ts';

const STEPS: readonly string[] = ['Files', 'Repair', 'Trim & Join', 'Export'];
const EXPORT_FORMATS: readonly ActivityFormat[] = ['FIT', 'TCX', 'GPX'];

type TrimSide = 'start' | 'end';

interface LoadingState {
  filename: string;
  percent: number;
  controller: AbortController;
}

interface AppState {
  dark: boolean;
  imperial: boolean;
  step: number;
  visitedSteps: Set<number>;
  loadedFiles: LoadedFileEntry[];
  selectedRepairIds: Set<string>;
  disabledStreams: Set<StreamKey>;
  trimStart: number;
  trimEnd: number;
  exportFormat: ActivityFormat;
  errors: string[];
  loading: LoadingState | null;
  pipeline: PipelineResult;
}

function isTrimSide(value: string | undefined): value is TrimSide {
  return value === 'start' || value === 'end';
}

function escapeHtml(str: string | number | null | undefined): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plural(
  n: number,
  singular: string,
  pluralWord = `${singular}s`,
): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

function formatListEn(keys: readonly StreamKey[]): string {
  const words = keys.map((k) => STREAM_LABELS[k].toLowerCase());
  if (words.length === 0) return '';
  if (words.length === 1) return words[0];
  if (words.length === 2) return `${words[0]} and ${words[1]}`;
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function readFileWithProgress(
  file: File,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const onAbort = (): void => {
      try {
        reader.abort();
      } catch {
        // Ignore abort errors on inactive readers
      }
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    reader.onprogress = (e: ProgressEvent<FileReader>): void => {
      if (e.lengthComputable && e.total > 0) {
        onProgress(Math.min(75, Math.round((e.loaded / e.total) * 75)));
      }
    };
    reader.onload = (): void => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      onProgress(80);
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(
          new Error(
            `Couldn't read ${file.name}. Check file permissions and try again.`,
          ),
        );
      }
    };
    reader.onerror = (): void => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
      reject(
        new Error(
          `Couldn't read ${file.name}. Check file permissions and try again.`,
        ),
      );
    };
    reader.readAsArrayBuffer(file);
  });
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    err.name === 'AbortError'
  );
}

export function initApp(): void {
  const screenEl = document.getElementById('screen');
  const appEl = document.getElementById('app');
  const fileInputEl = document.getElementById('fileInput');
  if (
    !(screenEl instanceof HTMLElement) ||
    !(appEl instanceof HTMLElement) ||
    !(fileInputEl instanceof HTMLInputElement)
  ) {
    return;
  }
  const screen = screenEl;
  const app = appEl;
  const fileInput = fileInputEl;
  const toastEl = document.getElementById('toast');
  const liveEl = document.getElementById('live');

  let nextFileUid = 1;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  // Read saved theme preference (purely localStorage, zero network)
  let savedDark = false;
  try {
    const stored = window.localStorage?.getItem('patchkit-theme');
    if (stored === 'dark') savedDark = true;
    else if (stored === 'light') savedDark = false;
    else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      savedDark = true;
    }
  } catch {
    // Ignore storage access errors in restricted contexts
  }

  const initialLoadedFiles: LoadedFileEntry[] = [];
  const initialSelectedRepairIds = new Set<string>();
  const initialDisabledStreams = new Set<StreamKey>();
  const initialFormat: ActivityFormat = 'FIT';

  const state: AppState = {
    dark: savedDark,
    imperial: false,
    step: 0,
    visitedSteps: new Set([0]),
    loadedFiles: initialLoadedFiles,
    selectedRepairIds: initialSelectedRepairIds,
    disabledStreams: initialDisabledStreams,
    trimStart: 0,
    trimEnd: 0,
    exportFormat: initialFormat,
    errors: [],
    loading: null,
    pipeline: computePipeline({
      loadedFiles: initialLoadedFiles,
      selectedRepairIds: initialSelectedRepairIds,
      disabledStreams: initialDisabledStreams,
      trimStart: 0,
      trimEnd: Infinity,
      exportFormat: initialFormat,
    }),
  };

  function applyTheme(): void {
    document.documentElement.setAttribute(
      'data-theme',
      state.dark ? 'dark' : 'light',
    );
    try {
      window.localStorage?.setItem(
        'patchkit-theme',
        state.dark ? 'dark' : 'light',
      );
    } catch {
      // Ignore storage access errors in restricted contexts
    }
  }

  function recompute(preserveTrim = true): void {
    const prevTotal = state.pipeline.totalDistance;
    const prevTail = prevTotal > 0 ? Math.max(0, prevTotal - state.trimEnd) : 0;

    state.pipeline = computePipeline({
      loadedFiles: state.loadedFiles,
      selectedRepairIds: state.selectedRepairIds,
      disabledStreams: state.disabledStreams,
      trimStart: preserveTrim ? state.trimStart : 0,
      trimEnd: preserveTrim ? state.trimEnd : Infinity,
      exportFormat: state.exportFormat,
    });

    if (!preserveTrim) {
      state.trimStart = 0;
      state.trimEnd = state.pipeline.totalDistance;
    } else if (
      prevTotal > 0 &&
      Math.abs(state.pipeline.totalDistance - prevTotal) > 0.01
    ) {
      // Preserve tail distance when a GPS repair changes total distance
      const nextTotal = state.pipeline.totalDistance;
      const minKeep = state.pipeline.minRetainedMeters;
      state.trimEnd = Math.max(
        minKeep,
        Math.min(nextTotal, nextTotal - prevTail),
      );
      state.trimStart = Math.max(
        0,
        Math.min(state.trimStart, state.trimEnd - minKeep),
      );
      state.pipeline = computePipeline({
        loadedFiles: state.loadedFiles,
        selectedRepairIds: state.selectedRepairIds,
        disabledStreams: state.disabledStreams,
        trimStart: state.trimStart,
        trimEnd: state.trimEnd,
        exportFormat: state.exportFormat,
      });
    } else {
      state.trimStart = state.pipeline.trimStart;
      state.trimEnd = state.pipeline.trimEnd;
    }
  }

  function announce(msg: string): void {
    if (liveEl !== null) {
      liveEl.textContent = '';
      requestAnimationFrame(() => {
        liveEl.textContent = msg;
      });
    }
  }

  function toast(msg: string): void {
    if (toastEl === null) return;
    toastEl.textContent = msg;
    announce(msg);
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.textContent = '';
    }, 2800);
  }

  function unitLabel(): string {
    return state.imperial ? 'mi' : 'km';
  }

  function unitMeters(): number {
    return state.imperial ? METERS_PER_MILE : 1000;
  }

  function renderMast(): string {
    return `<header class="mast flex between">
      ${brandMark()}
      <div class="tools">
        <div class="units" role="group" aria-label="Distance units">
          <button type="button" data-unit="metric" aria-pressed="${!state.imperial}">km</button>
          <button type="button" data-unit="imperial" aria-pressed="${state.imperial}">mi</button>
        </div>
        <button type="button" class="icon" id="themeToggle" aria-label="Switch to ${state.dark ? 'light' : 'dark'} mode" title="Switch to ${state.dark ? 'light' : 'dark'} mode">
          ${icon(state.dark ? 'sun' : 'moon', 17)}
        </button>
      </div>
    </header>`;
  }

  function renderStepper(): string {
    const hasFiles = state.loadedFiles.length > 0 && state.loading === null;
    return `<nav class="steps" aria-label="Activity editor">${STEPS.map(
      (name, idx) => {
        const isCurrent = idx === state.step;
        const isDone = hasFiles && !isCurrent && state.visitedSteps.has(idx);
        const disabled = idx > 0 && !hasFiles;
        return `<button type="button" data-step="${idx}" class="step ${isDone ? 'done' : ''}" ${isCurrent ? 'aria-current="step"' : ''} ${disabled ? 'disabled' : ''}>
        <i>${isDone ? icon('check', 15) : idx + 1}</i>
        <span>${name}</span>
      </button>`;
      },
    ).join('<span class="wire" aria-hidden="true"></span>')}</nav>`;
  }

  function renderHero(): string {
    const p = state.pipeline;
    const count = state.loadedFiles.length;
    const titles = [
      count > 0 ? 'Activity files' : 'Add an activity',
      'Review repairs',
      'Trim & join',
      'Export activity',
    ];

    let desc: string;
    if (state.step === 0) {
      desc =
        count > 0
          ? `${plural(count, 'file')} · ${formatDistance(p.totalDistance, state.imperial)}`
          : 'Repair, trim and convert activity files in your browser.';
    } else if (state.step === 1) {
      desc =
        p.allIssues.length > 0
          ? `${p.selectedFixCount} of ${plural(p.allIssues.length, 'fix', 'fixes')} selected`
          : 'Your activity is ready for export.';
    } else if (state.step === 2) {
      desc = `${plural(count, 'file')} · ${formatDistance(p.totalDistance, state.imperial)} · ${plural(p.selectedFixCount, 'fix', 'fixes')} selected`;
    } else {
      const expDist = p.exportDistance ?? p.keptDistance;
      desc = `${plural(count, 'file')} → 1 activity · ${formatDistance(expDist, state.imperial)}`;
    }

    return `<header class="hero">
      ${mountainsIllustration()}
      <h1 tabindex="-1" id="stepHeading">${titles[state.step]}</h1>
      <p>${escapeHtml(desc)}</p>
    </header>`;
  }

  function renderAlert(msg: string, dismissIdx: number | null = null): string {
    return `<div class="alert warn" role="alert">
      ${icon('alert', 17)}
      <span class="alert-body">${escapeHtml(msg)}</span>
      ${dismissIdx !== null ? `<button type="button" class="dismiss" data-dismiss-error="${dismissIdx}" aria-label="Dismiss error">${icon('close', 14)}</button>` : ''}
    </div>`;
  }

  function renderFilesStep(): string {
    if (state.loading !== null) {
      const pct = state.loading.percent;
      return `<div class="drop" aria-busy="true">
        <h2>Reading ${escapeHtml(state.loading.filename)}…</h2>
        <progress aria-label="Reading file" value="${pct}" max="100"></progress>
        <p>${pct}% · Checking activity data on this device</p>
        <button type="button" id="cancelLoad" class="btn">Cancel</button>
      </div>`;
    }

    const p = state.pipeline;
    const hasFiles = p.files.length > 0;
    const errorHtml = state.errors
      .map((msg, i) => renderAlert(msg, i))
      .join('');
    const conflictHtml = p.conflicts
      .map((c) =>
        c.conflictMessage !== null ? renderAlert(c.conflictMessage) : '',
      )
      .join('');

    const rowsHtml = p.files
      .map((entry, idx) => {
        const rep = entry.repaired;
        const leftCount = entry.remainingIssues.length;
        const pair = idx > 0 ? p.pairs[idx - 1] : null;
        const isConflict =
          pair !== null &&
          (pair.type === 'overlap' || pair.type === 'out-of-order');

        const notes: string[] = [];
        if (!rep.hasGps) notes.push('No GPS data · Indoor activity');
        if (!rep.hasTimestamps) {
          notes.push(
            rep.totalDistance > 0
              ? 'No timestamps · Distance trimming is available.'
              : 'No timestamps',
          );
        }

        const durationText = formatDuration(rep.durationMs);
        const distText = formatDistance(rep.totalDistance, state.imperial);

        return `${pair !== null ? `<div class="pause ${isConflict ? 'conflict' : ''}">${escapeHtml(pair.label)}</div>` : ''}
        <div class="row">
          <span class="type" aria-hidden="true">${escapeHtml(rep.format)}</span>
          <div class="grow">
            <strong>${escapeHtml(rep.filename)}</strong>
            <p>${escapeHtml(rep.format)} · ${escapeHtml(distText)} · ${escapeHtml(durationText)}</p>
            ${notes.map((n) => `<p>${escapeHtml(n)}</p>`).join('')}
          </div>
          <span class="badge ${leftCount > 0 ? 'warn' : ''}">
            ${leftCount > 0 ? `${icon('alert', 14)}${plural(leftCount, 'issue')}` : `${icon('check', 14)}Ready`}
          </span>
          <button type="button" data-remove="${idx}" class="icon" aria-label="Remove ${escapeHtml(rep.filename)}">
            ${icon('close', 16)}
          </button>
        </div>`;
      })
      .join('');

    let joinBanner = '';
    if (p.files.length > 1) {
      const pauseLabels = p.pairs
        .filter((pr) => pr.type === 'pause')
        .map((pr) => pr.label);
      const pauseNote =
        pauseLabels.length === 1
          ? ` The ${pauseLabels[0]} stays in the activity.`
          : pauseLabels.length > 1
            ? ' Recorded pauses stay in the activity.'
            : '';
      joinBanner = `<p class="join">${icon('join', 17)}<span>${plural(p.files.length, 'file')} will join into one activity on export.${escapeHtml(pauseNote)}</span></p>`;
    }

    const dropHtml = `<div class="drop ${hasFiles ? 'more' : ''}" id="dropZone">
      ${hasFiles ? '' : `<div class="art">${icon('upload', 27)}</div><h2>Drop activity files here</h2>`}
      <p class="muted small">${hasFiles ? 'Drop more files here or browse' : 'FIT, GPX or TCX · One or more files'}</p>
      <button type="button" id="chooseFiles" class="btn ${hasFiles ? '' : 'primary'}">${icon('plus', 17)}${hasFiles ? 'Add files' : 'Choose files'}</button>
    </div>`;

    return `${errorHtml}${conflictHtml}${rowsHtml}${joinBanner}${dropHtml}`;
  }

  function renderRepairStep(): string {
    const p = state.pipeline;
    if (p.allIssues.length === 0) {
      return `<div class="clean-wrap">
        <div class="clean">${icon('check', 18)}<span>No issues found. You can export this activity as it is.</span></div>
        <div class="flex wrap">
          <button type="button" class="btn" data-step="3">Go straight to Export ${icon('next', 15)}</button>
        </div>
      </div>`;
    }

    const allSelected = p.selectedFixCount === p.allIssues.length;

    const groupsHtml = p.files
      .filter((entry) => entry.issues.length > 0)
      .map((entry) => {
        const itemsHtml = entry.issues
          .map((iss) => {
            const required = isRequiredIssue(iss);
            const checked = required || state.selectedRepairIds.has(iss.id);
            const desc = iss.describe(state.imperial);
            return `<div class="row repair${required ? ' locked' : ''}" data-repair-row="${escapeHtml(iss.id)}">
              <span class="tile">${icon(iss.type, 21)}</span>
              <div class="grow">
                <strong>${escapeHtml(iss.title)}</strong>
                <p>${escapeHtml(desc)}</p>
              </div>
              <button type="button" class="switch" role="switch" aria-label="${escapeHtml(iss.title)} for ${escapeHtml(entry.raw.filename)}" aria-checked="${checked}" data-fix="${escapeHtml(iss.id)}"${required ? ' disabled' : ''}></button>
            </div>`;
          })
          .join('');

        return `<div class="repair-group">
          <div class="repair-group-head">${escapeHtml(entry.raw.filename)} · ${escapeHtml(entry.raw.format)}</div>
          ${itemsHtml}
        </div>`;
      })
      .join('');

    return `<div class="flex between wrap">
        <h2>${plural(p.allIssues.length, 'issue')} found</h2>
        <button type="button" class="btn" id="applyAllFixes" ${allSelected ? 'disabled' : ''}>
          ${icon('check', 16)} Apply all fixes
        </button>
      </div>
      ${groupsHtml}
      <div class="join">${icon('check', 17)}<span>${plural(p.selectedFixCount, 'fix', 'fixes')} selected · ${formatDistance(p.totalDistance, state.imperial)} after repairs</span></div>`;
  }

  function renderProfileSvg(p: PipelineResult): string {
    const prof = p.elevationProfile;
    if (prof === null || prof.samples.length < 2) {
      return '<rect x="0" y="48" width="600" height="9" rx="4" fill="currentColor"/>';
    }
    const range = Math.max(1, prof.maxEle - prof.minEle);
    const coords = prof.samples.map((s) => {
      const x = s.x * 600;
      // Map elevation to y in [14..86] so peaks and valleys have clean padding
      const y = 86 - ((s.ele - prof.minEle) / range) * 70;
      return `${x.toFixed(1)} ${y.toFixed(1)}`;
    });
    const line = `M${coords.join('L')}`;
    return `<defs><linearGradient x1="0" x2="0" y1="0" y2="1" id="pk-shade"><stop stop-color="currentColor" stop-opacity=".41"/><stop offset="1" stop-color="currentColor" stop-opacity=".08"/></linearGradient></defs>
      <path d="${line} V100H0Z" fill="url(#pk-shade)"/>
      <path d="${line}" stroke="currentColor" fill="none" stroke-width="1.9" vector-effect="non-scaling-stroke"/>`;
  }

  function renderTrimStep(): string {
    const p = state.pipeline;
    const total = p.totalDistance;
    const u = unitLabel();
    const pct = (m: number): string =>
      total > 0 ? `${((m / total) * 100).toFixed(4)}%` : '0%';
    const keptText = formatDistance(p.keptDistance, state.imperial);

    let trimSectionHtml: string;
    if (!p.canTrimByDistance) {
      trimSectionHtml = `<section>
        <div class="big accent">${escapeHtml(keptText)} <small>kept</small></div>
        <p class="explain" style="margin-top:8px">No distance data was recorded, so distance trimming is unavailable for this activity.</p>
      </section>`;
    } else {
      const eleKey =
        p.elevationProfile !== null
          ? `<div class="key flex">${icon('elevation', 15)} Elevation · ${escapeHtml(formatElevation(p.elevationProfile.minEle, state.imperial))}–${escapeHtml(formatElevation(p.elevationProfile.maxEle, state.imperial))}</div>`
          : '';

      const markersHtml = p.pairs
        .filter((pr) => pr.boundaryDistance > 0 && pr.boundaryDistance < total)
        .map(
          (pr) =>
            `<div class="marker" style="left:${pct(pr.boundaryDistance)}"><span>${icon('pause', 12)}${escapeHtml(pr.label)}</span></div>`,
        )
        .join('');

      const axisHtml = Array.from({ length: 5 }, (_, i) => {
        if (i === 0) return `<span>0 ${u}</span>`;
        if (i === 4) {
          return `<span>${escapeHtml(formatDistance(total, state.imperial))}</span>`;
        }
        return `<span>${escapeHtml(distanceNumber((total * i) / 4, state.imperial, 1))}</span>`;
      }).join('');

      const stepMeters = Math.max(1, Math.min(10, total / 200));
      const pauseLine =
        p.files.length > 1
          ? `<div class="stat" style="margin-top:16px">${icon('join', 16)}<span id="trimPauseCopy">${escapeHtml(buildTrimPauseCopy(p))}</span></div>`
          : '';

      trimSectionHtml = `<section>
        <div class="flex between wrap">
          <div class="big accent"><span data-kept>${escapeHtml(keptText)}</span> <small>kept</small></div>
          <button type="button" class="small-link" id="resetTrim">${icon('reset', 15)} Reset trim</button>
        </div>
        <div class="plot">
          ${eleKey}
          <div class="graph" id="trimGraph">
            <svg class="trace" viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label="${p.elevationProfile !== null ? 'Elevation profile by distance' : 'Recorded distance'}">
              ${renderProfileSvg(p)}
            </svg>
            <div class="cut start" id="cutStart" style="width:${pct(p.trimStart)}"></div>
            <div class="cut end" id="cutEnd" style="width:${pct(total - p.trimEnd)}"></div>
            ${markersHtml}
            <div class="handle" id="handleStart" style="left:${pct(p.trimStart)}">
              <b></b>
              <input type="range" id="rangeStart" data-range="start" aria-label="Start trim position" min="0" max="${total.toFixed(2)}" step="${stepMeters.toFixed(2)}" value="${p.trimStart.toFixed(2)}" aria-valuetext="${escapeHtml(formatDistance(p.trimStart, state.imperial))}" />
            </div>
            <div class="handle" id="handleEnd" style="left:${pct(p.trimEnd)}">
              <b></b>
              <input type="range" id="rangeEnd" data-range="end" aria-label="End trim position" min="0" max="${total.toFixed(2)}" step="${stepMeters.toFixed(2)}" value="${p.trimEnd.toFixed(2)}" aria-valuetext="${escapeHtml(formatDistance(p.trimEnd, state.imperial))}" />
            </div>
          </div>
          <div class="axis">${axisHtml}</div>
        </div>
        <div class="fields">
          <div class="field">
            <label for="inputStart">Start</label>
            <div class="amount">
              <input id="inputStart" data-dist="start" type="number" min="0" max="${distanceNumber(total, state.imperial)}" step="0.01" value="${distanceNumber(p.trimStart, state.imperial)}" aria-label="Start position in ${u}" />
              <span>${u}</span>
            </div>
          </div>
          <div class="field">
            <label for="inputEnd">End</label>
            <div class="amount">
              <input id="inputEnd" data-dist="end" type="number" min="0" max="${distanceNumber(total, state.imperial)}" step="0.01" value="${distanceNumber(p.trimEnd, state.imperial)}" aria-label="End position in ${u}" />
              <span>${u}</span>
            </div>
          </div>
        </div>
        ${pauseLine}
      </section>`;
    }

    let streamsSectionHtml: string;
    if (p.availableStreams.length > 0) {
      streamsSectionHtml = `<section>
        <div class="flex between wrap">
          <h2>Data to include</h2>
          <span class="small muted">${p.activeStreams.length} of ${p.availableStreams.length} selected</span>
        </div>
        <div class="streams">
          ${p.availableStreams
            .map((key) => {
              const pressed = !state.disabledStreams.has(key);
              return `<button type="button" class="stream" data-stream="${key}" aria-pressed="${pressed}">
                ${icon(key, 17)}
                <span>${STREAM_LABELS[key]}</span>
                <i>${pressed ? icon('check', 13) : ''}</i>
              </button>`;
            })
            .join('')}
        </div>
      </section>`;
    } else {
      streamsSectionHtml = `<section>
        <h2>Data to include</h2>
        <p class="explain" style="margin-top:6px">No optional sensor streams were found in this recording.</p>
      </section>`;
    }

    return trimSectionHtml + streamsSectionHtml;
  }

  function buildTrimPauseCopy(p: PipelineResult): string {
    if (p.boundariesInTrim.length === 0) {
      return 'Only one recording falls inside this trimmed range.';
    }
    const pauses = p.boundariesInTrim.filter((b) => b.type === 'pause');
    if (pauses.length === 1) {
      return `Files join on export. The ${pauses[0].label} is preserved.`;
    }
    if (pauses.length > 1) {
      return 'Files join on export. Recorded pauses between files are preserved.';
    }
    return 'Files join into one continuous activity on export.';
  }

  function renderExportStep(): string {
    const p = state.pipeline;
    const firstFormat = p.files[0]?.raw.format ?? 'FIT';
    const lost = p.lostStreams;

    const preserved = p.activeStreams.filter((k) => !lost.includes(k));
    const keptText = formatDistance(
      p.exportDistance ?? p.keptDistance,
      state.imperial,
    );
    const sizeText = formatFileSize(p.estimatedBytes);

    const pausesInTrim = p.boundariesInTrim.filter((b) => b.type === 'pause');
    const pauseSummary =
      pausesInTrim.length === 1
        ? ` · ${pausesInTrim[0].label} kept`
        : pausesInTrim.length > 1
          ? ` · ${pausesInTrim.length} pauses kept`
          : '';

    const formatsHtml = EXPORT_FORMATS.map(
      (fmt) => `<label class="format">
        <input type="radio" name="exportFormat" value="${fmt}" ${state.exportFormat === fmt ? 'checked' : ''} />
        <span>
          <b>.${fmt}</b>${fmt === firstFormat ? ' <span class="small muted" style="display:inline">· Matches first file</span>' : ''}
          <span class="small">${FORMAT_INFO[fmt]}</span>
        </span>
      </label>`,
    ).join('');

    const lossWarnings: string[] = [];
    if (lost.length > 0) {
      lossWarnings.push(
        `This ${state.exportFormat} export will leave out ${formatListEn(lost)}.`,
      );
    }
    for (const notice of p.formatNotices) {
      lossWarnings.push(notice);
    }

    return `<h2>Output format</h2>
      ${formatsHtml}
      <div class="output">
        <div class="flex between wrap">
          <strong>${escapeHtml(p.outputFilename)}</strong>
          <span class="small muted">${escapeHtml(sizeText)}</span>
        </div>
        <p class="small">${escapeHtml(keptText)} · ${plural(p.selectedFixCount, 'fix', 'fixes')} applied${escapeHtml(pauseSummary)}</p>
        <p class="small muted">Included data · ${escapeHtml(formatListEn(preserved) || 'Track only')}</p>
      </div>
      ${lossWarnings.length > 0 ? lossWarnings.map((w) => renderAlert(w)).join('') : ''}`;
  }

  function renderFooter(): string {
    if (state.loadedFiles.length === 0 || state.loading !== null) return '';
    const p = state.pipeline;
    const left =
      state.step > 0
        ? `<button type="button" class="small-link" data-step="${state.step - 1}">${icon('back', 16)} Back</button>`
        : `<span class="small muted">${p.files.length > 1 ? '1 activity on export' : 'Ready to edit'}</span>`;

    const right =
      state.step === 3
        ? `<button type="button" class="btn primary" id="downloadBtn">${icon('download', 17)}Download .${escapeHtml(state.exportFormat)}</button>`
        : `<button type="button" class="btn primary" data-step="${state.step + 1}">${['Review repairs', 'Trim & Join', 'Review export'][state.step]}${icon('next', 17)}</button>`;

    return `<footer class="foot">${left}${right}</footer>`;
  }

  function render(focusSelector: string | null = null): void {
    applyTheme();
    const activeEl = document.activeElement;
    let restoreRef = focusSelector;
    if (
      restoreRef === null &&
      activeEl instanceof HTMLElement &&
      screen.contains(activeEl)
    ) {
      if (activeEl.id) restoreRef = `#${activeEl.id}`;
      else if (activeEl.dataset.unit) {
        restoreRef = `[data-unit="${activeEl.dataset.unit}"]`;
      } else if (activeEl.dataset.stream) {
        restoreRef = `[data-stream="${activeEl.dataset.stream}"]`;
      } else if (activeEl.dataset.fix) {
        const esc =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(activeEl.dataset.fix)
            : activeEl.dataset.fix.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        restoreRef = `[data-fix="${esc}"]`;
      } else if (
        activeEl instanceof HTMLInputElement &&
        activeEl.name === 'exportFormat'
      ) {
        restoreRef = `input[name="exportFormat"][value="${state.exportFormat}"]`;
      }
    }

    const stepViews = [
      renderFilesStep,
      renderRepairStep,
      renderTrimStep,
      renderExportStep,
    ];
    screen.innerHTML = `
      ${renderMast()}
      ${renderStepper()}
      <div class="panel">
        ${renderHero()}
        <div class="content">${stepViews[state.step]()}</div>
        ${renderFooter()}
      </div>
      <div class="bottom">${icon('lock', 14)}<span>Files stay on this device. Nothing is uploaded.</span></div>
    `;

    bindTrimGraph();

    if (restoreRef !== null) {
      const target = screen.querySelector(restoreRef);
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    }
  }

  function updateTrimLive(which: TrimSide, meters: number): void {
    const p = state.pipeline;
    if (!p.canTrimByDistance) return;
    const total = p.totalDistance;
    const minKeep = p.minRetainedMeters;

    if (which === 'start') {
      state.trimStart = Math.max(0, Math.min(meters, state.trimEnd - minKeep));
    } else {
      state.trimEnd = Math.min(
        total,
        Math.max(meters, state.trimStart + minKeep),
      );
    }

    recompute(true);
    const updated = state.pipeline;
    const pct = (m: number): string => `${((m / total) * 100).toFixed(4)}%`;

    const hStart = document.getElementById('handleStart');
    const hEnd = document.getElementById('handleEnd');
    const cStart = document.getElementById('cutStart');
    const cEnd = document.getElementById('cutEnd');
    if (hStart instanceof HTMLElement) {
      hStart.style.left = pct(updated.trimStart);
    }
    if (hEnd instanceof HTMLElement) hEnd.style.left = pct(updated.trimEnd);
    if (cStart instanceof HTMLElement) {
      cStart.style.width = pct(updated.trimStart);
    }
    if (cEnd instanceof HTMLElement) {
      cEnd.style.width = pct(total - updated.trimEnd);
    }

    const rStart = document.getElementById('rangeStart');
    const rEnd = document.getElementById('rangeEnd');
    if (rStart instanceof HTMLInputElement) {
      rStart.value = updated.trimStart.toFixed(2);
      rStart.setAttribute(
        'aria-valuetext',
        formatDistance(updated.trimStart, state.imperial),
      );
    }
    if (rEnd instanceof HTMLInputElement) {
      rEnd.value = updated.trimEnd.toFixed(2);
      rEnd.setAttribute(
        'aria-valuetext',
        formatDistance(updated.trimEnd, state.imperial),
      );
    }

    const iStart = document.getElementById('inputStart');
    const iEnd = document.getElementById('inputEnd');
    if (
      iStart instanceof HTMLInputElement &&
      document.activeElement !== iStart
    ) {
      iStart.value = distanceNumber(updated.trimStart, state.imperial);
    }
    if (iEnd instanceof HTMLInputElement && document.activeElement !== iEnd) {
      iEnd.value = distanceNumber(updated.trimEnd, state.imperial);
    }

    const keptEl = screen.querySelector('[data-kept]');
    if (keptEl !== null) {
      keptEl.textContent = formatDistance(updated.keptDistance, state.imperial);
    }

    const pauseCopyEl = document.getElementById('trimPauseCopy');
    if (pauseCopyEl !== null) {
      pauseCopyEl.textContent = buildTrimPauseCopy(updated);
    }
  }

  function bindTrimGraph(): void {
    const graph = document.getElementById('trimGraph');
    if (!(graph instanceof HTMLElement) || !state.pipeline.canTrimByDistance) {
      return;
    }

    let dragging: TrimSide | null = null;
    const total = state.pipeline.totalDistance;
    const posToMeters = (e: PointerEvent): number => {
      const rect = graph.getBoundingClientRect();
      const frac = Math.max(
        0,
        Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)),
      );
      return frac * total;
    };

    graph.onpointerdown = (e: PointerEvent): void => {
      e.preventDefault();
      const m = posToMeters(e);
      const distStart = Math.abs(m - state.trimStart);
      const distEnd = Math.abs(m - state.trimEnd);
      dragging = distStart <= distEnd ? 'start' : 'end';
      const activeRange = document.getElementById(
        dragging === 'start' ? 'rangeStart' : 'rangeEnd',
      );
      if (activeRange instanceof HTMLElement) {
        activeRange.focus({ preventScroll: true });
      }
      graph.setPointerCapture(e.pointerId);
      updateTrimLive(dragging, m);
    };

    graph.onpointermove = (e: PointerEvent): void => {
      if (dragging !== null && graph.hasPointerCapture(e.pointerId)) {
        updateTrimLive(dragging, posToMeters(e));
      }
    };

    graph.onpointerup = (e: PointerEvent): void => {
      if (dragging !== null && graph.hasPointerCapture(e.pointerId)) {
        graph.releasePointerCapture(e.pointerId);
      }
      dragging = null;
    };

    graph.onpointercancel = (): void => {
      dragging = null;
    };
  }

  async function handleIncomingFiles(fileList: FileList | null): Promise<void> {
    const incoming = fileList !== null ? Array.from(fileList) : [];
    if (incoming.length === 0) return;

    const controller = new AbortController();
    const added: LoadedFileEntry[] = [];
    const newErrors: string[] = [];

    // Show progress UI immediately for large files (> 250 KB) or multiple files
    const totalBytes = incoming.reduce((acc, f) => acc + (f.size || 0), 0);
    const showProgress = totalBytes > 250 * 1024 || incoming.length > 2;

    try {
      for (let i = 0; i < incoming.length; i++) {
        const file = incoming[i];
        if (controller.signal.aborted) break;

        if (showProgress) {
          state.loading = { filename: file.name, percent: 5, controller };
          render();
          await yieldToBrowser();
        }

        try {
          const buf = await readFileWithProgress(
            file,
            (pct) => {
              if (state.loading !== null) {
                state.loading.percent = pct;
                const prog = screen.querySelector('progress');
                const pText = screen.querySelector('.drop p');
                if (prog instanceof HTMLProgressElement) prog.value = pct;
                if (pText !== null) {
                  pText.textContent = `${pct}% · Checking activity data on this device`;
                }
              }
            },
            controller.signal,
          );

          if (controller.signal.aborted) break;
          if (showProgress && state.loading !== null) {
            state.loading.percent = 88;
            await yieldToBrowser();
          }

          const uid = `file-${nextFileUid++}`;
          const parsed = parseActivityFile(buf, file.name, uid);
          const issues = detectIssues(parsed);
          added.push({ raw: parsed, issues });

          if (showProgress && state.loading !== null) {
            state.loading.percent = 100;
            await yieldToBrowser();
          }
        } catch (err: unknown) {
          if (isAbortError(err)) break;
          const msg =
            err instanceof Error && err.message
              ? err.message
              : `Couldn't open ${file.name}.`;
          newErrors.push(msg);
        }
      }
    } finally {
      state.loading = null;
    }

    if (added.length > 0) {
      const wasEmpty = state.loadedFiles.length === 0;
      state.loadedFiles.push(...added);
      for (const entry of added) {
        for (const iss of entry.issues) {
          if (isRequiredIssue(iss)) {
            state.selectedRepairIds.add(iss.id);
          }
        }
      }
      if (wasEmpty) {
        state.exportFormat = state.loadedFiles[0].raw.format;
        state.disabledStreams = new Set();
        state.visitedSteps = new Set([0]);
      }
      recompute(false);
    }

    if (newErrors.length > 0) {
      state.errors = newErrors;
    } else if (added.length > 0) {
      state.errors = [];
    }

    render();

    if (added.length > 0 && newErrors.length === 0) {
      toast(`Added ${plural(added.length, 'file')}`);
    } else if (added.length > 0 && newErrors.length > 0) {
      toast(
        `Added ${plural(added.length, 'file')}; ${plural(newErrors.length, 'file')} rejected`,
      );
    } else if (newErrors.length > 0) {
      announce(newErrors[0]);
    }
  }

  function performDownload(): void {
    const p = state.pipeline;
    if (p.exportActivity === null) return;

    const enabledSet = new Set<StreamKey>(p.activeStreams);
    const encoded = encodeActivityFile(p.exportActivity, state.exportFormat, {
      enabledStreams: enabledSet,
      keepUnrepairedFloats: p.hasUnrepairedFloats,
    });

    const blob = new Blob([encoded.content], { type: encoded.mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = p.outputFilename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    state.visitedSteps.add(3);
    render('#downloadBtn');
    toast(`Downloaded ${p.outputFilename}`);
  }

  function goToStep(nextStep: number): void {
    if (nextStep < 0 || nextStep >= STEPS.length) return;
    if (nextStep > 0 && state.loadedFiles.length === 0) return;
    state.visitedSteps.add(state.step);
    state.step = nextStep;
    state.visitedSteps.add(nextStep);
    render('#stepHeading');
    const heading = document.getElementById('stepHeading');
    if (heading !== null && heading.getBoundingClientRect().top < 0) {
      heading.scrollIntoView({ block: 'start' });
    }
  }

  // File input change
  fileInput.addEventListener('change', (e: Event) => {
    const target = e.target;
    if (
      target instanceof HTMLInputElement &&
      target.files !== null &&
      target.files.length > 0
    ) {
      void handleIncomingFiles(target.files);
    }
    fileInput.value = '';
  });

  // Drag & drop anywhere over #app when on Files step (or allow drop anytime to add files)
  let dragDepth = 0;

  app.addEventListener('dragenter', (e: DragEvent) => {
    e.preventDefault();
    dragDepth++;
    document.getElementById('dropZone')?.classList.add('drag');
  });

  app.addEventListener('dragover', (e: DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer !== null) e.dataTransfer.dropEffect = 'copy';
    document.getElementById('dropZone')?.classList.add('drag');
  });

  app.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      document.getElementById('dropZone')?.classList.remove('drag');
    }
  });

  app.addEventListener('drop', (e: DragEvent) => {
    e.preventDefault();
    dragDepth = 0;
    document.getElementById('dropZone')?.classList.remove('drag');
    if (state.loading !== null) return;
    const dropped = e.dataTransfer?.files ?? null;
    if (dropped !== null && dropped.length > 0) {
      state.step = 0;
      void handleIncomingFiles(dropped);
    }
  });

  // Live range slider input
  screen.addEventListener('input', (e: Event) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && isTrimSide(t.dataset.range)) {
      updateTrimLive(t.dataset.range, Number(t.value));
    }
  });

  // Numeric Start/End inputs & format radio changes
  screen.addEventListener('change', (e: Event) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;

    if (isTrimSide(t.dataset.dist)) {
      const side = t.dataset.dist;
      const parsed = Number(t.value);
      if (t.value === '' || !Number.isFinite(parsed)) {
        t.value = distanceNumber(
          side === 'start' ? state.trimStart : state.trimEnd,
          state.imperial,
        );
        return;
      }
      const meters = parsed * unitMeters();
      updateTrimLive(side, meters);
      t.value = distanceNumber(
        side === 'start' ? state.trimStart : state.trimEnd,
        state.imperial,
      );
      return;
    }

    if (t.name === 'exportFormat' && isActivityFormat(t.value)) {
      state.exportFormat = t.value;
      recompute(true);
      render();
      announce(`Output format changed to ${state.exportFormat}`);
    }
  });

  // Click delegation
  screen.addEventListener('click', (e: MouseEvent) => {
    const rawTarget = e.target;
    if (!(rawTarget instanceof Element)) return;

    const btn = rawTarget.closest('button');
    if (btn === null) {
      const drop = rawTarget.closest('#dropZone');
      if (drop !== null && state.loading === null) {
        fileInput.click();
        return;
      }
    }
    const repairRow =
      btn === null ? rawTarget.closest('[data-repair-row]') : null;
    const candidate =
      btn ?? repairRow?.querySelector('button[data-fix]') ?? null;
    if (!(candidate instanceof HTMLButtonElement) || candidate.disabled) return;
    const target = candidate;

    const d = target.dataset;

    if (d.unit !== undefined) {
      state.imperial = d.unit === 'imperial';
      render();
      announce(
        `Units switched to ${state.imperial ? 'miles and feet' : 'kilometers and meters'}`,
      );
      return;
    }

    if (target.id === 'themeToggle') {
      state.dark = !state.dark;
      render();
      announce(`Switched to ${state.dark ? 'dark' : 'light'} mode`);
      return;
    }

    if (d.step !== undefined) {
      goToStep(Number(d.step));
      return;
    }

    if (target.id === 'chooseFiles') {
      fileInput.click();
      return;
    }

    if (target.id === 'cancelLoad') {
      state.loading?.controller.abort();
      state.loading = null;
      render();
      toast('File reading cancelled');
      return;
    }

    if (d.dismissError !== undefined) {
      state.errors.splice(Number(d.dismissError), 1);
      render();
      return;
    }

    if (d.remove !== undefined) {
      const idx = Number(d.remove);
      const removed = state.loadedFiles.splice(idx, 1)[0];
      if (removed !== undefined) {
        for (const iss of removed.issues) {
          state.selectedRepairIds.delete(iss.id);
        }
      }
      if (state.loadedFiles.length === 0) {
        state.step = 0;
        state.visitedSteps = new Set([0]);
        state.selectedRepairIds.clear();
        state.disabledStreams.clear();
        state.trimStart = 0;
        state.trimEnd = 0;
        state.exportFormat = 'FIT';
        recompute(false);
        render();
        toast(`Removed ${removed?.raw.filename || 'file'}`);
        return;
      }
      // If first file changed, default export format stays valid or matches new first file if removing index 0
      if (idx === 0) {
        state.exportFormat = state.loadedFiles[0].raw.format;
      }
      recompute(false);
      render();
      toast(`Removed ${removed?.raw.filename || 'file'}`);
      return;
    }

    if (d.fix !== undefined) {
      const targetIssue = state.pipeline.allIssues.find((i) => i.id === d.fix);
      if (targetIssue !== undefined && isRequiredIssue(targetIssue)) {
        return;
      }
      if (state.selectedRepairIds.has(d.fix)) {
        state.selectedRepairIds.delete(d.fix);
      } else {
        state.selectedRepairIds.add(d.fix);
      }
      recompute(true);
      render();
      return;
    }

    if (target.id === 'applyAllFixes') {
      for (const iss of state.pipeline.allIssues) {
        state.selectedRepairIds.add(iss.id);
      }
      recompute(true);
      render();
      toast('All fixes applied');
      return;
    }

    if (target.id === 'resetTrim') {
      state.trimStart = 0;
      state.trimEnd = state.pipeline.totalDistance;
      recompute(true);
      render('#resetTrim');
      toast('Trim reset');
      return;
    }

    if (d.stream !== undefined && isStreamKey(d.stream)) {
      if (state.disabledStreams.has(d.stream)) {
        state.disabledStreams.delete(d.stream);
      } else {
        state.disabledStreams.add(d.stream);
      }
      recompute(true);
      render();
      return;
    }

    if (target.id === 'downloadBtn') {
      performDownload();
      return;
    }
  });

  // Initial empty state (no preloaded/example files per SPEC.md)
  warmupWasm().catch(() => {});
  recompute(false);
  render();
}
