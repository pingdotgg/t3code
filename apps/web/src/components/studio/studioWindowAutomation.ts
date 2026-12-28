import type { StudioAutomationWindow, StudioWindowTab } from "./studioAutomationDispatch";
import type { StudioWindowOwnership } from "./studioWindowOwner";

/** What every host provides, whichever page it runs in. */
export type StudioAutomationBase = Omit<
  StudioAutomationWindow,
  "studioWindow" | "tabs" | "studioTabScope" | "newStudioTabScope" | "showStudio"
>;

/**
 * A dedicated Studio window as a host: its one tab, `scope`, reported only while it has an owner,
 * and reachable from the owner and the threads it is shared with. It never adds a tab.
 */
export function dedicatedStudioWindowAutomation(
  base: StudioAutomationBase,
  scope: string,
  ownership: () => StudioWindowOwnership,
): StudioAutomationWindow {
  const tabs = (): ReadonlyArray<StudioWindowTab> => {
    const { owner, sharedWith } = ownership();
    if (owner === null) return [];
    return [
      {
        scope,
        tabId: scope,
        owner: { environmentId: base.environmentId, threadId: owner },
        sharedWith,
      },
    ];
  };
  return {
    ...base,
    studioWindow: true,
    tabs,
    studioTabScope: (thread, _appId, owned) => {
      const { owner, sharedWith } = ownership();
      if (thread.environmentId !== base.environmentId || owner === null) return null;
      return owner === thread.threadId || (owned !== true && sharedWith.includes(thread.threadId))
        ? scope
        : null;
    },
    newStudioTabScope: () => null,
    // The window shows its app whenever it is connected; there is no panel to switch.
    showStudio: () => {},
  };
}
