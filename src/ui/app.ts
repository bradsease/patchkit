// Patch Kit UI Controller — Field guide workflow (Files -> Repair -> Trim & Join -> Export)
// Zero network requests; all file reading, inspection, repair, trimming, merging, and export run locally.

import {
  FORMAT_INFO,
  METERS_PER_MILE,
  STREAM_LABELS,
  distanceNumber,
  formatClockTime,
  formatDistance,
  formatDuration,
  formatFileSize,
  isActivityFormat,
  isStreamKey,
  sanitizeExportBaseName,
  type ActivityFormat,
  type StreamKey,
} from '../model/activity.ts';
import {
  createZipArchive,
  encodeActivityFile,
  parseActivityFile,
  warmupWasm,
  type ZipEntry,
} from '../formats/index.ts';
import { detectIssues, isRequiredIssue } from '../engine/repairs.ts';
import {
  computePipeline,
  findLargestUnusedRange,
  snapTrimDistance,
  type ComputedSlice,
  type ElevationProfile,
  type LoadedFileEntry,
  type OutputActivityResult,
  type PipelineResult,
} from '../engine/pipeline.ts';
import { brandMark, icon, mountainsIllustration } from './icons.ts';

const STEPS: readonly string[] = ['Files', 'Repair', 'Trim & Join', 'Export'];
const EXPORT_FORMATS: readonly ActivityFormat[] = ['FIT', 'TCX', 'GPX'];
const ACTIVITY_COLORS: readonly string[] = [
  'var(--c1)',
  'var(--c2)',
  'var(--c3)',
];

type TrimSide = 'start' | 'end';
type OverlapResolveMode = 'trimA' | 'trimB' | 'mid';

interface LoadingState {
  filename: string;
  percent: number;
  controller: AbortController;
}

interface MutableSlice {
  id: string;
  fileId: string;
  trimStart: number;
  trimEnd: number;
}

interface MutableActivity {
  id: string;
  slices: MutableSlice[];
  customBaseName?: string;
}

interface AppState {
  dark: boolean;
  imperial: boolean;
  step: number;
  visitedSteps: Set<number>;
  loadedFiles: LoadedFileEntry[];
  selectedRepairIds: Set<string>;
  disabledStreams: Set<StreamKey>;
  activities: MutableActivity[];
  exportFormat: ActivityFormat;
  editingActivityId: string | null;
  editingInitialBaseName: string;
  editingDraft: string;
  errors: string[];
  loading: LoadingState | null;
  pipeline: PipelineResult;
}

function isTrimSide(value: string | undefined): value is TrimSide {
  return value === 'start' || value === 'end';
}

function isOverlapResolveMode(
  value: string | undefined,
): value is OverlapResolveMode {
  return value === 'trimA' || value === 'trimB' || value === 'mid';
}

