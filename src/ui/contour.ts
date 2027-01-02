// Draw once outside the editor. Crop to the viewport without a full-size animated layer.
export function contourBackground(): string {
  function ring(cx: number, cy: number, radius: number, phase: number): string {
    const points = Array.from({ length: 48 }, (_, i) => {
      const a = (i / 48) * Math.PI * 2;
      const r =
        radius *
        (1 +
          0.13 * Math.sin(3 * a + phase) +
          0.07 * Math.sin(5 * a + 2 * phase) +
          0.04 * Math.sin(9 * a + 3 * phase));
      return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r * 0.72 };
    });
    // Cubic segments with a shared tangent at each point, including the seam.
    let path = `M${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (const [i, p] of points.entries()) {
      const prev = points[(i + points.length - 1) % points.length];
      const next = points[(i + 1) % points.length];
      const after = points[(i + 2) % points.length];
      path +=
        'C' +
        [
          p.x + (next.x - prev.x) / 6,
          p.y + (next.y - prev.y) / 6,
          next.x - (after.x - p.x) / 6,
          next.y - (after.y - p.y) / 6,
          next.x,
          next.y,
        ]
          .map((v) => v.toFixed(1))
          .join(' ');
    }
    return `<path d="${path}"/>`;
  }
  const rings = [];
  for (let i = 1; i <= 14; i++) rings.push(ring(1180, 260, i * 42, i * 0.35));
  for (let i = 1; i <= 10; i++) rings.push(ring(300, 880, i * 50, 2 + i * 0.3));
  return `<svg viewBox="0 80 1600 1120" preserveAspectRatio="xMidYMin slice">${rings.join('')}</svg>`;
}

// The path stretches horizontally. Position the markers separately so they
// stay circular at every width and line up with the four button centers.
function routePoint(step: number) {
  const x = (step + 0.5) / 4;
  const y =
    20 + 6 * Math.sin(x * Math.PI * 4 + 0.7) + 2.5 * Math.sin(x * Math.PI * 11);
  return { x, y };
}

function markerPosition(step: number) {
  const { x, y } = routePoint(step);
  return { left: `${x * 100}%`, top: `${y}px` };
}

function progressClip(step: number): string {
  // The path's fill box runs from the first waypoint to the last.
  // Leave vertical room for the stroke at the peaks and valleys.
  return `inset(-50% ${((3 - step) / 3) * 100}% -50% 0) fill-box`;
}

const routePath =
  'M' +
  Array.from({ length: 91 }, (_, i) => {
    const { x, y } = routePoint(i / 30);
    return `${(x * 840).toFixed(1)} ${y.toFixed(1)}`;
  }).join('L');

export function routeLine(step: number): string {
  const point = markerPosition(step);
  return `<div class="route" aria-hidden="true">
    <svg viewBox="0 0 840 40" preserveAspectRatio="none">
      <defs><linearGradient id="routeGrad"><stop stop-color="var(--a)"/><stop offset="1" stop-color="var(--a2)"/></linearGradient></defs>
      <path class="route-base" d="${routePath}"/>
      <path class="route-progress" d="${routePath}" style="clip-path:${progressClip(step)}"/>
    </svg>
    ${[0, 1, 2, 3]
      .map((i) => {
        const p = markerPosition(i);
        return `<i class="waypoint${i <= step ? ' passed' : ''}" style="left:${p.left};top:${p.top}"></i>`;
      })
      .join('')}
    <i class="marker" style="left:${point.left};top:${point.top}"></i>
  </div>`;
}

function reduceMotion(): boolean {
  return (
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  );
}

const ease = 'cubic-bezier(.2,.8,.2,1)';

function enter(element: Element | null, delay = 0, dx = 0): void {
  element?.animate(
    [
      { opacity: 0, transform: `translate(${dx}px, 10px)` },
      { opacity: 1, transform: 'none' },
    ],
    { duration: 330, delay, easing: ease, fill: 'backwards' },
  );
}

// Bound the number of animated surfaces even when importing a large batch.
export function revealNewProfiles(list: Element, start: number): void {
  if (reduceMotion() || !list.animate) return;
  const profiles = list.querySelectorAll('.file-profile');
  for (let i = start; i < Math.min(start + 3, profiles.length); i++) {
    profiles[i].animate(
      [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0)' }],
      {
        duration: 560,
        delay: (i - start) * 65,
        easing: ease,
        fill: 'backwards',
      },
    );
  }
}

export function popControl(element: Element | null): void {
  if (!element?.animate || reduceMotion()) return;
  element.animate(
    [
      { transform: 'scale(.72)', opacity: 0.4 },
      { transform: 'scale(1.08)' },
      { transform: 'scale(1)', opacity: 1 },
    ],
    { duration: 320, easing: ease },
  );
}

// Screen contents are replaced on each edit. Carry the previous positions
// across the render to animate only controls whose selection changed.
export function captureControls(screen: HTMLElement): () => void {
  if (reduceMotion() || !screen.animate) return () => {};
  const thumbs = Array.from(
    screen.querySelectorAll<HTMLElement>('.thumb'),
    (el) => el.style.transform,
  );
  const fixes = Array.from(screen.querySelectorAll('.switch'), (el) =>
    el.getAttribute('aria-checked'),
  );
  const motion = { duration: 500, easing: 'cubic-bezier(.34,1.56,.64,1)' };
  return () => {
    screen.querySelectorAll<HTMLElement>('.thumb').forEach((el, i) => {
      const from = thumbs[i];
      if (from && el.style.transform !== from) {
        if (el.closest('.formats'))
          enter(screen.querySelector('.format-description'));
        el.animate(
          [{ transform: from }, { transform: el.style.transform }],
          motion,
        );
      }
    });
    let animated = 0;
    screen.querySelectorAll('.switch').forEach((el, i) => {
      const checked = el.getAttribute('aria-checked');
      if (fixes[i] && fixes[i] !== checked && animated < 4) {
        if (!animated)
          popControl(
            el.closest('.repair-group')?.querySelector('.badge') ?? null,
          );
        animated++;
        el.querySelector('span')?.animate(
          [
            {
              transform:
                checked === 'true' ? 'translateX(0)' : 'translateX(18px)',
            },
            {},
          ],
          motion,
        );
      }
    });
  };
}

// Move related controls together, including the card surface behind them.
// Skip distant cards and keep the whole stagger short on tall displays.
function enterTrimGroups(screen: HTMLElement): void {
  // Only the list of activity cards grows without bound. Keep the actions
  // and stream controls in the sequence even after a long recording list.
  const limit = window.innerHeight * 2;
  const groups = Array.from(
    screen.querySelectorAll('.trim-editor > *, .trim-editor + section, .foot'),
  ).filter(
    (group) =>
      !group.matches('.act-card') || group.getBoundingClientRect().top < limit,
  );
  const spacing = Math.min(50, 250 / Math.max(1, groups.length - 1));
  groups.forEach((group, i) => enter(group, 45 + i * spacing));
}

export function animateStep(
  screen: HTMLElement,
  from: number | null,
  step: number,
): void {
  if (reduceMotion() || !screen.animate) return;
  const direction = from === null ? 0 : Math.sign(step - from);
  enter(screen.querySelector('.hero'), 0, direction * 12);
  if (step === 2) {
    enterTrimGroups(screen);
  } else {
    const items = screen.querySelectorAll(
      '.file-list .row, .drop .art, .repair-group-head, .formats, .export-card',
    );
    for (let i = 0; i < Math.min(items.length, 2); i++) {
      enter(items[i], 45 + i * 50);
    }
  }

  const marker = screen.querySelector('.marker');
  marker?.classList.add('arriving');
  if (from === null) return;
  const motion = { duration: 520, easing: 'cubic-bezier(.45,0,.2,1)' };
  const width = screen.clientWidth;
  const end = routePoint(step);
  // Translate relative to the final waypoint without laying out each frame.
  const frames = Array.from({ length: 31 }, (_, i) => {
    const pt = routePoint(from + ((step - from) * i) / 30);
    return { translate: `${(pt.x - end.x) * width}px ${pt.y - end.y}px` };
  });
  marker?.animate(frames, motion);
  screen
    .querySelector('.route-progress')
    ?.animate(
      [{ clipPath: progressClip(from) }, { clipPath: progressClip(step) }],
      motion,
    );
}

export function revealTheme(button: HTMLElement, apply: () => void): void {
  if (
    !document.startViewTransition ||
    reduceMotion() ||
    window.matchMedia('(pointer: coarse), (max-width: 640px)').matches
  ) {
    apply();
    return;
  }
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2,
    y = rect.top + rect.height / 2;
  const radius = Math.hypot(
    Math.max(x, innerWidth - x),
    Math.max(y, innerHeight - y),
  );
  const transition = document.startViewTransition(apply);
  void transition.ready.then(
    () => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${radius}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration: 700,
          easing: 'cubic-bezier(.65,0,.25,1)',
          pseudoElement: '::view-transition-new(root)',
        },
      );
    },
    () => {
      // A second toggle or an inactive document can skip the transition.
    },
  );
}
