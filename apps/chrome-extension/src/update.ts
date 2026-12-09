// @effect-diagnostics globalDate:off - The extension runs without an Effect runtime.
const RELOADED_FOR_KEY = "reloadedFor";
const CARRY_OVER_KEY = "carryOver";
const CARRY_OVER_MAX_AGE_MS = 120_000;

/** The build running now; T3 Code's bundled copy carries the same id when they match. */
export const runningBuild = () => {
  const manifest = chrome.runtime.getManifest();
  return manifest.version_name ?? manifest.version;
};

/** Reloading empties session storage, so an update reload carries it over through local storage. */
export const sessionRestored: Promise<void> = (async () => {
  const stored = (await chrome.storage.local.get(CARRY_OVER_KEY))[CARRY_OVER_KEY] as
    | { readonly at?: unknown; readonly data?: unknown }
    | undefined;
  if (stored === undefined) return;
  await chrome.storage.local.remove(CARRY_OVER_KEY);
  if (
    typeof stored.at === "number" &&
    Date.now() - stored.at < CARRY_OVER_MAX_AGE_MS &&
    typeof stored.data === "object" &&
    stored.data !== null
  ) {
    await chrome.storage.session.set(stored.data as Record<string, unknown>);
  }
})().catch(() => undefined);

/**
 * Reloads into the build T3 Code bundles. Once per build: if Chrome loaded this extension from
 * another folder, the reload brings back the same build and must not loop.
 */
export const updateTo = async (build: string) => {
  if (build === "" || build === runningBuild()) return;
  if ((await chrome.storage.local.get(RELOADED_FOR_KEY))[RELOADED_FOR_KEY] === build) return;
  await sessionRestored;
  await chrome.storage.local.set({
    [RELOADED_FOR_KEY]: build,
    [CARRY_OVER_KEY]: { at: Date.now(), data: await chrome.storage.session.get(null) },
  });
  chrome.runtime.reload();
};
