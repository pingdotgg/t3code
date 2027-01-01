import { widgetKey } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { isWindowWatched } from "../lib/ownerWindow";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { useWidgetViewStore } from "./widgetLiveStore";
import { isWidgetMuted, threadWidgets } from "./widgetPinsStore";

/** Whether a widget on `threadRef` already tells the user what this thread did. */
export const isThreadShownByWidget = (threadRef: ScopedThreadRef, threadId: ThreadId) => {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(threadRef.environmentId));
  if (config?.environment.capabilities.threadWidgets !== true) return false;
  const { slots } = useWidgetViewStore.getState();
  return threadWidgets.showsThread(threadRef, threadId, {
    isOpen: (pin) => {
      const view = slots[widgetKey(threadRef, pin.id)]?.ownerDocument.defaultView;
      return view != null && isWindowWatched(view);
    },
    isMuted: isWidgetMuted,
    now: Date.now(),
  });
};
