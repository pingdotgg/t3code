import { createContext, useDeferredValue, type ReactNode } from "react";

import { useAppActive } from "../lib/appState";

export const ThreadPrDemandContext = createContext(true);

export function ThreadPrDemandProvider(props: {
  readonly visible: boolean;
  readonly children: ReactNode;
}) {
  const active = useAppActive();
  // Every row reads this, so a flip re-renders the whole list. Deferred, that work runs after the
  // navigation that hid or showed the list commits, instead of inside the tap that opened a thread.
  const demand = useDeferredValue(props.visible && active);
  // A sidebar can stay visible beside a focused detail route, so route focus cannot gate its reads.
  return <ThreadPrDemandContext value={demand}>{props.children}</ThreadPrDemandContext>;
}
