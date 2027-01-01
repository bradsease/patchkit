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
 * renders the Field guide empty state, and executes core UI flows without runtime errors.
 */
function createDomHarness() {
  const listeners = new Map();
  let lastDownload = null;
  let lastBlobContent = null;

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
    getAttribute(k) {
      return this.attrs[k] ?? null;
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

  const storage = new Map();
  const unrefSetTimeout = (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const sandbox = {
    console,
    setTimeout: unrefSetTimeout,
    clearTimeout,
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
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
      matchMedia: () => ({ matches: false }),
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
    getLastDownload: () => lastDownload,
    getLastBlobContent: () => lastBlobContent,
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
  };
}

test('compiled app.js bundle boots empty, handles valid + corrupt files, units, theme, repair, and lossy export confirmation', async () => {
  const h = createDomHarness();

  // 1. Starts empty with no preloaded examples, Field guide branding, and local privacy message
  assert.ok(h.els.screen.innerHTML.includes('Drop activity files here'));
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

  // Navigate to Export -> shows both activity files + ZIP summary and downloads a valid .zip
  h.clickBtn({ 'data-step': '3' });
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

test('compiled styles.css keeps base .btn rules and disables pointer events on hidden range inputs', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'styles.css'), 'utf8');
  assert.ok(
    /\.btn,\s*\.icon\s*\{[\s\S]*?border:\s*1px solid var\(--line\)/.test(css),
    'Base .btn, .icon rule must define border and button styling',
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
