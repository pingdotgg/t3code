/**
 * What the surface needs from the app it runs in. Apps without their own versions get the
 * defaults: a plain ResizeObserver, English labels and no monospace probe.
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

const defaultHost: GhosttyHost = {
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

let host: GhosttyHost = defaultHost;

/** Sets the app's host functions once, before the first surface is created. */
export function configureGhosttyHost(overrides: Partial<GhosttyHost>): void {
  host = { ...host, ...overrides };
}

export function ghosttyHost(): GhosttyHost {
  return host;
}
