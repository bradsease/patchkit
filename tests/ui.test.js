import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

/**
 * Minimal browser DOM harness to verify the compiled app.js bundle boots cleanly,
 * renders the Contour empty state, and executes core UI flows without runtime errors.
 */
function createDomHarness({ storage = new Map(), systemDark = false } = {}) {
  const listeners = new Map();
  let lastDownload = null;
  let lastBlobContent = null;
  const scrollCalls = [];

  class MockElementBase {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.attrs = {};
      this.dataset = {};
      this.style = {};
      this.classList = {
        _set: new Set(),
        add: (c) => this.classList._set.add(c),
        remove: (c) => this.classList._set.delete(c),
        contains: (c) => this.classList._set.has(c),
      };
      this._innerHTML = '';
      this.textContent = '';
      this.value = '';
      this.name = '';
      this.files = [];
      this.disabled = false;
      this._listeners = new Map();
    }
    set innerHTML(v) {
      this._innerHTML = String(v);
    }
    get innerHTML() {
      return this._innerHTML;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k.startsWith('data-')) {
        const camel = k
          .slice(5)
          .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    removeAttribute(k) {
      delete this.attrs[k];
      if (k.startsWith('data-')) {
        const camel = k
          .slice(5)
          .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        delete this.dataset[camel];
      }
    }
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    }
    getAttribute(k) {
      return this.attrs[k] ?? null;
    }
    get hidden() {
      return this.hasAttribute('hidden');
    }
    set hidden(v) {
      if (v) this.setAttribute('hidden', '');
      else this.removeAttribute('hidden');
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatch(type, event) {
      for (const fn of this._listeners.get(type) || []) {
        fn(event);
      }
    }
    contains() {
      return false;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    focus() {}
    click() {
      if (this.tagName === 'A' && this.download) {
        lastDownload = { filename: this.download, href: this.href };
      }
    }
    remove() {}
    appendChild() {}
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 600, height: 118 };
    }
  }

  class MockHtmlElement extends MockElementBase {}
  class MockInputElement extends MockHtmlElement {
    constructor(id = '') {
      super('input', id);
      this.selected = false;
    }
    select() {
      this.selected = true;
    }
  }
  class MockButtonElement extends MockHtmlElement {
    constructor(id = '') {
      super('button', id);
    }
  }
  class MockProgressElement extends MockHtmlElement {
    constructor(id = '') {
      super('progress', id);
    }
  }

  const els = {
    app: new MockHtmlElement('div', 'app'),
    screen: new MockHtmlElement('main', 'screen'),
    toast: new MockHtmlElement('div', 'toast'),
    live: new MockHtmlElement('div', 'live'),
    fileInput: new MockInputElement('fileInput'),
  };
  els.toast.setAttribute('aria-hidden', 'true');
  els.toast.hidden = true;

  const docEl = new MockHtmlElement('html');
  const body = new MockHtmlElement('body');

  class MockFileReader {
    readAsArrayBuffer(file) {
      setTimeout(() => {
        if (this.onprogress) {
          this.onprogress({
            lengthComputable: true,
            loaded: file.size,
            total: file.size,
          });
        }
        this.result = file._buf;
        if (this.onload) this.onload();
      }, 0);
    }
    abort() {}
  }

  class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type || '';
      lastBlobContent = parts[0];
    }
  }

  const windowListeners = new Map();
  const scheduledTimers = new Map();
  let nextTimerId = 1;
  const unrefSetTimeout = (fn, ms = 0) => {
    const id = nextTimerId++;
    const raw = setTimeout(() => {
      scheduledTimers.delete(id);
      fn();
    }, ms);
    if (raw && typeof raw.unref === 'function') raw.unref();
    scheduledTimers.set(id, { fn, ms, raw });
    return id;
  };
  const trackedClearTimeout = (id) => {
    const entry = scheduledTimers.get(id);
    if (entry !== undefined) {
      clearTimeout(entry.raw);
      scheduledTimers.delete(id);
    } else {
      clearTimeout(id);
    }
  };
  const sandbox = {
    console,
    setTimeout: unrefSetTimeout,
    clearTimeout: trackedClearTimeout,
    requestAnimationFrame: (fn) => unrefSetTimeout(fn, 0),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    DataView,
    ArrayBuffer,
    DOMException,
    AbortController,
    Element: MockElementBase,
    HTMLElement: MockHtmlElement,
    HTMLInputElement: MockInputElement,
    HTMLButtonElement: MockButtonElement,
    HTMLProgressElement: MockProgressElement,
    CSS: { escape: (s) => s },
    FileReader: MockFileReader,
    Blob: MockBlob,
    URL: {
      createObjectURL: () => 'blob:local-test',
      revokeObjectURL: () => {},
    },
    window: {
      scrollTo: (x, y) => scrollCalls.push([x, y]),
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
      matchMedia: (query) => ({
        matches: systemDark && query === '(prefers-color-scheme: dark)',
      }),
      addEventListener: (type, fn, opts) => {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push({ fn, once: Boolean(opts?.once) });
      },
      removeEventListener: (type, fn) => {
        const list = windowListeners.get(type);
        if (!list) return;
        windowListeners.set(
          type,
          list.filter((entry) => entry.fn !== fn),
        );
      },
    },
    document: {
      readyState: 'complete',
      documentElement: docEl,
      body,
      activeElement: null,
      getElementById: (id) => els[id] || null,
      createElement: (tag) => {
        const lower = String(tag).toLowerCase();
        if (lower === 'input') return new MockInputElement();
        if (lower === 'button') return new MockButtonElement();
        if (lower === 'progress') return new MockProgressElement();
        return new MockHtmlElement(tag);
      },
      addEventListener: (t, fn) => listeners.set(t, fn),
    },
  };

  const bundleCode = fs.readFileSync(path.join(repoRoot, 'app.js'), 'utf8');
  vm.runInNewContext(bundleCode, sandbox, { filename: 'app.js' });

  return {
    els,
    docEl,
    scrollCalls,
    getLastDownload: () => lastDownload,
    getLastBlobContent: () => lastBlobContent,
    pendingToastTimers: () =>
      [...scheduledTimers.values()].filter((t) => t.ms === 2800).length,
    flushToastTimers: () => {
      const pending = [...scheduledTimers.entries()].filter(
        ([, t]) => t.ms === 2800,
      );
      for (const [id, entry] of pending) {
        clearTimeout(entry.raw);
        scheduledTimers.delete(id);
        entry.fn();
      }
      return pending.length;
    },
    makeMockFile: (name, bytesOrStr) => {
      const u8 =
        typeof bytesOrStr === 'string'
          ? new TextEncoder().encode(bytesOrStr)
          : new Uint8Array(bytesOrStr);
      return {
        name,
        size: u8.byteLength,
        _buf: u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength),
      };
    },
    clickBtn: (attrs) => {
      const btn = new MockButtonElement();
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'id') btn.id = v;
        else btn.setAttribute(k, v);
      }
      const clickTarget = new MockHtmlElement('span');
      clickTarget.closest = (sel) => (sel === 'button' ? btn : null);
      els.screen.dispatch('click', { target: clickTarget });
    },
    changeInput: (props) => {
      const input = new MockInputElement();
      if (props.name !== undefined) input.name = props.name;
      if (props.value !== undefined) input.value = props.value;
      if (props.dataset !== undefined)
        Object.assign(input.dataset, props.dataset);
      els.screen.dispatch('change', { target: input });
    },
    typeInput: (props) => {
      const input = new MockInputElement();
      if (props.name !== undefined) input.name = props.name;
      if (props.value !== undefined) input.value = props.value;
      if (props.dataset !== undefined)
        Object.assign(input.dataset, props.dataset);
      els.screen.dispatch('input', { target: input });
      return input;
    },
    keydownInput: (props, key, extra = {}) => {
      const input = new MockInputElement();
      if (props.value !== undefined) input.value = props.value;
      if (props.dataset !== undefined)
        Object.assign(input.dataset, props.dataset);
      let prevented = false;
      els.screen.dispatch('keydown', {
        target: input,
        key,
        isComposing: Boolean(extra.isComposing),
        keyCode: extra.keyCode ?? 0,
        preventDefault: () => {
          prevented = true;
        },
      });
      return prevented;
    },
    mousedownTarget: (matchSelectors, button = 0) => {
      const el = new MockHtmlElement('button');
      el.closest = (sel) => {
        const parts = sel.split(',').map((s) => s.trim());
        return parts.some((p) => matchSelectors.includes(p)) ? el : null;
      };
      let prevented = false;
      els.screen.dispatch('mousedown', {
        target: el,
        button,
        preventDefault: () => {
          prevented = true;
        },
      });
      return prevented;
    },
    dispatchWindow: (type, event = {}) => {
      const list = [...(windowListeners.get(type) || [])];
      for (const entry of list) {
        if (entry.once) {
          sandbox.window.removeEventListener(type, entry.fn);
        }
        entry.fn(event);
      }
    },
    blurInput: (props, relatedTarget = null) => {
      const input = new MockInputElement();
      if (props.value !== undefined) input.value = props.value;
      if (props.dataset !== undefined)
        Object.assign(input.dataset, props.dataset);
      els.screen.dispatch('focusout', {
        target: input,
        relatedTarget,
      });
    },
  };
}

test('Contour starts light even on dark systems and remembers an explicit toggle', () => {
  const storage = new Map([['patchkit-theme', 'dark']]);
  const first = createDomHarness({ storage, systemDark: true });
  assert.equal(first.docEl.getAttribute('data-theme'), 'light');
  assert.match(first.els.screen.innerHTML, /class="route"/);
  assert.doesNotMatch(first.els.screen.innerHTML, /class="ribbon"/);
  assert.match(
    first.els.screen.innerHTML,
    /<footer[^>]*>[\s\S]*?data-step="1" disabled/,
  );
  first.clickBtn({ id: 'themeToggle' });
  const second = createDomHarness({ storage });
  assert.equal(second.docEl.getAttribute('data-theme'), 'dark');
  second.clickBtn({ id: 'themeToggle' });
  assert.equal(
    createDomHarness({ storage, systemDark: true }).docEl.getAttribute(
      'data-theme',
    ),
    'light',
  );
});