function activityColor(index: number): string {
  return ACTIVITY_COLORS[index % ACTIVITY_COLORS.length];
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

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export interface ToastController {
  show(msg: string): void;
  hide(): void;
}

export function createToastController(
  toastEl: HTMLElement | null,
  announce: (msg: string) => void,
  durationMs = 2800,
): ToastController {
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  function hide(): void {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toastEl === null) return;
    toastEl.classList.remove('show');
    toastEl.hidden = true;
    toastEl.textContent = '';
  }

  function show(msg: string): void {
    const text = msg.trim();
    if (text.length === 0) {
      hide();
      return;
    }
    announce(text);
    if (toastEl === null) return;
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    toastEl.textContent = text;
    toastEl.hidden = false;
    toastEl.classList.add('show');
    toastTimer = setTimeout(() => {
      hide();
    }, durationMs);
  }

  hide();
  return { show, hide };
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
  let nextActivityUid = 1;
  let nextSliceUid = 1;
  let deferBlurRender = false;
  let needsDeferredRender = false;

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
    activities: [],
    exportFormat: initialFormat,
    editingActivityId: null,
    editingInitialBaseName: '',
    editingDraft: '',
    errors: [],
    loading: null,
    pipeline: computePipeline({
      loadedFiles: initialLoadedFiles,
      selectedRepairIds: initialSelectedRepairIds,
      disabledStreams: initialDisabledStreams,
      activities: [],
      exportFormat: initialFormat,
    }),
  };

  function makeActivityId(): string {
    return `act-${nextActivityUid++}`;
  }

  function makeSliceId(): string {
    return `slice-${nextSliceUid++}`;
  }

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

  function resetActivitiesToDefault(): void {
    if (state.loadedFiles.length === 0) {
      state.activities = [];
      return;
    }
    const basePipe = computePipeline({
      loadedFiles: state.loadedFiles,
      selectedRepairIds: state.selectedRepairIds,
      disabledStreams: state.disabledStreams,
      activities: [],
      exportFormat: state.exportFormat,
    });
    const slices: MutableSlice[] = basePipe.files.map((entry) => ({
      id: makeSliceId(),
      fileId: entry.id,
      trimStart: 0,
      trimEnd: entry.repaired.totalDistance,
    }));
    state.activities = [{ id: makeActivityId(), slices }];
  }

  function recompute(resetActivities = false): void {
    if (state.loadedFiles.length === 0) {
      state.activities = [];
      state.pipeline = computePipeline({
        loadedFiles: [],
        selectedRepairIds: state.selectedRepairIds,
        disabledStreams: state.disabledStreams,
        activities: [],
        exportFormat: state.exportFormat,
      });
      return;
    }

    // Track prior repaired distances per file so toggling a GPS repair preserves tail trims
    const prevFileTotals = new Map<string, number>();
    for (const f of state.pipeline.files) {
      prevFileTotals.set(f.id, f.repaired.totalDistance);
    }

    if (resetActivities || state.activities.length === 0) {
      resetActivitiesToDefault();
    }

    // First pass to know updated repaired totals
    let nextPipeline = computePipeline({
      loadedFiles: state.loadedFiles,
      selectedRepairIds: state.selectedRepairIds,
      disabledStreams: state.disabledStreams,
      activities: state.activities,
      exportFormat: state.exportFormat,
    });

    // Adjust slices whose underlying repaired file distance changed (e.g. GPS jump fix)
    let adjusted = false;
    const nextFileTotals = new Map<string, number>();
    for (const f of nextPipeline.files) {
      nextFileTotals.set(f.id, f.repaired.totalDistance);
    }

    for (const act of state.activities) {
      for (const sl of act.slices) {
        const prevTotal = prevFileTotals.get(sl.fileId);
        const nextTotal = nextFileTotals.get(sl.fileId);
        if (
          prevTotal !== undefined &&
          nextTotal !== undefined &&
          prevTotal > 0 &&
          Math.abs(nextTotal - prevTotal) > 0.01
        ) {
          const prevTail = Math.max(0, prevTotal - sl.trimEnd);
          sl.trimEnd = Math.max(0, Math.min(nextTotal, nextTotal - prevTail));
          adjusted = true;
        }
      }
    }

    if (adjusted) {
      nextPipeline = computePipeline({
        loadedFiles: state.loadedFiles,
        selectedRepairIds: state.selectedRepairIds,
        disabledStreams: state.disabledStreams,
        activities: state.activities,
        exportFormat: state.exportFormat,
      });
    }

    // Sync clamped bounds back into mutable state
    const computedByAct = new Map<string, OutputActivityResult>();
    for (const a of nextPipeline.activities) {
      computedByAct.set(a.id, a);
    }
    for (const act of state.activities) {
      const compAct = computedByAct.get(act.id);
      if (compAct === undefined) continue;
      const sliceMap = new Map<string, ComputedSlice>();
      for (const cs of compAct.slices) {
        sliceMap.set(cs.id, cs);
      }
      for (const sl of act.slices) {
        const cs = sliceMap.get(sl.id);
        if (cs !== undefined) {
          sl.trimStart = cs.trimStart;
          sl.trimEnd = cs.trimEnd;
        }
      }
    }

    state.pipeline = nextPipeline;
  }

  function announce(msg: string): void {
    if (liveEl !== null) {
      liveEl.textContent = '';
      requestAnimationFrame(() => {
        liveEl.textContent = msg;
      });
    }
  }

  const toastCtrl = createToastController(toastEl, announce);

  function hideToast(): void {
    toastCtrl.hide();
  }

  function toast(msg: string): void {
    toastCtrl.show(msg);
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
    const hasExportable = state.pipeline.nonEmptyActivities.length > 0;
    return `<nav class="steps" aria-label="Activity editor">${STEPS.map(
      (name, idx) => {
        const isCurrent = idx === state.step;
        const isDone = hasFiles && !isCurrent && state.visitedSteps.has(idx);
        const disabled =
          (idx > 0 && !hasFiles) || (idx === 3 && !hasExportable);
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
    const outCount = p.nonEmptyActivities.length;
    const titles = [
      count > 0 ? 'Activity files' : 'Add an activity',
      'Review repairs',
      'Trim & join',
      outCount > 1 ? 'Export activities' : 'Export activity',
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
      desc = `${plural(count, 'input file')} → ${plural(outCount, 'output activity', 'output activities')} · ${formatDistance(p.keptDistance, state.imperial)} kept`;
    } else {
      desc = `${plural(count, 'file')} → ${plural(outCount, 'activity', 'activities')} · ${formatDistance(p.exportDistance, state.imperial)}`;
    }

    return `<header class="hero">
      ${mountainsIllustration()}
      <h1 tabindex="-1" id="stepHeading">${titles[state.step]}</h1>
      <p data-hero-desc>${escapeHtml(desc)}</p>
    </header>`;
  }

  function renderAlert(msg: string, dismissIdx: number | null = null): string {
    if (msg.trim().length === 0) return '';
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
      .filter((c) => c.type !== 'overlap')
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
      joinBanner = `<p class="join">${icon('join', 17)}<span>${plural(p.files.length, 'file')} can be independently trimmed, joined, or split into separate activities in Trim &amp; Join.${escapeHtml(pauseNote)}</span></p>`;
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

  function renderProfileSvg(
    prof: ElevationProfile | null,
    colorVar: string,
    gradId: string,
  ): string {
    if (prof === null || prof.samples.length < 2) {
      return `<rect x="0" y="46" width="600" height="9" rx="4" fill="${colorVar}"/>`;
    }
    const range = Math.max(1, prof.maxEle - prof.minEle);
    const coords = prof.samples.map((s) => {
      const x = s.x * 600;
      const y = 86 - ((s.ele - prof.minEle) / range) * 70;
      return `${x.toFixed(1)} ${y.toFixed(1)}`;
    });
    const line = `M${coords.join('L')}`;
    return `<defs><linearGradient x1="0" x2="0" y1="0" y2="1" id="${escapeHtml(gradId)}"><stop stop-color="${colorVar}" stop-opacity=".38"/><stop offset="1" stop-color="${colorVar}" stop-opacity=".07"/></linearGradient></defs>
      <path d="${line} V100H0Z" fill="url(#${escapeHtml(gradId)})"/>
      <path d="${line}" stroke="${colorVar}" fill="none" stroke-width="1.9" vector-effect="non-scaling-stroke"/>`;
  }

  function renderInputFilesPool(p: PipelineResult): string {
    return `<div class="pool">
      <div class="pool-head">
        <strong>Input files (${p.files.length})</strong>
      </div>
      <div class="pool-grid">
        ${p.files
          .map((entry) => {
            const rep = entry.repaired;
            const total = rep.totalDistance;
            const segs: string[] = [];
            p.activities.forEach((act, aIdx) => {
              const color = activityColor(aIdx);
              for (const sl of act.slices) {
                if (sl.fileId !== entry.id) continue;
                const leftPct = total > 0 ? (sl.trimStart / total) * 100 : 0;
                const widthPct =
                  total > 0
                    ? Math.max(2, ((sl.trimEnd - sl.trimStart) / total) * 100)
                    : 100;
                const covTitle =
                  total > 0
                    ? `Activity ${aIdx + 1}: ${distanceNumber(sl.trimStart, state.imperial)}–${formatDistance(sl.trimEnd, state.imperial)}`
                    : `Activity ${aIdx + 1}: full recording`;
                segs.push(
                  `<div class="cov-seg" data-cov-slice="${escapeHtml(sl.id)}" data-cov-activity="${aIdx + 1}" title="${escapeHtml(covTitle)}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;background:${color}"></div>`,
                );
              }
            });

            const timeSpan =
              rep.startTime !== null && rep.endTime !== null
                ? `${formatClockTime(rep.startTime)}–${formatClockTime(rep.endTime)}`
                : 'No timestamps';
            const usageText =
              segs.length === 0
                ? 'Unused'
                : segs.length === 1
                  ? 'Used in 1 slice'
                  : `Used in ${segs.length} slices`;

            return `<div class="pool-item">
              <div class="flex between" style="gap:6px">
                <div class="flex" style="gap:6px;min-width:0">
                  <span class="type-tag">${escapeHtml(rep.format)}</span>
                  <strong class="pool-name">${escapeHtml(rep.filename)}</strong>
                </div>
                <span class="small muted" style="white-space:nowrap">${escapeHtml(formatDistance(total, state.imperial))}</span>
              </div>
              <div class="cov-bar" aria-label="Portions of ${escapeHtml(rep.filename)} used across output activities">${segs.join('')}</div>
              <div class="pool-foot">
                <span>${escapeHtml(timeSpan)}</span>
                <span>${escapeHtml(usageText)}</span>
              </div>
            </div>`;
          })
          .join('')}
      </div>
    </div>`;
  }

  function renderSliceBox(
    act: OutputActivityResult,
    actIdx: number,
    sl: ComputedSlice,
    p: PipelineResult,
  ): string {
    const u = unitLabel();
    const color = activityColor(actIdx);
    const total = sl.totalDistance;
    const pct = (m: number): string =>
      total > 0 ? `${((m / total) * 100).toFixed(4)}%` : '0%';

    const timeRange =
      sl.startTime !== null && sl.endTime !== null
        ? ` · ${formatClockTime(sl.startTime)}–${formatClockTime(sl.endTime)}`
        : '';

    let bodyHtml: string;
    if (!sl.canTrimByDistance) {
      bodyHtml = `<p class="explain" style="margin-top:8px">No distance data was recorded in this file, so the full recording is included.</p>`;
    } else {
      const ovHtml = sl.overlapSpans
        .map((sp) => {
          const l = (sp.startDist / total) * 100;
          const w = Math.max(0, ((sp.endDist - sp.startDist) / total) * 100);
          return `<div class="ov-zone" style="left:${l.toFixed(3)}%;width:${w.toFixed(3)}%"></div>`;
        })
        .join('');

      const otherUseHtml: string[] = [];
      p.activities.forEach((otherAct, oIdx) => {
        const oColor = activityColor(oIdx);
        for (const os of otherAct.slices) {
          if (os.id === sl.id || os.fileId !== sl.fileId) continue;
          const l = (os.trimStart / total) * 100;
          const w = Math.max(1, ((os.trimEnd - os.trimStart) / total) * 100);
          otherUseHtml.push(
            `<div class="other-use" data-other-slice="${escapeHtml(os.id)}" style="left:${l.toFixed(2)}%;width:${w.toFixed(2)}%;background:${oColor}" title="Used in Activity ${oIdx + 1}"></div>`,
          );
        }
      });

      const stepMeters = Math.max(1, Math.min(10, total / 200));
      const startClock =
        sl.fileStartTime !== null
          ? ` (${formatClockTime(sl.fileStartTime)})`
          : '';
      const endClock =
        sl.fileEndTime !== null ? ` (${formatClockTime(sl.fileEndTime)})` : '';

      bodyHtml = `<div class="graph slice-graph" data-trim-graph="true" data-activity-id="${escapeHtml(act.id)}" data-slice-id="${escapeHtml(sl.id)}" style="--clip-color:${color}">
          <svg class="trace" viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label="${sl.elevationProfile !== null ? `Elevation profile for ${escapeHtml(sl.filename)}` : `Recorded distance for ${escapeHtml(sl.filename)}`}">
            ${renderProfileSvg(sl.elevationProfile, color, `pk-grad-${sl.id}`)}
          </svg>
          ${ovHtml}
          <div class="cut start" data-cut-start="${escapeHtml(sl.id)}" style="width:${pct(sl.trimStart)}"></div>
          <div class="cut end" data-cut-end="${escapeHtml(sl.id)}" style="width:${pct(total - sl.trimEnd)}"></div>
          ${otherUseHtml.join('')}
          <div class="snap-guide" data-snap-guide="${escapeHtml(sl.id)}"></div>
          <div class="handle" data-handle-start="${escapeHtml(sl.id)}" style="left:${pct(sl.trimStart)}">
            <b></b>
            <input type="range" data-range="start" data-activity-id="${escapeHtml(act.id)}" data-slice-id="${escapeHtml(sl.id)}" aria-label="Start trim position for ${escapeHtml(sl.filename)} in Activity ${actIdx + 1}" min="0" max="${total.toFixed(2)}" step="${stepMeters.toFixed(2)}" value="${sl.trimStart.toFixed(2)}" aria-valuetext="${escapeHtml(formatDistance(sl.trimStart, state.imperial))}" />
          </div>
          <div class="handle" data-handle-end="${escapeHtml(sl.id)}" style="left:${pct(sl.trimEnd)}">
            <b></b>
            <input type="range" data-range="end" data-activity-id="${escapeHtml(act.id)}" data-slice-id="${escapeHtml(sl.id)}" aria-label="End trim position for ${escapeHtml(sl.filename)} in Activity ${actIdx + 1}" min="0" max="${total.toFixed(2)}" step="${stepMeters.toFixed(2)}" value="${sl.trimEnd.toFixed(2)}" aria-valuetext="${escapeHtml(formatDistance(sl.trimEnd, state.imperial))}" />
          </div>
        </div>
        <div class="axis">
          <span>0 ${u}${escapeHtml(startClock)}</span>
          <span>${escapeHtml(formatDistance(total / 2, state.imperial))}</span>
          <span>${escapeHtml(formatDistance(total, state.imperial))}${escapeHtml(endClock)}</span>
        </div>
        <div class="fields">
          <div class="field">
            <label for="st_${escapeHtml(sl.id)}">Start</label>
            <div class="amount">
              <input id="st_${escapeHtml(sl.id)}" data-dist="start" data-activity-id="${escapeHtml(act.id)}" data-slice-id="${escapeHtml(sl.id)}" type="number" min="0" max="${distanceNumber(total, state.imperial)}" step="0.01" value="${distanceNumber(sl.trimStart, state.imperial)}" aria-label="Start position in ${u} for ${escapeHtml(sl.filename)}" />
              <span>${u}</span>
            </div>
          </div>
          <div class="field">
            <label for="en_${escapeHtml(sl.id)}">End</label>
            <div class="amount">
              <input id="en_${escapeHtml(sl.id)}" data-dist="end" data-activity-id="${escapeHtml(act.id)}" data-slice-id="${escapeHtml(sl.id)}" type="number" min="0" max="${distanceNumber(total, state.imperial)}" step="0.01" value="${distanceNumber(sl.trimEnd, state.imperial)}" aria-label="End position in ${u} for ${escapeHtml(sl.filename)}" />
              <span>${u}</span>
            </div>
          </div>
        </div>`;
    }

    return `<div class="slice-box" style="--clip-color:${color}">
      <div class="slice-head">
        <div class="slice-meta">
          <span class="type-tag">${escapeHtml(sl.format)}</span>
          <strong>${escapeHtml(sl.filename)}</strong>
          <span class="small muted" data-slice-summary="${escapeHtml(sl.id)}">${escapeHtml(formatDistance(sl.keptDistance, state.imperial))}${escapeHtml(timeRange)}</span>
        </div>
        <button type="button" class="icon" data-remove-slice="${escapeHtml(sl.id)}" data-activity-id="${escapeHtml(act.id)}" aria-label="Remove ${escapeHtml(sl.filename)} from Activity ${actIdx + 1}" title="Remove from this activity">
          ${icon('close', 15)}
        </button>
      </div>
      ${bodyHtml}
    </div>`;
  }

  function renderActivityCard(
    act: OutputActivityResult,
    actIdx: number,
    p: PipelineResult,
  ): string {
    const color = activityColor(actIdx);
    const hasOverlaps = act.overlaps.length > 0;
    const badgeHtml = hasOverlaps
      ? `<span class="badge warn">${icon('alert', 13)}Overlap</span>`
      : act.slices.length > 1
        ? `<span class="badge">${icon('join', 13)}${act.slices.length} sections joined</span>`
        : act.slices.length === 1
          ? `<span class="badge">1 section</span>`
          : `<span class="badge neutral">Empty</span>`;

    let subtitle: string;
    if (act.slices.length === 0) {
      subtitle = 'No sections added yet';
    } else {
      const durText = formatDuration(act.durationMs);
      const clockRange =
        act.startTime !== null && act.endTime !== null
          ? ` · ${formatClockTime(act.startTime)}–${formatClockTime(act.endTime)}`
          : '';
      subtitle = `${durText}${clockRange}`;
    }

    let slicesHtml: string;
    if (act.slices.length === 0) {
      slicesHtml = `<div class="act-empty">No files added yet. Pull in data from any input file below to build Activity ${actIdx + 1}.</div>`;
    } else {
      slicesHtml = act.slices
        .map((sl, sIdx) => {
          let connectorHtml = '';
          if (sIdx < act.slices.length - 1) {
            const tr = act.transitions[sIdx];
            if (tr !== undefined && tr.type === 'overlap') {
              const showSec =
                tr.overlapStartTime !== null &&
                tr.overlapEndTime !== null &&
                (tr.overlapEndTime - tr.overlapStartTime < 60000 ||
                  formatClockTime(tr.overlapStartTime) ===
                    formatClockTime(tr.overlapEndTime));
              const startStr =
                tr.overlapStartTime !== null
                  ? formatClockTime(tr.overlapStartTime, showSec)
                  : '';
              const endStr =
                tr.overlapEndTime !== null
                  ? formatClockTime(tr.overlapEndTime, showSec)
                  : '';
              const midStr =
                tr.midpointTime !== null
                  ? formatClockTime(tr.midpointTime, showSec)
                  : '';
              const clockSpan =
                startStr && endStr ? ` (${startStr}–${endStr})` : '';
              const hasAnySnap =
                tr.overlapPrevEndDist !== null ||
                tr.overlapNextStartDist !== null ||
                (tr.midpointPrevDist !== null && tr.midpointNextDist !== null);
              connectorHtml = `<div class="overlap-bar" role="status">
                <div class="flex between wrap" style="gap:6px">
                  <span class="flex" style="gap:6px">${icon('alert', 15)}<strong>${escapeHtml(tr.label)}${escapeHtml(clockSpan)}</strong></span>
                  <span class="small">${hasAnySnap ? 'Trim either file or snap handoff:' : 'Trim either file or remove one section.'}</span>
                </div>
                ${
                  hasAnySnap
                    ? `<div class="overlap-actions">
                  ${tr.overlapPrevEndDist !== null ? `<button type="button" class="chip" data-resolve-overlap="trimA" data-activity-id="${escapeHtml(act.id)}" data-prev-slice="${escapeHtml(tr.prevSliceId)}" data-next-slice="${escapeHtml(tr.nextSliceId)}">Trim earlier to ${escapeHtml(startStr)}</button>` : ''}
                  ${tr.overlapNextStartDist !== null ? `<button type="button" class="chip" data-resolve-overlap="trimB" data-activity-id="${escapeHtml(act.id)}" data-prev-slice="${escapeHtml(tr.prevSliceId)}" data-next-slice="${escapeHtml(tr.nextSliceId)}">Trim later from ${escapeHtml(endStr)}</button>` : ''}
                  ${tr.midpointPrevDist !== null && tr.midpointNextDist !== null ? `<button type="button" class="chip" data-resolve-overlap="mid" data-activity-id="${escapeHtml(act.id)}" data-prev-slice="${escapeHtml(tr.prevSliceId)}" data-next-slice="${escapeHtml(tr.nextSliceId)}">Meet at ${escapeHtml(midStr)}</button>` : ''}
                </div>`
                    : ''
                }
              </div>`;
            } else if (tr !== undefined) {
              connectorHtml = `<div class="connector"><span>${escapeHtml(tr.label)}</span></div>`;
            }
          }
          return renderSliceBox(act, actIdx, sl, p) + connectorHtml;
        })
        .join('');
    }

    const pullButtonsHtml = p.files
      .map(
        (entry) =>
          `<button type="button" class="chip dashed" data-add-slice-file="${escapeHtml(entry.id)}" data-activity-id="${escapeHtml(act.id)}">${icon('plus', 13)} ${escapeHtml(entry.repaired.filename)}</button>`,
      )
      .join('');

    return `<div class="act-card" data-activity-card="${escapeHtml(act.id)}">
      <div class="act-head">
        <div class="act-title">
          <span class="act-num" style="background:${color}">${actIdx + 1}</span>
          <div style="min-width:0">
            <strong>Activity ${actIdx + 1} · <span data-activity-kept="${escapeHtml(act.id)}">${escapeHtml(formatDistance(act.keptDistance, state.imperial))}</span></strong>
            <span class="small muted act-sub" data-activity-sub="${escapeHtml(act.id)}">${escapeHtml(subtitle)}</span>
          </div>
        </div>
        <div class="flex act-actions">
          ${badgeHtml}
          ${p.activities.length > 1 ? `<button type="button" class="icon" data-remove-activity="${escapeHtml(act.id)}" aria-label="Remove Activity ${actIdx + 1}" title="Remove Activity ${actIdx + 1}">${icon('close', 15)}</button>` : ''}
        </div>
      </div>
      ${slicesHtml}
      <div class="pull-bar">
        <span class="pull-label">Pull in data from:</span>
        ${pullButtonsHtml}
      </div>
    </div>`;
  }

  function renderTrimStep(): string {
    const p = state.pipeline;
    const outCount = p.nonEmptyActivities.length;
    const keptText = formatDistance(p.keptDistance, state.imperial);

    const trimSectionHtml = `<section>
      <div class="flex between wrap">
        <div class="flex wrap" style="gap:10px">
          <div class="big accent"><span data-kept>${escapeHtml(keptText)}</span> <small>total kept</small></div>
          <span class="badge">${escapeHtml(plural(outCount, 'output activity', 'output activities'))}</span>
        </div>
        <button type="button" class="small-link" id="resetTrim">${icon('reset', 15)} Reset</button>
      </div>
      ${renderInputFilesPool(p)}
      ${p.activities.map((act, idx) => renderActivityCard(act, idx, p)).join('')}
      <button type="button" class="add-act-btn" id="addActivityBtn">
        ${icon('plus', 16)} Add another output activity
      </button>
    </section>`;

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

  function renderExportFilename(act: OutputActivityResult): string {
    const ext = state.exportFormat.toLowerCase();
    if (state.editingActivityId === act.id) {
      return `<span class="filename-editor" data-filename-editor="${escapeHtml(act.id)}">
        <span class="filename-field">
          <input
            type="text"
            class="filename-input"
            data-filename-input="${escapeHtml(act.id)}"
            value="${escapeHtml(state.editingDraft)}"
            aria-label="Edit filename base name (extension .${escapeHtml(ext)} preserved)"
            autocomplete="off"
            spellcheck="false"
          />
          <span class="filename-ext" aria-hidden="true">.${escapeHtml(ext)}</span>
        </span>
        <button type="button" class="icon-inline confirm" data-save-filename="${escapeHtml(act.id)}" aria-label="Save filename" title="Save filename">${icon('check', 14)}</button>
        <button type="button" class="icon-inline cancel" data-cancel-filename="${escapeHtml(act.id)}" aria-label="Cancel filename edit" title="Cancel edit">${icon('close', 14)}</button>
      </span>`;
    }

    return `<span class="filename-display">
      <strong class="export-filename" data-export-filename="${escapeHtml(act.id)}">${escapeHtml(act.outputFilename)}</strong>
      <button type="button" class="icon-inline" data-edit-filename="${escapeHtml(act.id)}" aria-label="Edit filename for ${escapeHtml(act.outputFilename)}" title="Edit filename">${icon('edit', 14)}</button>
    </span>`;
  }

  function renderExportStep(): string {
    const p = state.pipeline;
    const firstFormat = p.files[0]?.raw.format ?? 'FIT';
    const lost = p.lostStreams;
    const preserved = p.activeStreams.filter((k) => !lost.includes(k));
    const nonEmpty = p.nonEmptyActivities;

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

    let outputSummaryHtml: string;
    if (nonEmpty.length === 1) {
      const act = nonEmpty[0];
      const keptText = formatDistance(act.exportDistance, state.imperial);
      const sizeText = formatFileSize(act.estimatedBytes);
      const pauses = act.transitions.filter((t) => t.type === 'pause');
      const pauseSummary =
        pauses.length === 1
          ? ` · ${pauses[0].label.replace(' preserved', ' kept')}`
          : pauses.length > 1
            ? ` · ${pauses.length} pauses kept`
            : '';

      outputSummaryHtml = `<div class="output">
        <div class="flex between wrap output-head">
          ${renderExportFilename(act)}
          <span class="small muted">${escapeHtml(sizeText)}</span>
        </div>
        <p class="small">${escapeHtml(keptText)} · ${plural(p.selectedFixCount, 'fix', 'fixes')} applied${escapeHtml(pauseSummary)}</p>
        <p class="small muted">Included data · ${escapeHtml(formatListEn(preserved) || 'Track only')}</p>
      </div>`;
    } else {
      const cardsHtml = nonEmpty
        .map((act, idx) => {
          const color = activityColor(idx);
          const distText = formatDistance(act.exportDistance, state.imperial);
          const durText = formatDuration(act.durationMs);
          const sizeText = formatFileSize(act.estimatedBytes);
          const sourceDesc = act.slices
            .map((sl) =>
              sl.canTrimByDistance
                ? `${sl.filename} (${distanceNumber(sl.trimStart, state.imperial)}–${formatDistance(sl.trimEnd, state.imperial)})`
                : `${sl.filename} (full recording)`,
            )
            .join(' + ');

          return `<div class="export-card">
            <div class="grow">
              <div class="flex wrap export-card-head" style="gap:7px">
                <span class="act-num sm" style="background:${color}">${idx + 1}</span>
                <span class="type-tag">${escapeHtml(state.exportFormat)}</span>
                ${renderExportFilename(act)}
                <span class="small muted">${escapeHtml(sizeText)}</span>
              </div>
              <p>${escapeHtml(distText)} · ${escapeHtml(durText)} · From ${escapeHtml(sourceDesc)}</p>
            </div>
            <button type="button" class="btn sm" data-download-activity="${escapeHtml(act.id)}">${icon('download', 14)} Download</button>
          </div>`;
        })
        .join('');

      outputSummaryHtml = `<div class="export-list">${cardsHtml}</div>
        <div class="output">
          <div class="flex between wrap">
            <strong>${escapeHtml(p.zipFilename)}</strong>
            <span class="small muted">${escapeHtml(formatFileSize(p.totalEstimatedBytes))}</span>
          </div>
          <p class="small">${plural(nonEmpty.length, 'activity', 'activities')} · ${escapeHtml(formatDistance(p.exportDistance, state.imperial))} total · ${plural(p.selectedFixCount, 'fix', 'fixes')} applied</p>
          <p class="small muted">Included data · ${escapeHtml(formatListEn(preserved) || 'Track only')}</p>
        </div>`;
    }

    return `<h2>Output format</h2>
      ${formatsHtml}
      ${outputSummaryHtml}
      ${lossWarnings.length > 0 ? lossWarnings.map((w) => renderAlert(w)).join('') : ''}`;
  }

  function renderFooter(): string {
    if (state.loadedFiles.length === 0 || state.loading !== null) return '';
    const p = state.pipeline;
    const outCount = p.nonEmptyActivities.length;
    const left =
      state.step > 0
        ? `<button type="button" class="small-link" data-step="${state.step - 1}">${icon('back', 16)} Back</button>`
        : `<span class="small muted">${p.files.length > 1 ? `${plural(p.files.length, 'file')} loaded` : 'Ready to edit'}</span>`;

    let right: string;
    if (state.step === 3) {
      const label =
        outCount > 1
          ? `Download all (.zip)`
          : `Download .${state.exportFormat}`;
      right = `<div class="foot-actions">
        <button type="button" class="btn" id="startOverBtn">${icon('reset', 16)}Start over</button>
        <button type="button" class="btn primary" id="downloadBtn" ${outCount === 0 ? 'disabled' : ''}>${icon('download', 17)}${escapeHtml(label)}</button>
      </div>`;
    } else {
      const nextStepIdx = state.step + 1;
      const disabledNext = nextStepIdx === 3 && outCount === 0;
      right = `<button type="button" class="btn primary" data-step="${nextStepIdx}" ${disabledNext ? 'disabled' : ''}>${['Review repairs', 'Trim & Join', 'Review export'][state.step]}${icon('next', 17)}</button>`;
    }

    return `<footer class="foot">${left}${right}</footer>`;
  }

  function focusSelectorForElement(el: Element | null): string | null {
    if (!(el instanceof HTMLElement) || !screen.contains(el)) return null;
    if (el.id) return `#${el.id}`;
    if (el.dataset.unit) return `[data-unit="${el.dataset.unit}"]`;
    if (el.dataset.stream) return `[data-stream="${el.dataset.stream}"]`;
    if (el.dataset.fix) return `[data-fix="${cssEscape(el.dataset.fix)}"]`;
    if (el.dataset.editFilename) {
      return `[data-edit-filename="${cssEscape(el.dataset.editFilename)}"]`;
    }
    if (el.dataset.downloadActivity) {
      return `[data-download-activity="${cssEscape(el.dataset.downloadActivity)}"]`;
    }
    if (el.dataset.step) return `[data-step="${cssEscape(el.dataset.step)}"]`;
    if (
      el instanceof HTMLInputElement &&
      el.dataset.range &&
      el.dataset.sliceId
    ) {
      return `input[data-range="${el.dataset.range}"][data-slice-id="${cssEscape(el.dataset.sliceId)}"]`;
    }
    if (el instanceof HTMLInputElement && el.name === 'exportFormat') {
      return `input[name="exportFormat"][value="${state.exportFormat}"]`;
    }
    return null;
  }

  function render(focusSelector: string | null = null): void {
    applyTheme();
    const restoreRef =
      focusSelector ?? focusSelectorForElement(document.activeElement);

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

    bindTrimGraphs();

    if (restoreRef !== null) {
      const target = screen.querySelector(restoreRef);
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });
    }
  }

  function findMutableSlice(
    activityId: string | undefined,
    sliceId: string | undefined,
  ): { act: MutableActivity; sl: MutableSlice } | null {
    if (activityId !== undefined && sliceId !== undefined) {
      const act = state.activities.find((a) => a.id === activityId);
      const sl = act?.slices.find((s) => s.id === sliceId);
      if (act !== undefined && sl !== undefined) return { act, sl };
    }
    const firstAct = state.activities[0];
    const firstSl = firstAct?.slices[0];
    if (firstAct !== undefined && firstSl !== undefined) {
      return { act: firstAct, sl: firstSl };
    }
    return null;
  }

  function updateSliceTrimDom(
    activityId: string,
    sliceId: string,
    side: TrimSide,
    meters: number,
  ): void {
    const found = findMutableSlice(activityId, sliceId);
    if (found === null) return;
    const { act, sl } = found;

    const compActBefore = state.pipeline.activities.find(
      (a) => a.id === act.id,
    );
    const compSlBefore = compActBefore?.slices.find((s) => s.id === sl.id);
    if (compSlBefore === undefined || !compSlBefore.canTrimByDistance) return;

    const total = compSlBefore.totalDistance;
    const minKeep = compSlBefore.minRetainedMeters;

    if (side === 'start') {
      sl.trimStart = Math.max(0, Math.min(meters, sl.trimEnd - minKeep));
    } else {
      sl.trimEnd = Math.min(total, Math.max(meters, sl.trimStart + minKeep));
    }

    recompute(false);

    const compAct = state.pipeline.activities.find((a) => a.id === act.id);
    const compSl = compAct?.slices.find((s) => s.id === sl.id);
    if (compAct === undefined || compSl === undefined) return;

    const pct = (m: number): string =>
      total > 0 ? `${((m / total) * 100).toFixed(4)}%` : '0%';
    const escId = cssEscape(sl.id);

    const hStart = screen.querySelector(`[data-handle-start="${escId}"]`);
    const hEnd = screen.querySelector(`[data-handle-end="${escId}"]`);
    const cStart = screen.querySelector(`[data-cut-start="${escId}"]`);
    const cEnd = screen.querySelector(`[data-cut-end="${escId}"]`);

    if (hStart instanceof HTMLElement)
      hStart.style.left = pct(compSl.trimStart);
    if (hEnd instanceof HTMLElement) hEnd.style.left = pct(compSl.trimEnd);
    if (cStart instanceof HTMLElement)
      cStart.style.width = pct(compSl.trimStart);
    if (cEnd instanceof HTMLElement) {
      cEnd.style.width = pct(total - compSl.trimEnd);
    }

    const rStart = screen.querySelector(
      `input[data-range="start"][data-slice-id="${escId}"]`,
    );
    const rEnd = screen.querySelector(
      `input[data-range="end"][data-slice-id="${escId}"]`,
    );
    if (rStart instanceof HTMLInputElement) {
      rStart.value = compSl.trimStart.toFixed(2);
      rStart.setAttribute(
        'aria-valuetext',
        formatDistance(compSl.trimStart, state.imperial),
      );
    }
    if (rEnd instanceof HTMLInputElement) {
      rEnd.value = compSl.trimEnd.toFixed(2);
      rEnd.setAttribute(
        'aria-valuetext',
        formatDistance(compSl.trimEnd, state.imperial),
      );
    }

    const iStart = screen.querySelector(
      `input[data-dist="start"][data-slice-id="${escId}"]`,
    );
    const iEnd = screen.querySelector(
      `input[data-dist="end"][data-slice-id="${escId}"]`,
    );
    if (
      iStart instanceof HTMLInputElement &&
      document.activeElement !== iStart
    ) {
      iStart.value = distanceNumber(compSl.trimStart, state.imperial);
    }
    if (iEnd instanceof HTMLInputElement && document.activeElement !== iEnd) {
      iEnd.value = distanceNumber(compSl.trimEnd, state.imperial);
    }

    const sliceSum = screen.querySelector(`[data-slice-summary="${escId}"]`);
    if (sliceSum !== null) {
      const timeRange =
        compSl.startTime !== null && compSl.endTime !== null
          ? ` · ${formatClockTime(compSl.startTime)}–${formatClockTime(compSl.endTime)}`
          : '';
      sliceSum.textContent = `${formatDistance(compSl.keptDistance, state.imperial)}${timeRange}`;
    }

    const actKept = screen.querySelector(
      `[data-activity-kept="${cssEscape(act.id)}"]`,
    );
    if (actKept !== null) {
      actKept.textContent = formatDistance(
        compAct.keptDistance,
        state.imperial,
      );
    }

    const actSub = screen.querySelector(
      `[data-activity-sub="${cssEscape(act.id)}"]`,
    );
    if (actSub !== null) {
      const durText = formatDuration(compAct.durationMs);
      const clockRange =
        compAct.startTime !== null && compAct.endTime !== null
          ? ` · ${formatClockTime(compAct.startTime)}–${formatClockTime(compAct.endTime)}`
          : '';
      actSub.textContent = `${durText}${clockRange}`;
    }

    const totalKept = screen.querySelector('[data-kept]');
    if (totalKept !== null) {
      totalKept.textContent = formatDistance(
        state.pipeline.keptDistance,
        state.imperial,
      );
    }

    const heroDesc = screen.querySelector('[data-hero-desc]');
    if (heroDesc !== null && state.step === 2) {
      heroDesc.textContent = `${plural(state.loadedFiles.length, 'input file')} → ${plural(state.pipeline.nonEmptyActivities.length, 'output activity', 'output activities')} · ${formatDistance(state.pipeline.keptDistance, state.imperial)} kept`;
    }

    const covSeg = screen.querySelector(`[data-cov-slice="${escId}"]`);
    if (covSeg instanceof HTMLElement && total > 0) {
      const leftPct = (compSl.trimStart / total) * 100;
      const widthPct = Math.max(
        2,
        ((compSl.trimEnd - compSl.trimStart) / total) * 100,
      );
      covSeg.style.left = `${leftPct.toFixed(2)}%`;
      covSeg.style.width = `${widthPct.toFixed(2)}%`;
      const actNum = covSeg.dataset.covActivity ?? '1';
      covSeg.title = `Activity ${actNum}: ${distanceNumber(compSl.trimStart, state.imperial)}–${formatDistance(compSl.trimEnd, state.imperial)}`;
    }

    const otherUses = screen.querySelectorAll(`[data-other-slice="${escId}"]`);
    if (total > 0) {
      const leftPct = (compSl.trimStart / total) * 100;
      const widthPct = Math.max(
        1,
        ((compSl.trimEnd - compSl.trimStart) / total) * 100,
      );
      for (const bar of otherUses) {
        if (bar instanceof HTMLElement) {
          bar.style.left = `${leftPct.toFixed(2)}%`;
          bar.style.width = `${widthPct.toFixed(2)}%`;
        }
      }
    }
  }

  function bindTrimGraphs(): void {
    const graphs = screen.querySelectorAll('[data-trim-graph="true"]');
    for (const node of graphs) {
      if (!(node instanceof HTMLElement)) continue;
      const activityId = node.dataset.activityId;
      const sliceId = node.dataset.sliceId;
      if (activityId === undefined || sliceId === undefined) continue;

      const compAct = state.pipeline.activities.find(
        (a) => a.id === activityId,
      );
      const compSl = compAct?.slices.find((s) => s.id === sliceId);
      if (compSl === undefined || !compSl.canTrimByDistance) continue;

      const total = compSl.totalDistance;
      const minKeep = compSl.minRetainedMeters;
      const snapTargets = compSl.snapTargets;
      let dragging: TrimSide | null = null;
      let activePointerId: number | null = null;

      const setSnapVisual = (
        side: TrimSide | null,
        snappedMeters: number | null,
      ): void => {
        const escId = cssEscape(sliceId);
        const guide = node.querySelector(`[data-snap-guide="${escId}"]`);
        const hStart = node.querySelector(`[data-handle-start="${escId}"]`);
        const hEnd = node.querySelector(`[data-handle-end="${escId}"]`);
        if (hStart instanceof HTMLElement) {
          hStart.classList.toggle(
            'snapped',
            side === 'start' && snappedMeters !== null,
          );
        }
        if (hEnd instanceof HTMLElement) {
          hEnd.classList.toggle(
            'snapped',
            side === 'end' && snappedMeters !== null,
          );
        }
        if (guide instanceof HTMLElement) {
          if (snappedMeters !== null && total > 0) {
            guide.style.left = `${((snappedMeters / total) * 100).toFixed(4)}%`;
            guide.classList.add('active');
          } else {
            guide.classList.remove('active');
          }
        }
      };

      const posToMeters = (
        clientX: number,
      ): { meters: number; width: number } => {
        const rect = node.getBoundingClientRect();
        const width = Math.max(1, rect.width);
        const frac = Math.max(0, Math.min(1, (clientX - rect.left) / width));
        return { meters: frac * total, width };
      };

      const applyDraggedPos = (
        side: TrimSide,
        clientX: number,
        pointerType: string,
      ): void => {
        const found = findMutableSlice(activityId, sliceId);
        if (found === null) return;
        const { meters: rawMeters, width } = posToMeters(clientX);
        const snapPx = pointerType === 'touch' ? 14 : 10;
        const thresholdMeters = (snapPx / width) * total;
        const oppositeBound =
          side === 'start' ? found.sl.trimEnd : found.sl.trimStart;
        const { meters, snappedTo } = snapTrimDistance(
          rawMeters,
          side,
          total,
          minKeep,
          oppositeBound,
          snapTargets,
          thresholdMeters,
        );
        updateSliceTrimDom(activityId, sliceId, side, meters);
        setSnapVisual(side, snappedTo !== null ? meters : null);
      };

      const finishDrag = (e: PointerEvent): void => {
        if (dragging === null || e.pointerId !== activePointerId) return;
        try {
          if (node.hasPointerCapture(e.pointerId)) {
            node.releasePointerCapture(e.pointerId);
          }
        } catch {
          // Ignore pointer capture release errors on detached/unsupported targets
        }
        dragging = null;
        activePointerId = null;
        setSnapVisual(null, null);
        window.removeEventListener('pointermove', onWindowMove);
        window.removeEventListener('pointerup', finishDrag);
        window.removeEventListener('pointercancel', finishDrag);
        // Full re-render refreshes overlap shading, handoff controls, and activity badges
        render();
      };

      const onWindowMove = (e: PointerEvent): void => {
        if (dragging === null || e.pointerId !== activePointerId) return;
        e.preventDefault();
        applyDraggedPos(dragging, e.clientX, e.pointerType);
      };

      node.onpointerdown = (e: PointerEvent): void => {
        if (activePointerId !== null) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        const found = findMutableSlice(activityId, sliceId);
        if (found === null) return;

        const targetEl = e.target instanceof Element ? e.target : null;
        const hitStart = targetEl?.closest('[data-handle-start]') !== null;
        const hitEnd = targetEl?.closest('[data-handle-end]') !== null;
        const { meters: m } = posToMeters(e.clientX);

        if (hitStart && !hitEnd) {
          dragging = 'start';
        } else if (hitEnd && !hitStart) {
          dragging = 'end';
        } else {
          const distStart = Math.abs(m - found.sl.trimStart);
          const distEnd = Math.abs(m - found.sl.trimEnd);
          dragging = distStart <= distEnd ? 'start' : 'end';
        }

        activePointerId = e.pointerId;
        if (e.pointerType !== 'touch') {
          const activeRange = node.querySelector(
            `input[data-range="${dragging}"]`,
          );
          if (activeRange instanceof HTMLElement) {
            activeRange.focus({ preventScroll: true });
          }
        }
        try {
          node.setPointerCapture(e.pointerId);
        } catch {
          // Window listeners below handle devices without pointer capture
        }
        window.addEventListener('pointermove', onWindowMove);
        window.addEventListener('pointerup', finishDrag);
        window.addEventListener('pointercancel', finishDrag);
        applyDraggedPos(dragging, e.clientX, e.pointerType);
      };
    }
  }

  async function handleIncomingFiles(fileList: FileList | null): Promise<void> {
    const incoming = fileList !== null ? Array.from(fileList) : [];
    if (incoming.length === 0) return;

    const controller = new AbortController();
    const added: LoadedFileEntry[] = [];
    const newErrors: string[] = [];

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
        recompute(true);
      } else {
        // Pull newly added files into Activity 1 when there is only 1 activity
        if (state.activities.length === 0) {
          recompute(true);
        } else {
          if (state.activities.length === 1) {
            for (const entry of added) {
              state.activities[0].slices.push({
                id: makeSliceId(),
                fileId: entry.raw.id,
                trimStart: 0,
                trimEnd: entry.raw.totalDistance,
              });
            }
          }
          recompute(false);
        }
      }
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

  function triggerBlobDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadSingleActivity(
    act: OutputActivityResult,
    focusSelector = '#downloadBtn',
  ): void {
    if (act.exportActivity === null) return;
    const enabledSet = new Set<StreamKey>(act.activeStreams);
    const encoded = encodeActivityFile(act.exportActivity, state.exportFormat, {
      enabledStreams: enabledSet,
      keepUnrepairedFloats: act.hasUnrepairedFloats,
    });
    const blob = new Blob([encoded.content], { type: encoded.mimeType });
    triggerBlobDownload(blob, act.outputFilename);
    state.visitedSteps.add(3);
    render(focusSelector);
    toast(`Downloaded ${act.outputFilename}`);
  }

  function performDownload(): void {
    const p = state.pipeline;
    const nonEmpty = p.nonEmptyActivities;
    if (nonEmpty.length === 0) return;

    if (nonEmpty.length === 1) {
      downloadSingleActivity(nonEmpty[0]);
      return;
    }

    // Multiple output activities -> bundle all into a client-side .zip archive
    const entries: ZipEntry[] = [];
    for (const act of nonEmpty) {
      if (act.exportActivity === null) continue;
      const enabledSet = new Set<StreamKey>(act.activeStreams);
      const encoded = encodeActivityFile(
        act.exportActivity,
        state.exportFormat,
        {
          enabledStreams: enabledSet,
          keepUnrepairedFloats: act.hasUnrepairedFloats,
        },
      );
      entries.push({
        filename: act.outputFilename,
        data: encoded.content,
      });
    }

    if (entries.length === 0) return;
    const zipBytes = createZipArchive(entries);
    const blob = new Blob([zipBytes], { type: 'application/zip' });
    triggerBlobDownload(blob, p.zipFilename);

    state.visitedSteps.add(3);
    render('#downloadBtn');
    toast(`Downloaded ${p.zipFilename}`);
  }

  function addSliceToActivity(activityId: string, fileId: string): void {
    const act = state.activities.find((a) => a.id === activityId);
    const fileEntry = state.pipeline.files.find((f) => f.id === fileId);
    if (act === undefined || fileEntry === undefined) return;

    const total = fileEntry.repaired.totalDistance;
    const range = findLargestUnusedRange(fileId, total, state.activities);
    act.slices.push({
      id: makeSliceId(),
      fileId,
      trimStart: range.trimStart,
      trimEnd: range.trimEnd,
    });
    recompute(false);
    render();
    const actNum = state.activities.indexOf(act) + 1;
    toast(`Added ${fileEntry.repaired.filename} to Activity ${actNum}`);
  }

  function addNewActivity(): void {
    const files = state.pipeline.files;
    if (files.length === 0) return;

    const newAct: MutableActivity = { id: makeActivityId(), slices: [] };
    state.activities.push(newAct);

    // Convenience: if 1 input file and Activity 1 holds 1 untrimmed full-range slice, split 50/50
    if (files.length === 1) {
      const onlyFile = files[0];
      const total = onlyFile.repaired.totalDistance;
      const firstAct = state.activities[0];
      const firstSl = firstAct?.slices[0];
      const canSplitHalf =
        state.activities.length === 2 &&
        firstAct !== undefined &&
        firstAct.slices.length === 1 &&
        firstSl !== undefined &&
        firstSl.fileId === onlyFile.id &&
        total > 0 &&
        firstSl.trimStart <= 0.01 &&
        firstSl.trimEnd >= total - 0.01;

      if (canSplitHalf && firstSl !== undefined) {
        const half = total / 2;
        firstSl.trimEnd = half;
        newAct.slices.push({
          id: makeSliceId(),
          fileId: onlyFile.id,
          trimStart: half,
          trimEnd: total,
        });
        recompute(false);
        render();
        toast(
          `Split ${onlyFile.repaired.filename} across Activity 1 and Activity 2`,
        );
        return;
      }

      const range = findLargestUnusedRange(
        onlyFile.id,
        total,
        state.activities,
      );
      newAct.slices.push({
        id: makeSliceId(),
        fileId: onlyFile.id,
        trimStart: range.trimStart,
        trimEnd: range.trimEnd,
      });
      recompute(false);
      render();
      toast(
        `Added Activity ${state.activities.length} from ${onlyFile.repaired.filename}`,
      );
      return;
    }

    recompute(false);
    render();
    toast(`Added Activity ${state.activities.length}`);
  }

  function resolveOverlap(
    activityId: string,
    prevSliceId: string,
    nextSliceId: string,
    mode: OverlapResolveMode,
  ): void {
    const compAct = state.pipeline.activities.find((a) => a.id === activityId);
    const tr = compAct?.transitions.find(
      (t) => t.prevSliceId === prevSliceId && t.nextSliceId === nextSliceId,
    );
    const mutAct = state.activities.find((a) => a.id === activityId);
    if (compAct === undefined || tr === undefined || mutAct === undefined) {
      return;
    }
    const prevSl = mutAct.slices.find((s) => s.id === prevSliceId);
    const nextSl = mutAct.slices.find((s) => s.id === nextSliceId);
    if (prevSl === undefined || nextSl === undefined) return;

    if (mode === 'trimA' && tr.overlapPrevEndDist !== null) {
      prevSl.trimEnd = tr.overlapPrevEndDist;
      recompute(false);
      render();
      toast(`Trimmed first section to ${formatClockTime(tr.overlapStartTime)}`);
    } else if (mode === 'trimB' && tr.overlapNextStartDist !== null) {
      nextSl.trimStart = tr.overlapNextStartDist;
      recompute(false);
      render();
      toast(
        `Trimmed second section from ${formatClockTime(tr.overlapEndTime)}`,
      );
    } else if (
      mode === 'mid' &&
      tr.midpointPrevDist !== null &&
      tr.midpointNextDist !== null
    ) {
      prevSl.trimEnd = tr.midpointPrevDist;
      nextSl.trimStart = tr.midpointNextDist;
      recompute(false);
      render();
      toast(`Handoff set at ${formatClockTime(tr.midpointTime)}`);
    }
  }

  function startOver(): void {
    state.loading?.controller.abort();
    state.loading = null;
    dragDepth = 0;
    document.getElementById('dropZone')?.classList.remove('drag');
    nextFileUid = 1;
    nextActivityUid = 1;
    nextSliceUid = 1;
    state.step = 0;
    state.visitedSteps = new Set([0]);
    state.loadedFiles = [];
    state.selectedRepairIds = new Set();
    state.disabledStreams = new Set();
    state.activities = [];
    state.exportFormat = 'FIT';
    state.editingActivityId = null;
    state.editingInitialBaseName = '';
    state.editingDraft = '';
    deferBlurRender = false;
    needsDeferredRender = false;
    state.errors = [];
    fileInput.value = '';
    hideToast();
    recompute(true);
    render('#stepHeading');
    const heading = document.getElementById('stepHeading');
    if (heading !== null && heading.getBoundingClientRect().top < 0) {
      heading.scrollIntoView({ block: 'start' });
    }
    toast('Started over');
  }

  function clearFilenameEditState(): void {
    state.editingActivityId = null;
    state.editingInitialBaseName = '';
    state.editingDraft = '';
    deferBlurRender = false;
    needsDeferredRender = false;
  }

  function getActiveFilenameInputValue(actId: string): string {
    const input = screen.querySelector(
      `input[data-filename-input="${cssEscape(actId)}"]`,
    );
    if (input instanceof HTMLInputElement) {
      return input.value;
    }
    return state.editingDraft;
  }

  function startFilenameEdit(actId: string): void {
    const act = state.pipeline.nonEmptyActivities.find((a) => a.id === actId);
    if (act === undefined) return;
    state.editingActivityId = actId;
    state.editingInitialBaseName = act.outputBaseName;
    state.editingDraft = act.outputBaseName;
    needsDeferredRender = false;
    const inputSel = `input[data-filename-input="${cssEscape(actId)}"]`;
    render(inputSel);
    const input = screen.querySelector(inputSel);
    if (input instanceof HTMLInputElement) {
      input.focus({ preventScroll: true });
      if (typeof input.select === 'function') {
        input.select();
      }
    }
  }

  function commitFilenameValue(
    actId: string,
    rawValue: string,
  ): { filename: string; changed: boolean; reverted: boolean } {
    const prevAct = state.pipeline.nonEmptyActivities.find(
      (a) => a.id === actId,
    );
    const prevFilename = prevAct?.outputFilename ?? '';
    const initialBase = state.editingInitialBaseName;
    state.editingActivityId = null;
    state.editingInitialBaseName = '';
    state.editingDraft = '';

    const mutAct = state.activities.find((a) => a.id === actId);
    if (mutAct === undefined) {
      return { filename: prevFilename, changed: false, reverted: false };
    }

    if (rawValue === initialBase) {
      return { filename: prevFilename, changed: false, reverted: false };
    }

    const sanitized = sanitizeExportBaseName(rawValue);
    if (sanitized.length === 0) {
      return { filename: prevFilename, changed: false, reverted: true };
    }

    mutAct.customBaseName = sanitized;
    recompute(false);
    const updatedAct = state.pipeline.nonEmptyActivities.find(
      (a) => a.id === actId,
    );
    const nextFilename = updatedAct?.outputFilename ?? prevFilename;
    return {
      filename: nextFilename,
      changed: nextFilename !== prevFilename,
      reverted: false,
    };
  }

  function commitFilenameEdit(
    actId: string,
    rawValue: string,
    focusSelector: string | null = `[data-edit-filename="${cssEscape(actId)}"]`,
  ): void {
    const result = commitFilenameValue(actId, rawValue);
    needsDeferredRender = false;
    render(focusSelector);
    if (result.reverted && result.filename) {
      announce(`Kept filename ${result.filename}`);
    } else if (result.changed && result.filename) {
      announce(`Filename updated to ${result.filename}`);
    }
  }

  function cancelFilenameEdit(actId: string): void {
    const currentAct = state.pipeline.nonEmptyActivities.find(
      (a) => a.id === actId,
    );
    clearFilenameEditState();
    render(`[data-edit-filename="${cssEscape(actId)}"]`);
    if (currentAct !== undefined) {
      announce(`Kept filename ${currentAct.outputFilename}`);
    }
  }

  function commitPendingFilenameEditIfActive(): void {
    if (state.editingActivityId === null) return;
    const actId = state.editingActivityId;
    commitFilenameValue(actId, getActiveFilenameInputValue(actId));
  }

  function goToStep(nextStep: number): void {
    if (!Number.isInteger(nextStep) || nextStep < 0 || nextStep >= STEPS.length)
      return;
    if (nextStep > 0 && state.loadedFiles.length === 0) return;
    if (nextStep === 3 && state.pipeline.nonEmptyActivities.length === 0)
      return;
    hideToast();
    commitPendingFilenameEditIfActive();
    needsDeferredRender = false;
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

  // Drag & drop anywhere over #app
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
      commitPendingFilenameEditIfActive();
      clearFilenameEditState();
      hideToast();
      state.step = 0;
      void handleIncomingFiles(dropped);
    }
  });

  // Live keyboard range slider input and inline filename draft tracking
  screen.addEventListener('input', (e: Event) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;
    if (t.dataset.filenameInput !== undefined) {
      if (state.editingActivityId === t.dataset.filenameInput) {
        state.editingDraft = t.value;
      }
      return;
    }
    if (isTrimSide(t.dataset.range)) {
      const found = findMutableSlice(t.dataset.activityId, t.dataset.sliceId);
      if (found === null) return;
      updateSliceTrimDom(
        found.act.id,
        found.sl.id,
        t.dataset.range,
        Number(t.value),
      );
    }
  });

  // Inline filename editor keyboard controls (Enter commits, Escape cancels)
  screen.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (state.editingActivityId === null) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    const actId = state.editingActivityId;
    const isInput =
      t instanceof HTMLInputElement && t.dataset.filenameInput === actId;
    if (isInput && e.key === 'Enter') {
      e.preventDefault();
      commitFilenameEdit(actId, t.value);
      return;
    }
    if (
      e.key === 'Escape' &&
      (isInput ||
        t.closest(`[data-filename-editor="${cssEscape(actId)}"]`) !== null)
    ) {
      e.preventDefault();
      cancelFilenameEdit(actId);
    }
  });

  // Coordinate pointer interactions outside the active filename editor so blur
  // does not detach clicked buttons/radios before their click/change fires.
  screen.addEventListener('mousedown', (e: MouseEvent) => {
    if (e.button !== 0) return;
    if (state.editingActivityId === null) return;
    const rawTarget = e.target;
    if (!(rawTarget instanceof Element)) return;

    if (
      rawTarget.closest('[data-save-filename], [data-cancel-filename]') !== null
    ) {
      e.preventDefault();
      return;
    }

    if (
      rawTarget.closest('[data-filename-editor]') === null &&
      rawTarget.closest('button, label, input, a') !== null
    ) {
      deferBlurRender = true;
      if (typeof window.addEventListener === 'function') {
        window.addEventListener(
          'mouseup',
          () => {
            deferBlurRender = false;
            setTimeout(() => {
              if (needsDeferredRender) {
                needsDeferredRender = false;
                render();
              }
            }, 0);
          },
          { once: true },
        );
      }
    }
  });

  // Commit inline filename edit when focus leaves the editor
  screen.addEventListener('focusout', (e: FocusEvent) => {
    if (state.editingActivityId === null) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    const actId = state.editingActivityId;
    const editorSel = `[data-filename-editor="${cssEscape(actId)}"]`;
    const isInput =
      t instanceof HTMLInputElement && t.dataset.filenameInput === actId;
    if (!isInput && t.closest(editorSel) === null) return;

    const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
    if (related !== null && related.closest(editorSel) !== null) {
      return;
    }

    const value = isInput ? t.value : getActiveFilenameInputValue(actId);

    if (deferBlurRender) {
      commitFilenameValue(actId, value);
      needsDeferredRender = true;
      return;
    }

    const nextFocus = focusSelectorForElement(related);
    commitFilenameEdit(actId, value, nextFocus);
  });

  // Numeric Start/End inputs, range change commit, and format radio changes
  screen.addEventListener('change', (e: Event) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement)) return;

    if (isTrimSide(t.dataset.range)) {
      render();
      return;
    }

    if (isTrimSide(t.dataset.dist)) {
      const side = t.dataset.dist;
      const found = findMutableSlice(t.dataset.activityId, t.dataset.sliceId);
      if (found === null) return;
      const parsed = Number(t.value);
      if (t.value === '' || !Number.isFinite(parsed)) {
        t.value = distanceNumber(
          side === 'start' ? found.sl.trimStart : found.sl.trimEnd,
          state.imperial,
        );
        return;
      }
      const meters = parsed * unitMeters();
      const compAct = state.pipeline.activities.find(
        (a) => a.id === found.act.id,
      );
      const compSl = compAct?.slices.find((s) => s.id === found.sl.id);
      if (compSl !== undefined && compSl.canTrimByDistance) {
        const total = compSl.totalDistance;
        const minKeep = compSl.minRetainedMeters;
        if (side === 'start') {
          found.sl.trimStart = Math.max(
            0,
            Math.min(meters, found.sl.trimEnd - minKeep),
          );
        } else {
          found.sl.trimEnd = Math.min(
            total,
            Math.max(meters, found.sl.trimStart + minKeep),
          );
        }
        recompute(false);
        render();
      }
      return;
    }

    if (t.name === 'exportFormat' && isActivityFormat(t.value)) {
      commitPendingFilenameEditIfActive();
      needsDeferredRender = false;
      state.exportFormat = t.value;
      recompute(false);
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

    if (d.saveFilename !== undefined) {
      const actId = d.saveFilename;
      if (state.editingActivityId === actId) {
        commitFilenameEdit(actId, getActiveFilenameInputValue(actId));
      }
      return;
    }

    if (d.cancelFilename !== undefined) {
      if (state.editingActivityId === d.cancelFilename) {
        cancelFilenameEdit(d.cancelFilename);
      }
      return;
    }

    if (d.editFilename !== undefined) {
      commitPendingFilenameEditIfActive();
      startFilenameEdit(d.editFilename);
      return;
    }

    if (target.id !== 'startOverBtn') {
      commitPendingFilenameEditIfActive();
    }
    needsDeferredRender = false;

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
      if (
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= state.loadedFiles.length
      ) {
        return;
      }
      const removed = state.loadedFiles.splice(idx, 1)[0];
      if (removed !== undefined) {
        for (const iss of removed.issues) {
          state.selectedRepairIds.delete(iss.id);
        }
        for (const act of state.activities) {
          act.slices = act.slices.filter((s) => s.fileId !== removed.raw.id);
        }
      }
      const removedName = removed?.raw.filename.trim() || 'file';
      if (state.loadedFiles.length === 0) {
        state.step = 0;
        state.visitedSteps = new Set([0]);
        state.selectedRepairIds.clear();
        state.disabledStreams.clear();
        state.activities = [];
        state.exportFormat = 'FIT';
        recompute(true);
        render();
        toast(`Removed ${removedName}`);
        return;
      }
      if (idx === 0) {
        state.exportFormat = state.loadedFiles[0].raw.format;
      }
      // Clean up any extra empty activities, or reset to default if all became empty
      const remainingNonEmpty = state.activities.filter(
        (a) => a.slices.length > 0,
      );
      if (remainingNonEmpty.length === 0) {
        recompute(true);
      } else {
        state.activities = remainingNonEmpty;
        recompute(false);
      }
      render();
      toast(`Removed ${removedName}`);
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
      recompute(false);
      render();
      return;
    }

    if (target.id === 'applyAllFixes') {
      for (const iss of state.pipeline.allIssues) {
        state.selectedRepairIds.add(iss.id);
      }
      recompute(false);
      render();
      toast('All fixes applied');
      return;
    }

    if (target.id === 'resetTrim') {
      clearFilenameEditState();
      recompute(true);
      render('#resetTrim');
      toast('Trim & Join reset');
      return;
    }

    if (target.id === 'addActivityBtn') {
      addNewActivity();
      return;
    }

    if (d.removeActivity !== undefined) {
      if (state.activities.length <= 1) return;
      state.activities = state.activities.filter(
        (a) => a.id !== d.removeActivity,
      );
      recompute(false);
      render();
      toast('Removed output activity');
      return;
    }

    if (d.addSliceFile !== undefined && d.activityId !== undefined) {
      addSliceToActivity(d.activityId, d.addSliceFile);
      return;
    }

    if (d.removeSlice !== undefined && d.activityId !== undefined) {
      const act = state.activities.find((a) => a.id === d.activityId);
      if (act !== undefined) {
        act.slices = act.slices.filter((s) => s.id !== d.removeSlice);
        recompute(false);
        render();
        toast('Removed section from activity');
      }
      return;
    }

    if (
      isOverlapResolveMode(d.resolveOverlap) &&
      d.activityId !== undefined &&
      d.prevSlice !== undefined &&
      d.nextSlice !== undefined
    ) {
      resolveOverlap(d.activityId, d.prevSlice, d.nextSlice, d.resolveOverlap);
      return;
    }

    if (d.stream !== undefined && isStreamKey(d.stream)) {
      if (state.disabledStreams.has(d.stream)) {
        state.disabledStreams.delete(d.stream);
      } else {
        state.disabledStreams.add(d.stream);
      }
      recompute(false);
      render();
      return;
    }

    if (d.downloadActivity !== undefined) {
      const act = state.pipeline.nonEmptyActivities.find(
        (a) => a.id === d.downloadActivity,
      );
      if (act !== undefined) {
        downloadSingleActivity(
          act,
          `[data-download-activity="${cssEscape(act.id)}"]`,
        );
      }
      return;
    }

    if (target.id === 'startOverBtn') {
      startOver();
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
