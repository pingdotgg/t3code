import { useEffect } from "react";

import { holdDimmedWindowControls } from "./windowControlsDimming";

/** Dims the native caption buttons while a modal layer covers the app. */
export function useDimmedWindowControls(open: boolean): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps Electron's native caption strip in step with the modal layer
  useEffect(() => {
    if (!open) return;
    return holdDimmedWindowControls();
  }, [open]);
}
