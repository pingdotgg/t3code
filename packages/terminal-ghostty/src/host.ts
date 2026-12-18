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
};

export const resolveGhosttyHost = (overrides: Partial<GhosttyHost> | undefined): GhosttyHost =>
  overrides === undefined ? defaultGhosttyHost : { ...defaultGhosttyHost, ...overrides };