test('compiled app.js bundle boots empty, handles valid + corrupt files, units, theme, repair, and lossy export confirmation', async () => {
  const h = createDomHarness();

  // 1. Starts empty with no preloaded examples, Contour branding, and local privacy message
  assert.ok(h.els.screen.innerHTML.includes('Drop FIT, GPX or TCX files here'));
  assert.ok(!h.els.screen.innerHTML.includes('No uploads'));
  assert.ok(
    h.els.screen.innerHTML.includes(
      'Files stay on this device. Nothing is uploaded.',
    ),
  );
  assert.ok(h.els.screen.innerHTML.includes('Choose files'));

  // 2. Toggle dark mode & imperial units
  h.clickBtn({ id: 'themeToggle' });
  assert.equal(h.docEl.getAttribute('data-theme'), 'dark');
  h.clickBtn({ 'data-unit': 'imperial' });
  assert.ok(
    h.els.screen.innerHTML.includes('data-unit="imperial" aria-pressed="true"'),
  );
  h.clickBtn({ 'data-unit': 'metric' });

  // 3. Load official Activity.fit AND a corrupt file in the same batch (Review check 1)
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  const validFile = h.makeMockFile('Activity.fit', fitBuf);
  const corruptFile = h.makeMockFile('broken.fit', fitBuf.subarray(0, 120));

  h.els.fileInput.files = [validFile, corruptFile];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Valid file stayed usable AND error names rejected file
  assert.ok(h.els.screen.innerHTML.includes('Activity.fit'));
  assert.ok(h.els.screen.innerHTML.includes('3.60 km'));
  assert.ok(h.els.screen.innerHTML.includes('broken.fit'));

  // 3b. Switch to miles and back while trimmed -> exact cut positions preserved (Review check 3)
  h.clickBtn({ 'data-step': '2' });
  h.changeInput({ dataset: { dist: 'start' }, value: '0.50' });
  h.changeInput({ dataset: { dist: 'end' }, value: '3.00' });
  h.clickBtn({ 'data-unit': 'imperial' });
  assert.ok(h.els.screen.innerHTML.includes('mi'));
  h.clickBtn({ 'data-unit': 'metric' });
  assert.ok(h.els.screen.innerHTML.includes('value="0.50"'));
  assert.ok(h.els.screen.innerHTML.includes('value="3.00"'));
  assert.ok(h.els.screen.innerHTML.includes('2.50 km'));

  // 4. Jump straight to Export (step 3) and select TCX -> shows visible power data-loss warning
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('Activity_edited.fit'));
  assert.ok(h.els.screen.innerHTML.includes('2.50 km'));
  h.changeInput({ name: 'exportFormat', value: 'TCX' });
  assert.ok(
    h.els.screen.innerHTML.includes('This TCX export will leave out power.'),
  );

  // Going to Trim & Join and turning off Power clears the warning
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ 'data-stream': 'power' });
  h.clickBtn({ 'data-step': '3' });
  assert.ok(!h.els.screen.innerHTML.includes('leave out power'));

  // Clicking Download downloads directly without a confirmation dialog
  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'Activity_edited.tcx');
  assert.ok(String(h.getLastBlobContent()).includes('<TrainingCenterDatabase'));
  assert.ok(!String(h.getLastBlobContent()).includes('Watts'));
});

test('UI surfaces invalid heart rate repair toggle and hides empty heart stream when enabled', async () => {
  const h = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'tests/fixtures/fit/null-compressed-speed-dist.fit'),
  );
  const file = h.makeMockFile('null-compressed-speed-dist.fit', fitBuf);

  h.els.fileInput.files = [file];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 &&
    !h.els.screen.innerHTML.includes('null-compressed-speed-dist.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.ok(h.els.screen.innerHTML.includes('1 issue'));

  // Repair step shows plain-English HR repair switch (off by default)
  h.clickBtn({ 'data-step': '1' });
  assert.ok(h.els.screen.innerHTML.includes('Remove empty heart rate data'));
  assert.ok(h.els.screen.innerHTML.includes('0 bpm'));

  // With repair OFF, Trim & Join still lists Heart rate stream
  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('data-stream="heart"'));

  // Toggle HR repair ON -> Trim & Join drops empty Heart rate stream
  h.clickBtn({ 'data-step': '1' });
  h.clickBtn({ 'data-fix': 'file-1:heart' });
  assert.ok(h.els.screen.innerHTML.includes('1 of 1 fix selected'));
  h.clickBtn({ 'data-step': '2' });
  assert.ok(!h.els.screen.innerHTML.includes('data-stream="heart"'));

  // Toggle HR repair back OFF -> Heart rate stream returns
  h.clickBtn({ 'data-step': '1' });
  h.clickBtn({ 'data-fix': 'file-1:heart' });
  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('data-stream="heart"'));
});

test('UI splits 1 file into 2 output activities, hides output filenames on Trim cards, and downloads a ZIP archive', async () => {
  const h = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  h.els.fileInput.files = [h.makeMockFile('Activity.fit', fitBuf)];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Navigate to Trim & Join
  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('Input files (1)'));
  assert.ok(h.els.screen.innerHTML.includes('Activity 1'));
  // Output filenames should NOT appear in Step 3 Activity cards, nor should an input legend
  assert.ok(!h.els.screen.innerHTML.includes('Activity_edited.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('Activity_activity1.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('cov-legend'));

  // Click "+ Add another output activity" -> splits single untrimmed file across Activity 1 & Activity 2
  h.clickBtn({ id: 'addActivityBtn' });
  assert.ok(h.els.screen.innerHTML.includes('2 output activities'));
  assert.ok(h.els.screen.innerHTML.includes('Activity 1'));
  assert.ok(h.els.screen.innerHTML.includes('Activity 2'));

  // Both disjoint ranges share a single source profile, including after a cut.
  const ranges = () =>
    Array.from(
      h.els.screen.innerHTML.matchAll(
        /data-profile-slice="([^"]+)" x="([^"]+)" width="([^"]+)"/g,
      ),
      ([, id, x, width]) => ({ id, x: Number(x), width: Number(width) }),
    );
  assert.doesNotMatch(
    h.els.screen.innerHTML,
    /class="ribbon"|data-profile-slice/,
  );
  assert.match(h.els.screen.innerHTML, /data-cov-slice="slice-2"/);
  h.clickBtn({ 'data-step': '0' });
  const split = ranges();
  assert.deepEqual(split, [
    { id: 'slice-1', x: 0, width: 300 },
    { id: 'slice-2', x: 300, width: 300 },
  ]);
  h.clickBtn({ 'data-step': '2' });
  h.changeInput({
    dataset: { dist: 'start', activityId: 'act-2', sliceId: 'slice-2' },
    value: '2.50',
  });
  h.clickBtn({ 'data-step': '0' });
  const cut = ranges();
  assert.deepEqual(cut[0], split[0]);
  assert.ok(cut[1].x > 300 && cut[1].width < 300);
  h.clickBtn({ 'data-unit': 'imperial' });
  assert.deepEqual(ranges(), cut);
  h.clickBtn({ 'data-step': '1' });
  assert.deepEqual(ranges(), cut);
  h.clickBtn({ 'data-step': '3' });
  const exportHtml = h.els.screen.innerHTML;
  assert.doesNotMatch(
    exportHtml,
    /class="ribbon"|data-profile-slice|class="chips"| · From /,
  );
  assert.equal((exportHtml.match(/class="export-card"/g) || []).length, 2);
  assert.equal((exportHtml.match(/data-download-activity=/g) || []).length, 2);
  assert.match(
    exportHtml,
    /class="export-card"[\s\S]*?<p>~[\d.]+ [KM]B · [\d.]+ mi<\/p>/,
  );
  assert.match(
    exportHtml,
    /class="foot export-foot"[\s\S]*?class="foot-actions"[\s\S]*?id="startOverBtn"[\s\S]*?id="downloadBtn"/,
  );

  // Export shows both files and downloads a valid ZIP archive.
  assert.ok(h.els.screen.innerHTML.includes('Activity_activity1.fit'));
  assert.ok(h.els.screen.innerHTML.includes('Activity_activity2.fit'));
  assert.ok(h.els.screen.innerHTML.includes('Activity_activities.zip'));
  assert.ok(h.els.screen.innerHTML.includes('Download all (.zip)'));

  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'Activity_activities.zip');
  const zipBytes = h.getLastBlobContent();
  assert.ok(zipBytes instanceof Uint8Array);
  // PKZIP local file header magic bytes: 50 4B 03 04
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);
  assert.equal(zipBytes[2], 0x03);
  assert.equal(zipBytes[3], 0x04);
  const zipText = new TextDecoder().decode(zipBytes);
  assert.ok(zipText.includes('Activity_activity1.fit'));
  assert.ok(zipText.includes('Activity_activity2.fit'));
});

