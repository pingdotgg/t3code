import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

import { useRightPanelStore } from "../../rightPanelStore";

export type FileLinkOpener = (
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
  options?: { readonly forcePanel?: boolean },
) => void;

/** The side panel, unless the surface hosts the file dialog: a link elsewhere would open nothing. */
export const FileLinkOpenerContext = createContext<FileLinkOpener>(
  (threadRef, relativePath, line) =>
    useRightPanelStore.getState().openFile(threadRef, relativePath, line),
);
