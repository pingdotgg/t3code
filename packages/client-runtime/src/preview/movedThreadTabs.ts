import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  PreviewCloseInput,
  PreviewOpenInput,
  PreviewSessionSnapshot,
} from "@t3tools/contracts/preview";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";

/** `httpBaseUrl`'s origin, which serves an environment's own files to its browser tabs. */
export const environmentOrigin = (httpBaseUrl: string | null | undefined): string | null =>
  (httpBaseUrl && URL.parse(httpBaseUrl)?.origin) || null;

/**
 * Whether `url` means something else on every machine, such as a dev server on localhost. The
 * environment's own origin does not: it can be a loopback address too, and still serves its files.
 */
export function previewUrlNeedsMachine(url: string, ownOrigin: string | null): boolean {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    parsed.origin !== ownOrigin &&
    (isLoopbackHost(parsed.hostname) || isWildcardHost(parsed.hostname))
  );
}

/** Names a tab for `PreviewOpenInput.continues`, the same from every client that shows it. */
export const continuedPreviewTab = (from: ScopedThreadRef, tabId: string): string =>
  `${from.environmentId}:${tabId}`;

/**
 * Whether a client that only watches the tab takes it along. A desktop app holds the page of one
 * that is not headless and takes it along itself, still loaded. A file the machine serves opens
 * only with the access the tab already has.
 */
export function watchedTabContinues(
  tab: Pick<PreviewSessionSnapshot, "runtime" | "headless" | "navStatus">,
  ownOrigin: string | null,
): boolean {
  return (
    tab.runtime === "server" &&
    tab.headless === true &&
    (tab.navStatus._tag === "Idle" || URL.parse(tab.navStatus.url)?.origin !== ownOrigin)
  );
}

/**
 * Opens the browser tabs of a moved thread again where it continues, and closes them here. Settles
 * once they are open.
 */
export async function continueWatchedTabs(input: {
  readonly from: ScopedThreadRef;
  readonly to: ScopedThreadRef;
  readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly ownOrigin: string | null;
  /** Resolves false when the tab did not open. */
  readonly open: (target: {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly input: PreviewOpenInput;
  }) => Promise<boolean>;
  readonly close: (target: {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly input: PreviewCloseInput;
  }) => Promise<unknown>;
}): Promise<void> {
  const { from, to } = input;
  for (const tab of input.tabs) {
    // An agent keeps a tab it did not reveal for its own work, which starts over there.
    if (tab.reveal === false || !watchedTabContinues(tab, input.ownOrigin)) continue;
    const opened = await input.open({
      environmentId: to.environmentId,
      input: {
        threadId: to.threadId,
        runtime: "server",
        continues: continuedPreviewTab(from, tab.tabId),
        ...(tab.navStatus._tag === "Idle" ? {} : { url: tab.navStatus.url }),
        ...(tab.viewport === undefined ? {} : { viewport: tab.viewport }),
        ...(tab.profileId === undefined ? {} : { profileId: tab.profileId }),
        ...(tab.zoomFactor === undefined ? {} : { zoomFactor: tab.zoomFactor }),
        ...(tab.colorScheme === undefined ? {} : { colorScheme: tab.colorScheme }),
      },
    });
    if (!opened) continue;
    void input.close({
      environmentId: from.environmentId,
      input: { threadId: from.threadId, tabId: tab.tabId },
    });
  }
}