test('UI resolves overlapping files independently in Trim & Join via 1-click handoff', async () => {
  const h = createDomHarness();
  const makeSimpleGpx = (startIso, count, startLat) => {
    const startMs = Date.parse(startIso);
    const pts = [];
    for (let i = 0; i < count; i++) {
      const lat = (startLat + i * 0.0003).toFixed(6);
      const t = new Date(startMs + i * 10000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      pts.push(
        `<trkpt lat="${lat}" lon="-122.4194"><ele>120</ele><time>${t}</time></trkpt>`,
      );
    }
    return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Ride</name><trkseg>${pts.join('')}</trkseg></trk></gpx>`;
  };

  // Two overlapping GPX files: 08:00:00..08:04:50 and 08:02:00..08:06:50
  const f1 = h.makeMockFile(
    'edge.gpx',
    makeSimpleGpx('2026-06-01T08:00:00Z', 30, 37.77),
  );
  const f2 = h.makeMockFile(
    'watch.gpx',
    makeSimpleGpx('2026-06-01T08:02:00Z', 30, 37.78),
  );

  h.els.fileInput.files = [f1, f2];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('watch.gpx');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('Input files (2)'));
  assert.ok(h.els.screen.innerHTML.includes('overlap'));
  assert.ok(h.els.screen.innerHTML.includes('data-resolve-overlap="mid"'));

  // Extract act/slice IDs from rendered markup and click "Meet at" handoff button
  const match =
    /data-resolve-overlap="mid" data-activity-id="([^"]+)" data-prev-slice="([^"]+)" data-next-slice="([^"]+)"/.exec(
      h.els.screen.innerHTML,
    );
  assert.ok(match, 'Should render Meet at overlap handoff button');
  h.clickBtn({
    'data-resolve-overlap': 'mid',
    'data-activity-id': match[1],
    'data-prev-slice': match[2],
    'data-next-slice': match[3],
  });

  // Overlap is resolved -> badge shows 2 sections joined and no overlap-bar remains
  assert.ok(!h.els.screen.innerHTML.includes('class="overlap-bar"'));
  assert.ok(h.els.screen.innerHTML.includes('2 sections joined'));
});

test('Contour styles support reduced motion and keep touch dragging on the trim graph', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  assert.match(css, /\.btn\.primary\s*\{[^}]*linear-gradient/);
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion: reduce\)[\s\S]*?animation: none !important/,
  );
  assert.ok(
    /\.handle input\s*\{[\s\S]*?pointer-events:\s*none;/.test(css),
    'Hidden keyboard range input must disable pointer-events to prevent touch oscillation',
  );
  assert.ok(
    /\.graph\s*\{[\s\S]*?touch-action:\s*none;/.test(css),
    'Trim graph must set touch-action: none for smooth touch dragging',
  );
});

test('UI treats 221-250 bpm as valid and surfaces >250 bpm spikes with updated repair copy', async () => {
  const makeGpx = (hrs) => {
    const startMs = Date.parse('2026-06-05T08:00:00Z');
    const pts = hrs
      .map((hr, idx) => {
        const lat = (37.7749 + idx * 0.0002).toFixed(7);
        const t = new Date(startMs + idx * 5000)
          .toISOString()
          .replace(/\.\d{3}Z$/, 'Z');
        return `      <trkpt lat="${lat}" lon="-122.4194000"><time>${t}</time><extensions><gpxtpx:TrackPointExtension><gpxtpx:hr>${hr}</gpxtpx:hr></gpxtpx:TrackPointExtension></extensions></trkpt>`;
      })
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <trk><name>HR Threshold UI Test</name><trkseg>\n${pts}\n  </trkseg></trk>
</gpx>`;
  };

  // 1. Readings up to 250 bpm (including 221 and 250) produce no repair issue
  const hValid = createDomHarness();
  hValid.els.fileInput.files = [
    hValid.makeMockFile('valid-high-hr.gpx', makeGpx([145, 221, 250, 160])),
  ];
  hValid.els.fileInput.dispatch('change', { target: hValid.els.fileInput });
  for (
    let i = 0;
    i < 40 && !hValid.els.screen.innerHTML.includes('valid-high-hr.gpx');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(!hValid.els.screen.innerHTML.includes('1 issue'));
  assert.doesNotMatch(hValid.els.screen.innerHTML, /class="badge/);
  hValid.clickBtn({ 'data-step': '1' });
  assert.doesNotMatch(hValid.els.screen.innerHTML, /class="badge/);
  assert.match(hValid.els.screen.innerHTML, /This recording looks healthy/);
  assert.ok(!hValid.els.screen.innerHTML.includes('data-fix="file-1:heart"'));

  // 2. Readings >250 bpm (251, 255) surface the spike repair with 250 bpm copy
  const hSpike = createDomHarness();
  hSpike.els.fileInput.files = [
    hSpike.makeMockFile('spike-hr.gpx', makeGpx([145, 221, 250, 251, 255])),
  ];
  hSpike.els.fileInput.dispatch('change', { target: hSpike.els.fileInput });
  for (
    let i = 0;
    i < 40 && !hSpike.els.screen.innerHTML.includes('spike-hr.gpx');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(hSpike.els.screen.innerHTML.includes('1 issue'));
  hSpike.clickBtn({ 'data-step': '1' });
  assert.ok(hSpike.els.screen.innerHTML.includes('Clear heart rate spikes'));
  assert.ok(
    hSpike.els.screen.innerHTML.includes(
      '2 heart rate readings spike above 250 bpm',
    ),
  );

  // Toggle ON -> export clears 251 and 255 while preserving 221 and 250
  hSpike.clickBtn({ 'data-fix': 'file-1:heart' });
  hSpike.clickBtn({ 'data-step': '3' });
  hSpike.clickBtn({ id: 'downloadBtn' });
  const repairedGpx = String(hSpike.getLastBlobContent());
  assert.ok(repairedGpx.includes('<gpxtpx:hr>221</gpxtpx:hr>'));
  assert.ok(repairedGpx.includes('<gpxtpx:hr>250</gpxtpx:hr>'));
  assert.ok(!repairedGpx.includes('<gpxtpx:hr>251</gpxtpx:hr>'));
  assert.ok(!repairedGpx.includes('<gpxtpx:hr>255</gpxtpx:hr>'));

  // Toggle OFF -> export preserves raw 251 and 255
  hSpike.clickBtn({ 'data-step': '1' });
  hSpike.clickBtn({ 'data-fix': 'file-1:heart' });
  hSpike.clickBtn({ 'data-step': '3' });
  hSpike.clickBtn({ id: 'downloadBtn' });
  const rawGpx = String(hSpike.getLastBlobContent());
  assert.ok(rawGpx.includes('<gpxtpx:hr>251</gpxtpx:hr>'));
  assert.ok(rawGpx.includes('<gpxtpx:hr>255</gpxtpx:hr>'));
});

test('UI surfaces elevation spike repair toggle with metric/imperial descriptions and updates elevation profile', async () => {
  const h = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'tests/fixtures/fit/garmin-fenix-2-run.fit'),
  );
  const file = h.makeMockFile('garmin-fenix-2-run.fit', fitBuf);

  h.els.fileInput.files = [file];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('garmin-fenix-2-run.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.ok(h.els.screen.innerHTML.includes('1 issue'));

  // Repair step shows plain-English elevation spike repair in metric (m)
  h.clickBtn({ 'data-step': '1' });
  assert.ok(h.els.screen.innerHTML.includes('Fix an elevation spike'));
  assert.ok(h.els.screen.innerHTML.includes('86 m of fake elevation gain'));

  // Switching to imperial updates description to feet (ft)
  h.clickBtn({ 'data-unit': 'imperial' });
  assert.ok(h.els.screen.innerHTML.includes('283 ft of fake elevation gain'));
  h.clickBtn({ 'data-unit': 'metric' });

  const fileProfile = () =>
    h.els.screen.innerHTML.match(
      /<svg class="file-profile"[\s\S]*?<\/svg>/,
    )?.[0];
  const rawFileProfile = fileProfile();
  assert.ok(rawFileProfile);
  h.clickBtn({ 'data-step': '2' });
  assert.doesNotMatch(h.els.screen.innerHTML, /class="ribbon"/);
  const profile = () =>
    h.els.screen.innerHTML.match(/<svg class="trace"[\s\S]*?<\/svg>/)?.[0];
  const rawProfile = profile();
  assert.ok(rawProfile);
  assert.ok(rawProfile.includes('Elevation profile'));

  // Toggle elevation repair ON -> Trim & Join profile updates immediately
  h.clickBtn({ 'data-step': '1' });
  h.clickBtn({ 'data-fix': 'file-1:elevation' });
  assert.ok(h.els.screen.innerHTML.includes('1 of 1 fix selected'));
  assert.notEqual(fileProfile(), rawFileProfile);
  assert.doesNotMatch(h.els.screen.innerHTML, /class="badge/);
  h.clickBtn({ 'data-step': '0' });
  assert.doesNotMatch(h.els.screen.innerHTML, /class="badge/);
  h.clickBtn({ 'data-step': '2' });
  assert.ok(profile());
  assert.notEqual(profile(), rawProfile);

  // Toggle elevation repair back OFF -> raw profile returns
  h.clickBtn({ 'data-step': '1' });
  h.clickBtn({ 'data-fix': 'file-1:elevation' });
  assert.equal(fileProfile(), rawFileProfile);
  assert.match(h.els.screen.innerHTML, /class="badge warn">.*1 issue/);
  h.clickBtn({ 'data-step': '2' });
  assert.equal(profile(), rawProfile);
});

test('UI renders salvaged FIT repair as checked, disabled, and un-toggleable while rebuilding clean FIT output', async () => {
  const { parseFit } = await import('../src/formats/index.ts');

  // 1. Salvageable CRC-mismatch FIT file alongside non-activity SRAM settings file
  const h = createDomHarness();
  const crcBuf = fs.readFileSync(
    path.join(repoRoot, 'tests/fixtures/fit/corrupt-file-crc.fit'),
  );
  const settingsBuf = fs.readFileSync(
    path.join(repoRoot, 'tests/fixtures/fit/non-activity-sram-settings.fit'),
  );

  h.els.fileInput.files = [
    h.makeMockFile('corrupt-file-crc.fit', crcBuf),
    h.makeMockFile('non-activity-sram-settings.fit', settingsBuf),
  ];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('corrupt-file-crc.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Salvageable file loaded cleanly, non-activity file rejected with readable error
  assert.ok(h.els.screen.innerHTML.includes('corrupt-file-crc.fit'));
  assert.ok(h.els.screen.innerHTML.includes('non-activity-sram-settings.fit'));
  assert.ok(h.els.screen.innerHTML.includes('not an activity recording'));

  // Repair step shows "Rebuild damaged FIT file" checked & disabled
  h.clickBtn({ 'data-step': '1' });
  assert.ok(h.els.screen.innerHTML.includes('Rebuild damaged FIT file'));
  assert.ok(
    h.els.screen.innerHTML.includes(
      'Recovered 14 points from a file that had a bad checksum.',
    ),
  );
  assert.ok(h.els.screen.innerHTML.includes('1 of 1 fix selected'));
  assert.match(
    h.els.screen.innerHTML,
    /aria-checked="true"\s+data-fix="file-1:salvage"\s+disabled/,
  );
  assert.match(h.els.screen.innerHTML, /id="applyAllFixes"\s+disabled/);

  // Attempting to toggle the salvage switch off must have no effect
  h.clickBtn({ 'data-fix': 'file-1:salvage' });
  assert.ok(h.els.screen.innerHTML.includes('1 of 1 fix selected'));
  assert.match(
    h.els.screen.innerHTML,
    /aria-checked="true"\s+data-fix="file-1:salvage"\s+disabled/,
  );

  // Export produces a clean, spec-compliant FIT that strictly re-parses with no salvage flag
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('1 fix applied'));
  assert.doesNotMatch(
    h.els.screen.innerHTML,
    /class="chips"|class="ribbon"|data-profile-slice/,
  );
  assert.match(
    h.els.screen.innerHTML,
    /class="export-card"[\s\S]*?<p>~?[\d.]+ (?:B|KB|MB) · [\d.]+ km<\/p>/,
  );
  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'corrupt-file-crc_edited.fit');
  const downloaded = h.getLastBlobContent();
  assert.ok(downloaded instanceof Uint8Array);
  const reparsed = parseFit(downloaded, 'rebuilt.fit', 'ui-rt');
  assert.equal(reparsed.points.length, 14);
  assert.equal(reparsed.salvage, undefined);

  // 2. Salvaged FIT file WITH an additional optional repair (strava-android-truncated.fit)
  const h2 = createDomHarness();
  const stravaBuf = fs.readFileSync(
    path.join(repoRoot, 'tests/fixtures/fit/strava-android-truncated.fit'),
  );
  h2.els.fileInput.files = [
    h2.makeMockFile('strava-android-truncated.fit', stravaBuf),
  ];
  h2.els.fileInput.dispatch('change', { target: h2.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h2.els.screen.innerHTML.includes('strava-android-truncated.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // 1 optional issue remaining (repeat); salvage is already checked
  assert.ok(h2.els.screen.innerHTML.includes('1 issue'));
  h2.clickBtn({ 'data-step': '1' });
  assert.ok(h2.els.screen.innerHTML.includes('1 of 2 fixes selected'));
  assert.ok(h2.els.screen.innerHTML.includes('Rebuild damaged FIT file'));
  assert.ok(h2.els.screen.innerHTML.includes('Remove repeated points'));
  assert.match(
    h2.els.screen.innerHTML,
    /aria-checked="true"\s+data-fix="file-1:salvage"\s+disabled/,
  );
  assert.match(
    h2.els.screen.innerHTML,
    /aria-checked="false"\s+data-fix="file-1:repeat"/,
  );

  // Apply all fixes enables repeat while keeping salvage locked on
  h2.clickBtn({ id: 'applyAllFixes' });
  assert.ok(h2.els.screen.innerHTML.includes('2 of 2 fixes selected'));
  assert.match(
    h2.els.screen.innerHTML,
    /aria-checked="true"\s+data-fix="file-1:salvage"\s+disabled/,
  );
  assert.match(
    h2.els.screen.innerHTML,
    /aria-checked="true"\s+data-fix="file-1:repeat"/,
  );

  // Toggling repeat back off leaves salvage checked and disabled
  h2.clickBtn({ 'data-fix': 'file-1:repeat' });
  assert.ok(h2.els.screen.innerHTML.includes('1 of 2 fixes selected'));
  assert.match(
    h2.els.screen.innerHTML,
    /aria-checked="true"\s+data-fix="file-1:salvage"\s+disabled/,
  );
});

test('Start over button at the end of the flow resets all session state cleanly for a fresh session', async () => {
  const h = createDomHarness();

  // Set non-default user preferences (dark theme + imperial units) to verify they persist
  h.clickBtn({ id: 'themeToggle' });
  h.clickBtn({ 'data-unit': 'imperial' });
  assert.equal(h.docEl.getAttribute('data-theme'), 'dark');
  assert.ok(
    h.els.screen.innerHTML.includes('data-unit="imperial" aria-pressed="true"'),
  );
  // Start over is not shown on empty Files step
  assert.ok(!h.els.screen.innerHTML.includes('id="startOverBtn"'));

  // Load valid FIT file with repairable HR issue + official Activity.fit + corrupt file (to populate errors)
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  const hrFitBuf = fs.readFileSync(
    path.join(repoRoot, 'tests/fixtures/fit/null-compressed-speed-dist.fit'),
  );
  h.els.fileInput.files = [
    h.makeMockFile('Activity.fit', fitBuf),
    h.makeMockFile('null-compressed-speed-dist.fit', hrFitBuf),
    h.makeMockFile('broken.fit', fitBuf.subarray(0, 120)),
  ];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 80 &&
    (h.els.screen.innerHTML.includes('aria-busy="true"') ||
      !h.els.screen.innerHTML.includes('Activity.fit'));
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.ok(h.els.screen.innerHTML.includes('Activity.fit'));
  assert.ok(h.els.screen.innerHTML.includes('null-compressed-speed-dist.fit'));
  assert.ok(h.els.screen.innerHTML.includes('broken.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('id="startOverBtn"'));

  // Step 1 (Repair): apply all fixes
  h.clickBtn({ 'data-step': '1' });
  assert.ok(!h.els.screen.innerHTML.includes('id="startOverBtn"'));
  h.clickBtn({ id: 'applyAllFixes' });
  assert.ok(h.els.screen.innerHTML.includes('2 of 2 fixes selected'));

  // Step 2 (Trim & Join): trim first slice, add second output activity with a file, disable power stream
  h.clickBtn({ 'data-step': '2' });
  assert.ok(!h.els.screen.innerHTML.includes('id="startOverBtn"'));
  h.changeInput({ dataset: { dist: 'start' }, value: '0.50' });
  h.clickBtn({ id: 'addActivityBtn' });
  h.clickBtn({ 'data-add-slice-file': 'file-1', 'data-activity-id': 'act-2' });
  assert.ok(h.els.screen.innerHTML.includes('2 output activities'));
  h.clickBtn({ 'data-stream': 'power' });
  assert.ok(
    h.els.screen.innerHTML.includes('data-stream="power" aria-pressed="false"'),
  );

  // Step 3 (Export): switch format to GPX, verify Start over button is rendered alongside Download all (.zip)
  h.clickBtn({ 'data-step': '3' });
  h.changeInput({ name: 'exportFormat', value: 'GPX' });
  assert.ok(h.els.screen.innerHTML.includes('id="startOverBtn"'));
  assert.ok(h.els.screen.innerHTML.includes('Start over'));
  assert.ok(h.els.screen.innerHTML.includes('id="downloadBtn"'));
  assert.ok(h.els.screen.innerHTML.includes('Download all (.zip)'));

  // Complete a download and simulate a non-empty browser file input value
  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'Activity_activities.zip');
  h.els.fileInput.value = 'C:\\fakepath\\Activity.fit';

  // Click Start over
  h.clickBtn({ id: 'startOverBtn' });

  // Verify full reset back to empty Files card (step 0)
  assert.ok(h.els.screen.innerHTML.includes('Add activity files'));
  assert.ok(h.els.screen.innerHTML.includes('Drop FIT, GPX or TCX files here'));
  assert.ok(h.els.screen.innerHTML.includes('Choose files'));
  assert.ok(!h.els.screen.innerHTML.includes('Activity.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('null-compressed-speed-dist.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('broken.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('role="alert"'));
  assert.match(
    h.els.screen.innerHTML,
    /<footer[^>]*>[\s\S]*?No files yet[\s\S]*?data-step="1" disabled/,
  );
  assert.ok(!h.els.screen.innerHTML.includes('id="startOverBtn"'));
  assert.ok(!h.els.screen.innerHTML.includes('class="step done"'));
  assert.match(
    h.els.screen.innerHTML,
    /data-step="0" class="step " aria-current="step"/,
  );
  assert.match(h.els.screen.innerHTML, /data-step="1"[^>]*disabled/);
  assert.match(h.els.screen.innerHTML, /data-step="2"[^>]*disabled/);
  assert.match(h.els.screen.innerHTML, /data-step="3"[^>]*disabled/);
  assert.equal(h.els.fileInput.value, '');
  assert.equal(h.els.toast.textContent, 'Started over');

  // Verify user preferences (dark theme + imperial units) were preserved
  assert.equal(h.docEl.getAttribute('data-theme'), 'dark');
  assert.ok(
    h.els.screen.innerHTML.includes('data-unit="imperial" aria-pressed="true"'),
  );

  // Switch back to metric and re-load the exact same file + HR file in a fresh session
  h.clickBtn({ 'data-unit': 'metric' });
  h.els.fileInput.files = [h.makeMockFile('Activity.fit', fitBuf)];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Fresh session has only the newly loaded file, full untrimmed distance, re-enabled power stream, and default FIT export
  assert.ok(h.els.screen.innerHTML.includes('Activity.fit'));
  assert.ok(h.els.screen.innerHTML.includes('3.60 km'));
  assert.ok(!h.els.screen.innerHTML.includes('null-compressed-speed-dist.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('broken.fit'));

  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('1 output activity'));
  assert.ok(h.els.screen.innerHTML.includes('3.60 km'));
  assert.ok(
    h.els.screen.innerHTML.includes('data-stream="power" aria-pressed="true"'),
  );

  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('Activity_edited.fit'));
  assert.ok(h.els.screen.innerHTML.includes('Download .FIT'));
  assert.ok(h.els.screen.innerHTML.includes('id="startOverBtn"'));

  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'Activity_edited.fit');

  // Also verify Start over resets optional repair selections when reloading a file with issues
  h.clickBtn({ id: 'startOverBtn' });
  h.els.fileInput.files = [
    h.makeMockFile('null-compressed-speed-dist.fit', hrFitBuf),
  ];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 &&
    !h.els.screen.innerHTML.includes('null-compressed-speed-dist.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(h.els.screen.innerHTML.includes('1 issue'));
  h.clickBtn({ 'data-step': '1' });
  assert.ok(h.els.screen.innerHTML.includes('0 of 1 fix selected'));
  assert.match(
    h.els.screen.innerHTML,
    /aria-checked="false" data-fix="file-1:heart"/,
  );
});

function parseZipEntryFilenames(zipBytes) {
  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );
  const decoder = new TextDecoder();
  const names = [];
  let pos = 0;
  while (
    pos + 30 <= zipBytes.byteLength &&
    view.getUint32(pos, true) === 0x04034b50
  ) {
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const nameStart = pos + 30;
    names.push(
      decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen)),
    );
    pos = nameStart + nameLen + extraLen + compSize;
  }
  return names;
}

test('Export step supports inline base-name editing with sanitization, revert, format switching, and single-file download', async () => {
  const h = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  h.els.fileInput.files = [h.makeMockFile('Activity.fit', fitBuf)];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Navigate to Export (step 3)
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('Activity_edited.fit'));
  assert.ok(h.els.screen.innerHTML.includes('data-edit-filename="act-1"'));
  assert.ok(
    h.els.screen.innerHTML.includes(
      'aria-label="Edit filename for Activity_edited.fit"',
    ),
  );

  // 1. Open inline editor -> input prefilled with base name and fixed .fit extension displayed
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  assert.ok(h.els.screen.innerHTML.includes('data-filename-input="act-1"'));
  assert.ok(h.els.screen.innerHTML.includes('value="Activity_edited"'));
  assert.ok(
    h.els.screen.innerHTML.includes(
      '<span class="filename-ext" aria-hidden="true">.fit</span>',
    ),
  );

  // 2. Escape cancels and restores previous name without saving
  h.typeInput({
    dataset: { filenameInput: 'act-1' },
    value: 'ShouldNotSave',
  });
  const escPrevented = h.keydownInput(
    { dataset: { filenameInput: 'act-1' }, value: 'ShouldNotSave' },
    'Escape',
  );
  assert.equal(escPrevented, true);
  assert.ok(!h.els.screen.innerHTML.includes('data-filename-input="act-1"'));
  assert.ok(h.els.screen.innerHTML.includes('Activity_edited.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('ShouldNotSave'));

  // 3. Empty, whitespace-only, and all-invalid-character inputs revert cleanly to default name
  for (const invalidVal of ['', '   ', '///:*?"<>|', '.fit', '...']) {
    h.clickBtn({ 'data-edit-filename': 'act-1' });
    h.keydownInput(
      { dataset: { filenameInput: 'act-1' }, value: invalidVal },
      'Enter',
    );
    assert.ok(
      h.els.screen.innerHTML.includes('Activity_edited.fit'),
      `Expected revert on invalid input ${JSON.stringify(invalidVal)}`,
    );
  }

  // 4. Commit via Enter with invalid characters + accidentally typed extension -> sanitized cleanly
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  const enterPrevented = h.keydownInput(
    {
      dataset: { filenameInput: 'act-1' },
      value: 'Morning/Run: 5k*?.gpx',
    },
    'Enter',
  );
  assert.equal(enterPrevented, true);
  assert.ok(h.els.screen.innerHTML.includes('Morning_Run_5k.fit'));

  // 5. Empty/invalid edit after custom name reverts to the previous valid custom name
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.blurInput({ dataset: { filenameInput: 'act-1' }, value: '   ///   ' });
  assert.ok(h.els.screen.innerHTML.includes('Morning_Run_5k.fit'));

  // 6. Commit via blur (focusout) updates filename cleanly
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.blurInput({
    dataset: { filenameInput: 'act-1' },
    value: 'Sunset Loop',
  });
  assert.ok(h.els.screen.innerHTML.includes('Sunset Loop.fit'));

  // 7. Commit via explicit Save button updates filename cleanly
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.typeInput({
    dataset: { filenameInput: 'act-1' },
    value: 'Trail_Tempo',
  });
  h.clickBtn({ 'data-save-filename': 'act-1' });
  assert.ok(h.els.screen.innerHTML.includes('Trail_Tempo.fit'));

  // 8. Switching formats preserves edited base name and updates extension automatically
  h.changeInput({ name: 'exportFormat', value: 'GPX' });
  assert.ok(h.els.screen.innerHTML.includes('Trail_Tempo.gpx'));
  h.changeInput({ name: 'exportFormat', value: 'TCX' });
  assert.ok(h.els.screen.innerHTML.includes('Trail_Tempo.tcx'));

  // 9. Single-file download uses the edited filename
  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'Trail_Tempo.tcx');
  assert.ok(String(h.getLastBlobContent()).includes('<TrainingCenterDatabase'));
});

test('Multi-activity export supports per-row inline editing, ZIP deduplication, activity identity preservation, and Start over reset', async () => {
  const h = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  h.els.fileInput.files = [h.makeMockFile('Activity.fit', fitBuf)];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Split into 2 output activities in Trim & Join
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ id: 'addActivityBtn' });
  assert.ok(h.els.screen.innerHTML.includes('2 output activities'));

  // Go to Export: edit buttons appear for act-1 and act-2, NOT for the automatic .zip archive
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('data-edit-filename="act-1"'));
  assert.ok(h.els.screen.innerHTML.includes('data-edit-filename="act-2"'));
  assert.ok(h.els.screen.innerHTML.includes('Activity_activities.zip'));
  const editButtonMatches =
    h.els.screen.innerHTML.match(/data-edit-filename=/g) || [];
  assert.equal(
    editButtonMatches.length,
    2,
    'Only the 2 activity rows should have edit buttons, not the .zip archive',
  );

  // Rename both activities to colliding base names ("interval_run" and "interval_run")
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.keydownInput(
    { dataset: { filenameInput: 'act-1' }, value: 'interval_run' },
    'Enter',
  );
  h.clickBtn({ 'data-edit-filename': 'act-2' });
  h.keydownInput(
    { dataset: { filenameInput: 'act-2' }, value: 'interval_run' },
    'Enter',
  );

  // Export rows show deterministic deduplicated names
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-1">interval_run.fit</strong>',
    ),
  );
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-2">interval_run_2.fit</strong>',
    ),
  );
  assert.ok(h.els.screen.innerHTML.includes('Activity_activities.zip'));

  // Switching format to GPX updates both edited names and keeps deduplication intact
  h.changeInput({ name: 'exportFormat', value: 'GPX' });
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-1">interval_run.gpx</strong>',
    ),
  );
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-2">interval_run_2.gpx</strong>',
    ),
  );

  // Individual download for act-2 uses deduplicated filename
  h.clickBtn({ 'data-download-activity': 'act-2' });
  assert.equal(h.getLastDownload()?.filename, 'interval_run_2.gpx');

  // Download all (.zip) verifies actual PKZIP entry filenames match deduplicated preview rows
  h.clickBtn({ id: 'downloadBtn' });
  assert.equal(h.getLastDownload()?.filename, 'Activity_activities.zip');
  const zipBytes = h.getLastBlobContent();
  assert.ok(zipBytes instanceof Uint8Array);
  assert.deepEqual(parseZipEntryFilenames(zipBytes), [
    'interval_run.gpx',
    'interval_run_2.gpx',
  ]);

  // Rename act-2 to a distinct name, then remove act-1 in Trim & Join -> act-2 keeps its own custom name!
  h.clickBtn({ 'data-edit-filename': 'act-2' });
  h.keydownInput(
    { dataset: { filenameInput: 'act-2' }, value: 'cooldown_jog' },
    'Enter',
  );
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ 'data-remove-activity': 'act-1' });
  h.clickBtn({ 'data-step': '3' });
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-2">cooldown_jog.gpx</strong>',
    ),
  );
  assert.ok(!h.els.screen.innerHTML.includes('interval_run'));

  // Start over clears all custom export names cleanly
  h.clickBtn({ id: 'startOverBtn' });
  assert.ok(h.els.screen.innerHTML.includes('Drop FIT, GPX or TCX files here'));

  h.els.fileInput.files = [h.makeMockFile('Activity.fit', fitBuf)];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('Activity_edited.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('cooldown_jog'));
  assert.ok(!h.els.screen.innerHTML.includes('interval_run'));
});

