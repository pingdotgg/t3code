/**
 * What the surface needs from the app it runs in, passed as the surface's `host` option. Fields an
 * app leaves out get the defaults: a plain ResizeObserver, English labels and no monospace probe.
 */
export interface GhosttyHost {
  readonly observeResize: (element: Element, callback: () => void) => () => void;
  /** Rejects proportional fonts so the grid stays aligned; true accepts any family. */
  readonly isMonospaceFamily: (family: string) => boolean;
  readonly labels: () => { readonly input: string; readonly scrollback: string };
  /** Called when `labels` would return new strings, such as after a locale change. */
  readonly subscribeLabels: (listener: () => void) => () => void;
  readonly selectionMultiClickIntervalMs: number;
  /** Whether a middle click pastes the selection (Linux primary selection); desktop can turn it off. */
  readonly primaryPasteEnabled: () => boolean;
  /** Page zoom of the app's window, 1 when unknown; Chromium scales legacy wheel deltas by it. */
  readonly windowZoomFactor: () => number;
  /** Whether a pointer move belongs to a press, for platforms that move with another pointer. */
  readonly isPressMove: (
    press: { readonly pointerId: number; readonly pointerType: string },
    move: PointerEvent,
  ) => boolean;
}

// Chromium's page zoom levels, with 1 first so it wins when the window size says nothing.
const BROWSER_ZOOM_LEVELS = [
  1,
  0.25,
  1 / 3,
  0.5,
  2 / 3,
  0.75,
  0.8,
  0.9,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
  2.5,
  3,
  4,
  5,
];

// A tab cannot read its zoom. devicePixelRatio is zoom times display scale, usually in quarter
// steps, which leaves a few levels; 1 always stays, for odd scales. The window's outer to inner
// size picks one. Browser panels only make that ratio larger, so the smaller axis is closer.
// Firefox scales the outer size too, which gives 1, and its wheelDelta ignores zoom.
export function browserZoomFactor(): number {
  const { devicePixelRatio, innerHeight, innerWidth, outerHeight, outerWidth } = window;
  const levels = BROWSER_ZOOM_LEVELS.filter((level) => {
    const quarters = (devicePixelRatio / level) * 4;
    return level === 1 || (quarters > 3.99 && Math.abs(quarters - Math.round(quarters)) < 0.01);
  });
  const estimate = Math.min(outerWidth / innerWidth, outerHeight / innerHeight);
  const distance = (level: number) => Math.abs(Math.log(level / estimate));
  return levels.reduce((best, level) => (distance(level) < distance(best) ? level : best));
}

export const defaultGhosttyHost: GhosttyHost = {
  observeResize: (element, callback) => {
    const observer = new ResizeObserver(() => callback());
    observer.observe(element);
    return () => observer.disconnect();
  },
  isMonospaceFamily: () => true,
  labels: () => ({ input: "Terminal input", scrollback: "Terminal scrollback" }),
  subscribeLabels: () => () => {},
  selectionMultiClickIntervalMs: 500,
  primaryPasteEnabled: () => true,
  windowZoomFactor: () => 1,
  isPressMove: (press, move) => move.pointerId === press.pointerId,
};

export const resolveGhosttyHost = (overrides: Partial<GhosttyHost> | undefined): GhosttyHost =>
  overrides === undefined ? defaultGhosttyHost : { ...defaultGhosttyHost, ...overrides };
