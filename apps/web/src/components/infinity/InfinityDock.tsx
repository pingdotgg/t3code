// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { createContext, use, type ComponentProps } from "react";
import { createPortal } from "react-dom";

// Undefined keeps the regular chat overlay. A canvas mounts the focused composer's portal only.
export const InfinityDockContext = createContext<HTMLDivElement | null | undefined>(undefined);
export function ComposerOverlay(props: ComponentProps<"div">) {
  const dock = use(InfinityDockContext);
  if (dock === null) return null;
  const overlay = <div {...props} />;
  return dock ? createPortal(overlay, dock) : overlay;
}
