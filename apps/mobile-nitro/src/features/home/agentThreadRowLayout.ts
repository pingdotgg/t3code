import { newestAgentSidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";

import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";

/** Like the other clients, each agent set applies once; later edits in Settings win. */
export function installAgentThreadRowLayout(): () => void {
  const adopt = () => {
    const newest = newestAgentSidebarRowLayout(
      appAtomRegistry.get(environmentServerConfigsAtom).values(),
      readPreferences().threadRowLayoutSetAt,
    );
    // savePreferences updates the atom at once, so a repeat call finds nothing newer.
    if (newest !== null) {
      void savePreferences({ threadRowLayout: newest.layout, threadRowLayoutSetAt: newest.setAt });
    }
  };
  adopt();
  return appAtomRegistry.subscribe(environmentServerConfigsAtom, adopt);
}
