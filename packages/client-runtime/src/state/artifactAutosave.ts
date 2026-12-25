// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- An editor calls this from event handlers, outside an Effect runtime.
import type { Artifact, ArtifactVersion } from "@t3tools/contracts/artifacts";

/** Short enough that the edit is stored before the person has typed a request to the agent. */
const PAUSE_MS = 1_000;
/** A file this big takes a while to write and send, so it waits for a longer break. */
const LARGE_FILE_BYTES = 2_000_000;
const LARGE_FILE_PAUSE_MS = 5_000;
/** The longest that typing without a pause goes unsaved. */
const MAX_WAIT_MS = 15_000;
const RETRY_MS = 5_000;
/** How often a closed edit tries again after someone else was first. */
const CLOSING_TRIES = 3;

export type ArtifactSaveResult =
  | { readonly status: "saved"; readonly artifact: Artifact }
  /** Someone stored `newest` meanwhile. Nothing was saved. */
  | { readonly status: "conflict"; readonly newest: ArtifactVersion }
  | { readonly status: "failed"; readonly error: unknown };

export type ArtifactEditStatus =
  | { readonly step: "untouched" | "saving" | "saved" | "failed" }
  | { readonly step: "conflict"; readonly newest: ArtifactVersion };

/** Whether `version` was stored after `base`. One version can be stored more than once. */
export const isNewerArtifactVersion = (version: ArtifactVersion, base: ArtifactVersion) =>
  version.version > base.version ||
  (version.version === base.version && version.createdAt > base.createdAt);

/**
 * Saves a round of editing while the person types. There is no Save to forget, so an agent asked
 * for a change always starts from what is on screen.
 */
export function createArtifactAutosave<Contents>(options: {
  /** The version the editor opened with. */
  readonly base: ArtifactVersion;
  readonly read: () => Promise<Contents>;
  readonly save: (base: ArtifactVersion, contents: Contents) => Promise<ArtifactSaveResult>;
  /** `base` is the newest version that holds the person's edit. */
  readonly onStatus: (status: ArtifactEditStatus, base: ArtifactVersion) => void;
}) {
  let base = options.base;
  let typed = 0;
  let stored = 0;
  let conflict: ArtifactVersion | null = null;
  let waitingSince = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<boolean> | null = null;
  /** What the editor held when it closed. It cannot be asked again. */
  let last: { readonly upTo: number; readonly contents: Promise<Contents> } | null = null;

  let shown = { step: "untouched" as ArtifactEditStatus["step"], base };
  /** Every keystroke reports its status, and only a new one is worth drawing. */
  const report = (status: ArtifactEditStatus) => {
    if (status.step === shown.step && base === shown.base) return;
    shown = { step: status.step, base };
    options.onStatus(status, base);
  };

  const flushIn = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), delay);
  };

  const write = async (): Promise<boolean> => {
    const { upTo, contents } = last ?? { upTo: typed, contents: options.read() };
    waitingSince = Date.now();
    report({ step: "saving" });
    let result: ArtifactSaveResult;
    try {
      result = await options.save(base, await contents);
    } catch (error) {
      result = { status: "failed", error };
    }
    if (result.status === "saved") {
      base = result.artifact.latest;
      stored = upTo;
    }
    conflict = result.status === "conflict" ? result.newest : null;
    if (result.status === "failed" && last === null) flushIn(RETRY_MS);
    report(
      result.status === "conflict"
        ? { step: "conflict", newest: result.newest }
        : { step: result.status === "saved" && stored < typed ? "saving" : result.status },
    );
    return result.status === "saved";
  };

  /** Saves now. Resolves to the version that holds everything typed so far, or null. */
  const flush = async (): Promise<ArtifactVersion | null> => {
    clearTimeout(timer);
    while (running !== null || stored < typed) {
      if (running === null && conflict !== null) return null;
      running ??= write().finally(() => {
        running = null;
      });
      if (!(await running)) return null;
    }
    return base;
  };

  /** After a conflict, saves over the newer version, which stays in the history. */
  const overwrite = () => {
    base = conflict ?? base;
    conflict = null;
    return flush();
  };

  return {
    /** Call on every change. */
    changed: () => {
      const now = Date.now();
      if (stored === typed) waitingSince = now;
      typed += 1;
      report(conflict === null ? { step: "saving" } : { step: "conflict", newest: conflict });
      const pause = base.sizeBytes > LARGE_FILE_BYTES ? LARGE_FILE_PAUSE_MS : PAUSE_MS;
      flushIn(Math.max(0, Math.min(pause, waitingSince + MAX_WAIT_MS - now)));
    },
    flush,
    overwrite,
    /** Drops what is not saved yet. */
    discard: () => {
      clearTimeout(timer);
      stored = typed;
    },
    /**
     * The editor is closing: reads it while it still can, then finishes saving without it. Leaving
     * is no answer to a conflict, so both texts are kept: the person's on top of the newer one.
     */
    close: async () => {
      if (stored < typed) {
        last = { upTo: typed, contents: options.read() };
        // A save already under way may turn out to hold everything, and then nobody awaits this.
        last.contents.catch(() => undefined);
      }
      let saved = await flush();
      for (
        let tries = 0;
        saved === null && conflict !== null && tries < CLOSING_TRIES;
        tries += 1
      ) {
        saved = await overwrite();
      }
      return saved;
    },
  };
}
