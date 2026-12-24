const UNLOAD_AFTER_MS = 10 * 60_000;
/** A burst of opened links must not fill memory before the first of them is ten minutes old. */
const MAX_LOADED_INACTIVE_TABS = 8;
const SWEEP_INTERVAL_MS = 30_000;

interface InactiveBrowserTab {
  readonly inactiveSince: number;
  /** When a page that had to stay loaded is asked again. */
  retryAt: number;
  readonly unload: () => Promise<void>;
}

const inactiveTabs = new Map<string, InactiveBrowserTab>();
let sweepTimer: number | null = null;

function sweep(): void {
  const now = Date.now();
  const newestFirst = [...inactiveTabs.values()].toSorted(
    (left, right) => right.inactiveSince - left.inactiveSince,
  );
  for (const [index, tab] of newestFirst.entries()) {
    const expired = now - tab.inactiveSince >= UNLOAD_AFTER_MS;
    if ((!expired && index < MAX_LOADED_INACTIVE_TABS) || now < tab.retryAt) continue;
    tab.retryAt = now + UNLOAD_AFTER_MS;
    void tab.unload();
  }
}

/** Unloads a loaded tab's page once nobody has used it for a while. Call the result when it is used again. */
export function trackInactiveBrowserTab(
  tabId: string,
  unload: InactiveBrowserTab["unload"],
): () => void {
  const tab: InactiveBrowserTab = { inactiveSince: Date.now(), retryAt: 0, unload };
  inactiveTabs.set(tabId, tab);
  sweepTimer ??= window.setInterval(sweep, SWEEP_INTERVAL_MS);
  return () => {
    if (inactiveTabs.get(tabId) !== tab) return;
    inactiveTabs.delete(tabId);
    if (inactiveTabs.size > 0 || sweepTimer === null) return;
    window.clearInterval(sweepTimer);
    sweepTimer = null;
  };
}
