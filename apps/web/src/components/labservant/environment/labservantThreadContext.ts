import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext, use } from "react";

/** What the thread's right panel lends the sections; the page has none. */
export interface LabServantThreadContextValue {
  readonly threadRef: ScopedThreadRef;
  /** The panel is open; logs only poll while it is. */
  readonly visible: boolean;
  /** Opens a T3 terminal in this thread, which starts in the project folder: the checkout. */
  readonly openTerminal: (() => void) | null;
}

export const LabServantThreadContext = createContext<LabServantThreadContextValue | null>(null);

export const useLabServantThread = () => use(LabServantThreadContext);