test('Inline filename editor guards IME composition and coordinates Cancel, external controls, and right-click mousedown', async () => {
  const h = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  h.els.fileInput.files = [h.makeMockFile('Activity.fit', fitBuf)];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('Activity.fit');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  // Split into 2 output activities so we can test switching editors and external clicks
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ id: 'addActivityBtn' });
  h.clickBtn({ 'data-step': '3' });

  // (a) Cancel button mousedown calls preventDefault() so input does not blur-commit, then click cancels cleanly
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.typeInput({
    dataset: { filenameInput: 'act-1' },
    value: 'DraftShouldCancel',
  });
  const cancelPrevented = h.mousedownTarget(['[data-cancel-filename]'], 0);
  assert.equal(cancelPrevented, true);
  h.clickBtn({ 'data-cancel-filename': 'act-1' });
  assert.ok(!h.els.screen.innerHTML.includes('data-filename-input="act-1"'));
  assert.ok(h.els.screen.innerHTML.includes('Activity_activity1.fit'));
  assert.ok(!h.els.screen.innerHTML.includes('DraftShouldCancel'));

  // (c) IME composition keydown events (isComposing: true or keyCode: 229) are ignored
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.typeInput({ dataset: { filenameInput: 'act-1' }, value: 'やま' });
  const composingEnterPrevented = h.keydownInput(
    { dataset: { filenameInput: 'act-1' }, value: 'やま' },
    'Enter',
    { isComposing: true },
  );
  assert.equal(composingEnterPrevented, false);
  assert.ok(
    h.els.screen.innerHTML.includes('data-filename-input="act-1"'),
    'Editor must remain open during IME Enter confirmation',
  );
  const composingEscPrevented = h.keydownInput(
    { dataset: { filenameInput: 'act-1' }, value: 'やま' },
    'Escape',
    { keyCode: 229 },
  );
  assert.equal(composingEscPrevented, false);
  assert.ok(
    h.els.screen.innerHTML.includes('data-filename-input="act-1"'),
    'Editor must remain open during IME keyCode 229 Escape',
  );

  // (b1) Right-clicking (button: 2) an external button does NOT set deferBlurRender stuck true
  const rightClickPrevented = h.mousedownTarget(['button'], 2);
  assert.equal(rightClickPrevented, false);
  // A subsequent focusout commits immediately and closes/re-renders the input cleanly
  h.blurInput({ dataset: { filenameInput: 'act-1' }, value: 'mountain_run' });
  assert.ok(!h.els.screen.innerHTML.includes('data-filename-input="act-1"'));
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-1">mountain_run.fit</strong>',
    ),
  );

  // (b2) Primary-button mousedown on an external control (another row's Edit button)
  // defers blur re-render so the click lands cleanly and commits the previous edit
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.mousedownTarget(['button'], 0);
  h.blurInput({ dataset: { filenameInput: 'act-1' }, value: 'morning_part1' });
  // Editor DOM has not yet been torn down mid-mousedown
  assert.ok(h.els.screen.innerHTML.includes('data-filename-input="act-1"'));
  h.dispatchWindow('mouseup');
  h.clickBtn({ 'data-edit-filename': 'act-2' });
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-1">morning_part1.fit</strong>',
    ),
  );
  assert.ok(h.els.screen.innerHTML.includes('data-filename-input="act-2"'));

  // (b3) Primary-button mousedown on format radio while editing act-2 commits and switches format
  h.mousedownTarget(['label'], 0);
  h.blurInput({ dataset: { filenameInput: 'act-2' }, value: 'morning_part2' });
  h.dispatchWindow('mouseup');
  h.changeInput({ name: 'exportFormat', value: 'GPX' });
  assert.ok(!h.els.screen.innerHTML.includes('data-filename-input="act-2"'));
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-1">morning_part1.gpx</strong>',
    ),
  );
  assert.ok(
    h.els.screen.innerHTML.includes(
      'data-export-filename="act-2">morning_part2.gpx</strong>',
    ),
  );

  // (b4) Primary-button mousedown on Download while editing commits and downloads with new filename
  h.clickBtn({ 'data-edit-filename': 'act-1' });
  h.mousedownTarget(['button'], 0);
  h.blurInput({ dataset: { filenameInput: 'act-1' }, value: 'final_part1' });
  h.dispatchWindow('mouseup');
  h.clickBtn({ 'data-download-activity': 'act-1' });
  assert.equal(h.getLastDownload()?.filename, 'final_part1.gpx');
  assert.ok(!h.els.screen.innerHTML.includes('data-filename-input="act-1"'));
});

