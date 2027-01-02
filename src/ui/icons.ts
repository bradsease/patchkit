// Local bundled SVG icons, brand mark, and decorative paper-cut mountains for Field guide.

const ICON_PATHS = {
  check: 'M5 12l4 4L19 6',
  close: 'M6 6l12 12M18 6L6 18',
  next: 'M4 12h16m-7-7 7 7-7 7',
  back: 'M20 12H4m7-7-7 7 7 7',
  lock: 'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2zm1 0V7a5 5 0 1 1 10 0v3m-5 4v3',
  moon: 'M20.7 14A9 9 0 0 1 10 3.3 9 9 0 1 0 20.7 14Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  plus: 'M5 12h14M12 5v14',
  upload: 'M12 16V3M6 9l6-6 6 6M4 15v5h16v-5',
  download: 'M12 3v13m-6-6 6 6 6-6M4 16v5h16v-5',
  alert: 'M12 8v5m0 3v.2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
  pause: 'M9 5v14M15 5v14',
  reset: 'M3 4v6h6M4 9a9 9 0 1 1 1 9',
  heart: 'M12 21 3.8 13C-2 6.7 6 0 12 6.4 18 0 26 6.7 20.2 13Z',
  cadence: 'M3 13A9 9 0 1 1 7 20M12 13l5-6M10 13a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  power: 'M14 2 4 14h7l-1 8 10-12h-7Z',
  elevation: 'm2 19 8-15 5 9 3-5 5 11ZM7 10l3 2 3-2',
  calories:
    'M12 22C4 22 1.5 14 7 8l2 3c2-3 3-6 2-9 4 2 9 8 9 13 0 4-3 7-8 7Zm0 0c-5-2-2-6 0-8 2 2 5 6 0 8Z',
  laps: 'M5 22V4q4-2 8 0t7 0v10q-3 2-7 0t-8 0',
  jump: 'M2 13h5l3-10 4 18 3-10 2 2h3',
  repeat: 'M9 9h11v12H9zM5 15H3V3h12v2',
  number: 'M4 8h16M4 16h16M10 3 7 21M17 3l-3 18',
  salvage:
    'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9l-3.8 3.8Z',
  join: 'm4 3 8 8 8-8m-8 8v10m-4-4 4 4 4-4',
  edit: 'M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z',
} satisfies Record<string, string>;

export type IconName = keyof typeof ICON_PATHS;

export function icon(name: IconName, size = 18): string {
  const d = ICON_PATHS[name];
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
}

export function brandMark(): string {
  return `<div class="brand"><svg class="logo" viewBox="0 0 43 35" aria-hidden="true"><circle cx="31" cy="9" r="6" fill="var(--sun)"/><path d="M0 31 16 4l7 12 4-5 15 20H0Z" fill="currentColor"/><path d="m6 27 10-18 4 8-4-2-2 5-1-1ZM19 29l8-13 8 11-8-7Z" fill="var(--paper)"/></svg>Patch Kit</div>`;
}

let cachedMountains: string | null = null;
export function mountainsIllustration(): string {
  if (cachedMountains !== null) return cachedMountains;
  let forest = '';
  for (let i = 0; i < 82; i++) {
    const x = 4 * i + 38;
    const y = 125 - 0.00061 * x * x + 5 * Math.sin(i * 0.18);
    const h = 8 + ((i * 37) % 23) * (x / 310);
    forest += `<path transform="translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${(h / 40).toFixed(3)})" d="M0-40 6-25 3-26 9-14 6-15 12-2 2-4 2 1h-4v-5l-10 2 6-13-3 1 6-12-3 1Z"/>`;
  }
  cachedMountains = `<svg class="scenery" aria-hidden="true" focusable="false" viewBox="0 0 350 124" preserveAspectRatio="xMaxYMax meet">
    <defs><linearGradient id="pk-mist"><stop stop-color="var(--surface)"/><stop offset=".53" stop-color="var(--surface)" stop-opacity="0"/></linearGradient></defs>
    <circle fill="var(--sun)" cx="225" cy="44" r="24"/>
    <path fill="var(--a)" opacity=".13" d="M0 99 42 83 81 73 100 60 129 71 160 49 201 66 233 49 252 56 310 15 350 42V124H0Z"/>
    <path fill="var(--a)" opacity=".31" d="M0 117 71 91 94 88 151 51 163 54 185 35 214 66 228 71 240 78 290 56 350 38V124H0Z"/>
    <path fill="var(--surface)" opacity=".88" d="m128 69 23-18 12 3 22-19 23 25-17-11 1 7-9-10-19 16 8-11-8 6-9-2-7 7 1-6Z"/>
    <g fill="var(--a)"><path opacity=".50" d="M0 124 61 97 113 86 141 75 173 81 205 92 243 74 263 72 299 49 315 52 350 28V124Z"/>
    <path opacity=".76" d="M28 124 120 104 170 93 206 99 258 87 305 64 350 57V124Z"/>
    <g opacity=".94">${forest}<path d="M66 124 164 110 222 93 254 86 306 71 350 46V124Z"/></g></g>
    <g fill="none" stroke="var(--a)" opacity=".67" stroke-width="1.2"><path d="M83 40q5-1 8 3 1-4 7-5m9-9q4-1 6 2 1-3 6-4m-1 19q4-1 6 2 1-3 5-4"/></g>
    <path fill="url(#pk-mist)" d="M0 0h350v124H0Z"/></svg>`;
  return cachedMountains;
}
