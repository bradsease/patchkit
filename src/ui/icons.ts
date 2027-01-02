// Local SVG icons and Contour brand mark.

const ICON_PATHS = {
  check: 'M5 12l4 4L19 6',
  close: 'M6 6l12 12M18 6L6 18',
  next: 'M4 12h16m-7-7 7 7-7 7',
  back: 'M20 12H4m7-7-7 7 7 7',
  lock: 'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2zm1 0V7a5 5 0 1 1 10 0v3m-5 4v3',
  moon: 'M20.7 14A9 9 0 0 1 10 3.3 9 9 0 1 0 20.7 14Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  plus: 'M5 12h14M12 5v14',
  upload: 'M12 16V4M7 9l5-5 5 5M5 20h14',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  alert: 'M12 8v5m0 3v.2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
  reset: 'M3 4v6h6M4 9a9 9 0 1 1 1 9',
  heart: 'M12 21 3.8 13C-2 6.7 6 0 12 6.4 18 0 26 6.7 20.2 13Z',
  cadence: 'M3 13A9 9 0 1 1 7 20M12 13l5-6M10 13a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  power: 'M14 2 4 14h7l-1 8 10-12h-7Z',
  elevation: 'm2 19 8-15 5 9 3-5 5 11ZM7 10l3 2 3-2',
  calories:
    'M12 22C4 22 1.5 14 7 8l2 3c2-3 3-6 2-9 4 2 9 8 9 13 0 4-3 7-8 7Zm0 0c-5-2-2-6 0-8 2 2 5 6 0 8Z',
  laps: 'M5 22V4q4-2 8 0t7 0v10q-3 2-7 0t-8 0',
  join: 'M6 4v4a6 6 0 0 0 6 6M18 4v4a6 6 0 0 1-6 6v6',
  edit: 'M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z',
} satisfies Record<string, string>;

export type IconName = keyof typeof ICON_PATHS;

export function icon(name: IconName, size = 18): string {
  const d = ICON_PATHS[name];
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
}

export function brandMark(): string {
  return `<div class="brand"><svg width="30" height="24" viewBox="0 0 30 24" aria-hidden="true"><path d="M1 22L10 8l5 7 4-5 10 12z" fill="currentColor"/><circle cx="22.5" cy="5" r="3.6" fill="var(--a)"/></svg>Patch Kit</div>`;
}