test('index.html and compiled styles.css explicitly hide inactive or empty toast containers without relying solely on :empty', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  assert.match(
    html,
    /<div id="toast" class="toast" aria-hidden="true" hidden><\/div>/,
    'Initial #toast element must start with the hidden attribute and empty content',
  );

  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  const toastIdx = css.indexOf('.toast {');
  const showIdx = css.indexOf('.toast.show {');
  const hiddenIdx = css.indexOf('.toast[hidden],');
  assert.ok(toastIdx !== -1, 'styles.css must define .toast');
  assert.ok(showIdx > toastIdx, '.toast.show must appear after .toast');
  assert.ok(
    hiddenIdx > showIdx,
    '.toast[hidden], .toast:empty must appear after .toast.show so hidden/empty always wins',
  );
  assert.ok(
    /\.toast\s*\{[\s\S]*?display:\s*none;/.test(css),
    '.toast must default to display: none',
  );
  assert.ok(
    /\.toast\.show\s*\{[\s\S]*?display:\s*block;/.test(css),
    '.toast.show must display the active toast',
  );
  assert.ok(
    /\.toast\[hidden\],\s*\.toast:empty\s*\{[\s\S]*?display:\s*none;/.test(css),
    '.toast[hidden] and .toast:empty must enforce display: none',
  );

  const toastBlockMatch = /\.toast\s*\{([\s\S]*?)\}/.exec(css);
  assert.ok(toastBlockMatch, 'styles.css must contain a .toast rule block');
  assert.ok(
    !/\btransform\s*:/.test(toastBlockMatch[1]),
    '.toast should center via inset/margin rather than transform to avoid WebKit fixed-layer blanking on step navigation',
  );
  assert.ok(
    /margin-inline:\s*auto;/.test(toastBlockMatch[1]) &&
      /width:\s*fit-content;/.test(toastBlockMatch[1]),
    '.toast must center cleanly with margin-inline: auto and width: fit-content',
  );
});

test('createToastController manages visibility explicitly, ignores empty/whitespace messages, and cleans up timers', async () => {
  const { createToastController } = await import('../src/ui/app.ts');

  const announced = [];
  const classSet = new Set(['show']);
  const mockToastEl = {
    textContent: 'stale text',
    hidden: false,
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      contains: (c) => classSet.has(c),
    },
  };

  // Initialization clears any stale text and hides the toast immediately
  const ctrl = createToastController(
    mockToastEl,
    (msg) => announced.push(msg),
    25,
  );
  assert.equal(mockToastEl.hidden, true);
  assert.equal(mockToastEl.classList.contains('show'), false);
  assert.equal(mockToastEl.textContent, '');

  // Empty and whitespace-only messages are ignored and never show an empty box
  ctrl.show('');
  ctrl.show('   \t\n  ');
  assert.equal(mockToastEl.hidden, true);
  assert.equal(mockToastEl.classList.contains('show'), false);
  assert.equal(mockToastEl.textContent, '');
  assert.deepEqual(announced, []);

  // Non-empty message trims whitespace, announces, shows, and auto-hides cleanly
  ctrl.show('  Removed activity.fit  ');
  assert.equal(mockToastEl.hidden, false);
  assert.equal(mockToastEl.classList.contains('show'), true);
  assert.equal(mockToastEl.textContent, 'Removed activity.fit');
  assert.deepEqual(announced, ['Removed activity.fit']);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mockToastEl.hidden, true);
  assert.equal(mockToastEl.classList.contains('show'), false);
  assert.equal(mockToastEl.textContent, '');

  // Whitespace message while an active toast is showing dismisses cleanly instead of leaving a blank box
  ctrl.show('Removed output activity');
  assert.equal(mockToastEl.hidden, false);
  assert.equal(mockToastEl.classList.contains('show'), true);
  ctrl.show('   ');
  assert.equal(mockToastEl.hidden, true);
  assert.equal(mockToastEl.classList.contains('show'), false);
  assert.equal(mockToastEl.textContent, '');
  assert.deepEqual(announced, [
    'Removed activity.fit',
    'Removed output activity',
  ]);
});

