/** Minimal AtomRegistry shape observed passively by the behavior probe without importing it. */
export interface PerfProbeRegistry {
  readonly getNodes: () => ReadonlyMap<unknown, unknown>;
}

/** Input points and timeline marks for mobile:metrics; null unless the env-gated behavior probe loaded. */
export interface PerfProbe {
  readonly touchStart: () => void;
  readonly touchEnd: () => void;
  /** A native menu item's JS handler ran: the first point JS sees of a tap inside a native menu. */
  readonly menuAction: () => void;
  /** The composer's text changed: one key. */
  readonly key: () => void;
  /** A named point of a launch or a return to the foreground, for the reopen cases. */
  readonly mark: (name: string) => void;
  /** Marks a state transition only when `value` changes for `key` (e.g. `connection:<env>`). */
  readonly markChange: (key: string, value: string) => void;
  /** Registers the app's AtomRegistry passively so timeline sampling never eagerly imports it. */
  readonly registerRegistry: (registry: PerfProbeRegistry) => void;
  /** A thread's timeline rows became visible. */
  readonly contentShown: (thread: string) => void;
}

// behavior-probe-entry runs before the app's modules in index.ts, so this is read after it installs.
export const perfProbe: PerfProbe | null =
  (globalThis as { __t3PerfProbe?: PerfProbe }).__t3PerfProbe ?? null;