test('Deleting activities across Files and Trim & Join hides toast cleanly without leaving an empty bottom box', async () => {
  const h = createDomHarness();
  const makeSimpleGpx = (startIso, count, startLat) => {
    const startMs = Date.parse(startIso);
    const pts = [];
    for (let i = 0; i < count; i++) {
      const lat = (startLat + i * 0.0003).toFixed(6);
      const t = new Date(startMs + i * 10000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      pts.push(
        `<trkpt lat="${lat}" lon="-122.4194"><ele>120</ele><time>${t}</time></trkpt>`,
      );
    }
    return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Ride</name><trkseg>${pts.join('')}</trkseg></trk></gpx>`;
  };

  const assertToastHidden = (context) => {
    assert.equal(
      h.els.toast.hidden,
      true,
      `${context}: #toast.hidden must be true`,
    );
    assert.equal(
      h.els.toast.hasAttribute('hidden'),
      true,
      `${context}: #toast must have hidden attribute`,
    );
    assert.equal(
      h.els.toast.classList.contains('show'),
      false,
      `${context}: #toast must not have .show class`,
    );
    assert.equal(
      h.els.toast.textContent,
      '',
      `${context}: #toast textContent must be empty`,
    );
  };

  const assertToastVisible = (expectedMsg, context) => {
    assert.equal(
      h.els.toast.hidden,
      false,
      `${context}: #toast.hidden must be false`,
    );
    assert.equal(
      h.els.toast.hasAttribute('hidden'),
      false,
      `${context}: #toast must not have hidden attribute`,
    );
    assert.equal(
      h.els.toast.classList.contains('show'),
      true,
      `${context}: #toast must have .show class`,
    );
    assert.equal(
      h.els.toast.textContent,
      expectedMsg,
      `${context}: #toast textContent must match`,
    );
  };

  // 1. Toast starts hidden on initial boot
  assertToastHidden('initial boot');

  // 2. Load two activity files -> toast shows then auto-hides cleanly
  const f1 = h.makeMockFile(
    'morning.gpx',
    makeSimpleGpx('2026-06-01T08:00:00Z', 15, 37.77),
  );
  const f2 = h.makeMockFile(
    'evening.gpx',
    makeSimpleGpx('2026-06-01T18:00:00Z', 15, 37.78),
  );
  h.els.fileInput.files = [f1, f2];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('evening.gpx');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assertToastVisible('Added 2 files', 'after loading files');
  assert.equal(h.pendingToastTimers(), 1);
  h.flushToastTimers();
  assertToastHidden('after load toast expires');

  // 3. Trim & Join: add a second activity, remove a slice (d.removeSlice), then remove an activity (d.removeActivity)
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ id: 'addActivityBtn' });
  assertToastVisible('Added Activity 2', 'after adding Activity 2');
  assert.equal(h.pendingToastTimers(), 1);

  const sliceMatch =
    /data-remove-slice="([^"]+)" data-activity-id="([^"]+)"/.exec(
      h.els.screen.innerHTML,
    );
  assert.ok(sliceMatch, 'Should render a removable slice button');
  h.clickBtn({
    'data-remove-slice': sliceMatch[1],
    'data-activity-id': sliceMatch[2],
  });
  assertToastVisible('Removed section from activity', 'after removeSlice');
  assert.equal(
    h.pendingToastTimers(),
    1,
    'Previous toast timer must be replaced, not leaked',
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.els.live.textContent, 'Removed section from activity');
  h.flushToastTimers();
  assertToastHidden('after removeSlice toast expires');

  h.clickBtn({ 'data-remove-activity': 'act-2' });
  assertToastVisible('Removed output activity', 'after removeActivity');
  assert.equal(h.pendingToastTimers(), 1);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.els.live.textContent, 'Removed output activity');
  h.flushToastTimers();
  assertToastHidden('after removeActivity toast expires');

  // 4. Files step: delete one of two activities (d.remove)
  h.clickBtn({ 'data-step': '0' });
  h.clickBtn({ 'data-remove': '0' });
  assert.ok(!h.els.screen.innerHTML.includes('morning.gpx'));
  assert.ok(h.els.screen.innerHTML.includes('evening.gpx'));
  assertToastVisible('Removed morning.gpx', 'after removing first file');
  h.flushToastTimers();
  assertToastHidden('after first file removal toast expires');

  // 5. Files step: delete the LAST remaining activity (d.remove)
  h.clickBtn({ 'data-remove': '0' });
  assert.ok(h.els.screen.innerHTML.includes('Drop FIT, GPX or TCX files here'));
  assert.ok(!h.els.screen.innerHTML.includes('evening.gpx'));
  assert.match(
    h.els.screen.innerHTML,
    /<footer[^>]*>[\s\S]*?No files yet[\s\S]*?data-step="1" disabled/,
    'The empty footer should disable navigation after deleting the last activity',
  );
  assert.ok(
    !h.els.screen.innerHTML.includes('class="alert'),
    'No empty alert box should render after deleting the last activity',
  );
  assert.ok(
    !h.els.screen.innerHTML.includes('class="join"'),
    'No join banner should render after deleting the last activity',
  );
  assertToastVisible('Removed evening.gpx', 'after removing last file');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.els.live.textContent, 'Removed evening.gpx');
  h.flushToastTimers();
  assertToastHidden('after last file removal toast expires');

  // 6. Reload file, trigger download toast, then click Start over -> replaces timer and hides cleanly on expiry
  h.els.fileInput.files = [f1];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('morning.gpx');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  h.clickBtn({ 'data-step': '3' });
  h.clickBtn({ id: 'downloadBtn' });
  assertToastVisible('Downloaded morning_edited.gpx', 'after download');
  assert.equal(h.pendingToastTimers(), 1);

  h.clickBtn({ id: 'startOverBtn' });
  assertToastVisible('Started over', 'after Start over');
  assert.equal(
    h.pendingToastTimers(),
    1,
    'Start over must cancel prior toast timer before scheduling new toast',
  );
  h.flushToastTimers();
  assertToastHidden('after Start over toast expires');
});

test('Files step omits top overlap warning banners while keeping inline overlap, join banner, out-of-order, and error alerts', async () => {
  const makeSimpleGpx = (startIso, count, startLat) => {
    const startMs = Date.parse(startIso);
    const pts = [];
    for (let i = 0; i < count; i++) {
      const lat = (startLat + i * 0.0003).toFixed(6);
      const t = new Date(startMs + i * 10000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      pts.push(
        `<trkpt lat="${lat}" lon="-122.4194"><ele>120</ele><time>${t}</time></trkpt>`,
      );
    }
    return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Ride</name><trkseg>${pts.join('')}</trkseg></trk></gpx>`;
  };

  // 1. Overlapping files only: no top .alert.warn banner, inline .pause.conflict and bottom joinBanner intact
  const hOverlap = createDomHarness();
  const f1 = hOverlap.makeMockFile(
    'edge.gpx',
    makeSimpleGpx('2026-06-01T08:00:00Z', 30, 37.77), // 08:00:00..08:04:50
  );
  const f2 = hOverlap.makeMockFile(
    'watch.gpx',
    makeSimpleGpx('2026-06-01T08:02:00Z', 30, 37.78), // 08:02:00..08:06:50 (2m 50s overlap)
  );
  const f3 = hOverlap.makeMockFile(
    'backup.gpx',
    makeSimpleGpx('2026-06-01T08:04:00Z', 30, 37.79), // 08:04:00..08:08:50 (2m 50s overlap)
  );

  hOverlap.els.fileInput.files = [f1, f2, f3];
  hOverlap.els.fileInput.dispatch('change', {
    target: hOverlap.els.fileInput,
  });
  for (
    let i = 0;
    i < 40 &&
    (hOverlap.els.screen.innerHTML.includes('aria-busy="true"') ||
      !hOverlap.els.screen.innerHTML.includes('backup.gpx'));
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  const overlapHtml = hOverlap.els.screen.innerHTML;
  assert.ok(
    !overlapHtml.includes('class="alert warn"'),
    'Overlapping files must not render top .alert.warn banners',
  );
  assert.ok(
    !overlapHtml.includes('before edge.gpx ends'),
    'Overlap banner message must not appear in Files step',
  );
  assert.ok(
    !overlapHtml.includes('before watch.gpx ends'),
    'Second overlap banner message must not appear in Files step',
  );
  const overlapPauseMatches =
    overlapHtml.match(/<div class="pause conflict">2 min overlap<\/div>/g) ||
    [];
  assert.equal(
    overlapPauseMatches.length,
    2,
    'Inline .pause.conflict indicators must remain intact for each overlapping pair',
  );
  assert.ok(
    overlapHtml.includes('<p class="join">'),
    'Bottom joinBanner must remain rendered',
  );
  assert.ok(
    overlapHtml.includes(
      '3 files can be independently trimmed, joined, or split into separate activities in Trim &amp; Join.',
    ),
    'Bottom joinBanner copy must remain unchanged',
  );

  // 2. Combined overlap + out-of-order + parse error: error & out-of-order top banners still render, overlap banner does not
  const hMixed = createDomHarness();
  const fitBuf = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  const m1 = hMixed.makeMockFile(
    'part1.gpx',
    makeSimpleGpx('2026-06-01T08:00:00Z', 30, 37.77), // 08:00:00..08:04:50
  );
  const m2 = hMixed.makeMockFile(
    'part2.gpx',
    makeSimpleGpx('2026-06-01T08:02:00Z', 30, 37.78), // overlaps part1 by 2m 50s
  );
  const m3 = hMixed.makeMockFile(
    'earlier.gpx',
    makeSimpleGpx('2026-06-01T07:30:00Z', 15, 37.76), // out-of-order after part2
  );
  const corrupt = hMixed.makeMockFile('broken.fit', fitBuf.subarray(0, 120));

  hMixed.els.fileInput.files = [m1, m2, m3, corrupt];
  hMixed.els.fileInput.dispatch('change', { target: hMixed.els.fileInput });
  for (
    let i = 0;
    i < 40 &&
    (hMixed.els.screen.innerHTML.includes('aria-busy="true"') ||
      !hMixed.els.screen.innerHTML.includes('earlier.gpx'));
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  const mixedHtml = hMixed.els.screen.innerHTML;
  const alertMatches = mixedHtml.match(/<div class="alert warn"/g) || [];
  assert.equal(
    alertMatches.length,
    2,
    'Exactly two top alerts should render: one error alert and one out-of-order alert (no overlap alert)',
  );
  assert.ok(
    mixedHtml.includes('broken.fit'),
    'Parse error alert must render at top of Files card',
  );
  assert.ok(
    mixedHtml.includes('data-dismiss-error="0"'),
    'Parse error alert must remain dismissible',
  );
  assert.ok(
    mixedHtml.includes('earlier.gpx starts earlier than part2.gpx.'),
    'Out-of-order warning alert must still render at top of Files card',
  );
  assert.ok(
    !mixedHtml.includes('part2.gpx starts 2 min before part1.gpx ends'),
    'Overlap warning alert must be suppressed even when combined with other top alerts',
  );
  assert.ok(
    mixedHtml.includes('<div class="pause conflict">2 min overlap</div>'),
    'Inline overlap indicator must remain intact in mixed state',
  );
  assert.ok(
    mixedHtml.includes('<div class="pause conflict">Out of order</div>'),
    'Inline out-of-order indicator must remain intact in mixed state',
  );
  assert.ok(
    mixedHtml.includes(
      '3 files can be independently trimmed, joined, or split into separate activities in Trim &amp; Join.',
    ),
    'Bottom joinBanner must remain intact in mixed state',
  );

  // Dismissing the error leaves only the out-of-order alert
  hMixed.clickBtn({ 'data-dismiss-error': '0' });
  const afterDismissHtml = hMixed.els.screen.innerHTML;
  const afterDismissAlerts =
    afterDismissHtml.match(/<div class="alert warn"/g) || [];
  assert.equal(afterDismissAlerts.length, 1);
  assert.ok(
    afterDismissHtml.includes('earlier.gpx starts earlier than part2.gpx.'),
  );
  assert.ok(!afterDismissHtml.includes('broken.fit'));
});

test('Step navigation (Next, Back, Review export, stepper) cleanly dismisses active toasts and cancels timers without leaving an empty toast', async () => {
  const h = createDomHarness();
  const makeSimpleGpx = (startIso, count, startLat, withDup = false) => {
    const startMs = Date.parse(startIso);
    const pts = [];
    for (let i = 0; i < count; i++) {
      const lat = (startLat + i * 0.0003).toFixed(6);
      const t = new Date(startMs + i * 10000)
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z');
      pts.push(
        `<trkpt lat="${lat}" lon="-122.4194"><ele>120</ele><time>${t}</time></trkpt>`,
      );
      if (withDup && i === 3) {
        pts.push(
          `<trkpt lat="${lat}" lon="-122.4194"><ele>120</ele><time>${t}</time></trkpt>`,
        );
      }
    }
    return `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Ride</name><trkseg>${pts.join('')}</trkseg></trk></gpx>`;
  };

  const assertToastHidden = (context) => {
    assert.equal(
      h.els.toast.hidden,
      true,
      `${context}: #toast.hidden must be true`,
    );
    assert.equal(
      h.els.toast.hasAttribute('hidden'),
      true,
      `${context}: #toast must have hidden attribute`,
    );
    assert.equal(
      h.els.toast.classList.contains('show'),
      false,
      `${context}: #toast must not have .show class`,
    );
    assert.equal(
      h.els.toast.textContent,
      '',
      `${context}: #toast textContent must be empty`,
    );
    assert.equal(
      h.pendingToastTimers(),
      0,
      `${context}: no stale toast timers should remain pending`,
    );
  };

  const assertToastVisible = (expectedMsg, context) => {
    assert.equal(
      h.els.toast.hidden,
      false,
      `${context}: #toast.hidden must be false`,
    );
    assert.equal(
      h.els.toast.hasAttribute('hidden'),
      false,
      `${context}: #toast must not have hidden attribute`,
    );
    assert.equal(
      h.els.toast.classList.contains('show'),
      true,
      `${context}: #toast must have .show class`,
    );
    assert.equal(
      h.els.toast.textContent,
      expectedMsg,
      `${context}: #toast textContent must match`,
    );
    assert.equal(
      h.pendingToastTimers(),
      1,
      `${context}: exactly one toast timer should be active`,
    );
  };

  const f1 = h.makeMockFile(
    'morning.gpx',
    makeSimpleGpx('2026-06-01T08:00:00Z', 15, 37.77, true),
  );
  const f2 = h.makeMockFile(
    'evening.gpx',
    makeSimpleGpx('2026-06-01T18:00:00Z', 15, 37.78),
  );
  h.els.fileInput.files = [f1, f2];
  h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  for (
    let i = 0;
    i < 40 && !h.els.screen.innerHTML.includes('evening.gpx');
    i++
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assertToastVisible('Added 2 files', 'after loading files');

  // 1. Navigating Next (Files -> Repair) immediately dismisses the upload toast
  h.clickBtn({ 'data-step': '1' });
  assert.ok(h.els.screen.innerHTML.includes('id="stepHeading">Repair</h1>'));
  assert.deepEqual(h.scrollCalls.at(-1), [0, 0]);
  assertToastHidden('after clicking Next from Files to Repair');

  // 2. Apply all fixes on Repair -> immediately click Next (Trim & Join) dismisses toast
  h.clickBtn({ id: 'applyAllFixes' });
  assertToastVisible('All fixes applied', 'after Apply all fixes');
  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('Trim & join'));
  assertToastHidden('after clicking Next from Repair to Trim & Join');

  // 3. Exact #31 scenario: delete an output activity and quickly click Review export
  h.clickBtn({ id: 'addActivityBtn' });
  assertToastVisible('Added Activity 2', 'after adding Activity 2');
  h.clickBtn({ 'data-remove-activity': 'act-2' });
  assertToastVisible('Removed output activity', 'after deleting Activity 2');
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('Export activity'));
  assertToastHidden('after deleting activity and clicking Review export');

  // Rapid Back / Next round-trip keeps toast hidden and never leaves an empty box
  const scrollCountBeforeBack = h.scrollCalls.length;
  h.clickBtn({ 'data-step': '2' });
  assertToastHidden('after clicking Back from Export to Trim & Join');
  assert.equal(h.scrollCalls.length, scrollCountBeforeBack + 1);
  assert.deepEqual(h.scrollCalls.at(-1), [0, 0]);
  h.clickBtn({ 'data-step': '3' });
  assertToastHidden('after clicking Next back to Export');

  // 4. Download toast on Export -> clicking Back immediately dismisses toast
  h.clickBtn({ id: 'downloadBtn' });
  assertToastVisible('Downloaded morning_joined.gpx', 'after download');
  h.clickBtn({ 'data-step': '2' });
  assert.ok(h.els.screen.innerHTML.includes('Trim & join'));
  assertToastHidden('after clicking Back while download toast is visible');

  // 5. Reset Trim & Join toast -> clicking Back to Repair dismisses toast
  h.clickBtn({ id: 'resetTrim' });
  assertToastVisible('Trim & Join reset', 'after resetting Trim & Join');
  h.clickBtn({ 'data-step': '1' });
  assert.ok(h.els.screen.innerHTML.includes('id="stepHeading">Repair</h1>'));
  assertToastHidden('after clicking Back from Trim & Join to Repair');

  // 6. Files step: delete one file -> quickly click Review repairs -> Trim & Join -> Review export
  h.clickBtn({ 'data-step': '0' });
  h.clickBtn({ 'data-remove': '0' });
  assertToastVisible('Removed morning.gpx', 'after deleting file on Files');
  h.clickBtn({ 'data-step': '1' });
  assertToastHidden('after deleting file and clicking Review repairs');
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ 'data-step': '3' });
  assert.ok(h.els.screen.innerHTML.includes('Export activity'));
  assertToastHidden('after rapid Next clicks through to Export');

  // 7. Blocked/invalid step navigation does not corrupt step or prematurely hide active toast
  h.clickBtn({ 'data-step': '2' });
  const sliceMatch =
    /data-remove-slice="([^"]+)" data-activity-id="([^"]+)"/.exec(
      h.els.screen.innerHTML,
    );
  assert.ok(sliceMatch, 'Should render a removable slice');
  h.clickBtn({
    'data-remove-slice': sliceMatch[1],
    'data-activity-id': sliceMatch[2],
  });
  assertToastVisible(
    'Removed section from activity',
    'after removing only slice',
  );
  // Export step is blocked because nonEmptyActivities === 0; clicking data-step="3" or invalid NaN is a no-op
  h.clickBtn({ 'data-step': '3' });
  assert.ok(
    h.els.screen.innerHTML.includes('Trim & join'),
    'Blocked Export navigation must keep user on Trim & Join',
  );
  assertToastVisible(
    'Removed section from activity',
    'blocked Export navigation must leave active toast intact',
  );
  h.clickBtn({ 'data-step': 'not-a-number' });
  assert.ok(
    h.els.screen.innerHTML.includes('Trim & join'),
    'Non-integer data-step must be ignored cleanly',
  );
  assertToastVisible(
    'Removed section from activity',
    'non-integer data-step must leave active toast intact',
  );
  // Clicking Back (step 1) while slice-removal toast is visible dismisses it cleanly
  h.clickBtn({ 'data-step': '1' });
  assertToastHidden('after clicking Back from Trim & Join with empty activity');

  // 8. Subsequent toasts still display and auto-dismiss normally after navigation dismissals
  h.clickBtn({ 'data-step': '2' });
  h.clickBtn({ id: 'resetTrim' });
  assertToastVisible('Trim & Join reset', 'subsequent toast after navigation');
  h.flushToastTimers();
  assertToastHidden('after subsequent toast expires normally');
});

test('Files keeps loaded profiles visible and associates each import and repair profile with its filename', async () => {
  const h = createDomHarness();
  const fit = fs.readFileSync(
    path.join(repoRoot, 'specs/fit/sdk/examples/Activity.fit'),
  );
  const add = (...names) => {
    h.els.fileInput.files = names.map((name) => h.makeMockFile(name, fit));
    h.els.fileInput.dispatch('change', { target: h.els.fileInput });
  };
  const waitForFiles = async (count) => {
    const ready = () =>
      h.els.screen.innerHTML.includes(`data-remove="${count - 1}"`);
    for (let i = 0; i < 80 && !ready(); i++)
      await new Promise((resolve) => setTimeout(resolve, 15));
    assert.ok(ready());
  };
  add('first.fit');
  await waitForFiles(1);
  const profile = /<svg class="file-profile"[^]*?<\/svg>/;
  const first = h.els.screen.innerHTML.match(profile)?.[0];
  assert.ok(first);
  const batch = ['second.fit', 'third.fit', 'fourth.fit'];
  add(...batch);
  const loading = h.els.screen.innerHTML;
  assert.ok(loading.includes(first));
  const imports = loading.split('class="import-row"').slice(1);
  assert.equal(imports.length, batch.length);
  imports.forEach((row, i) => {
    assert.ok(row.includes(`<strong>${batch[i]}</strong>`));
    assert.ok(row.includes(`<progress aria-label="Reading ${batch[i]}"`));
  });
  await waitForFiles(4);
  assert.ok(h.els.screen.innerHTML.includes(first));
  assert.doesNotMatch(h.els.screen.innerHTML, /<progress/);
  for (const step of ['0', '1']) {
    h.clickBtn({ 'data-step': step });
    const html = h.els.screen.innerHTML;
    assert.doesNotMatch(html, /class="ribbon"/);
    const rows = html
      .split(step === '0' ? 'class="row"' : 'class="repair-group-head"')
      .slice(1);
    assert.equal(rows.length, 4);
    rows.forEach((row, i) => {
      assert.ok(row.includes(`<strong>${['first.fit', ...batch][i]}</strong>`));
      assert.ok(row.match(profile)?.[0].includes(`id="profile-file-${i + 1}"`));
    });
  }
});
