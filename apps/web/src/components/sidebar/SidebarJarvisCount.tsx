import type { ScopedThreadRef } from "@t3tools/contracts";

import { usePluginThreadCards } from "../../pluginCards/core/usePluginCards";
import { jarvisWaitingCount } from "./jarvisSidebar.logic";

/** Null until the first card snapshot arrives; a null ref subscribes to nothing. */
export function useJarvisWaitingCount(threadRef: ScopedThreadRef | null): number | null {
  const cards = usePluginThreadCards(threadRef);
  return cards === null ? null : jarvisWaitingCount(cards);
}

/** Hidden from assistive tech: the row's own label already says how many are waiting. */
export function SidebarJarvisCount({ count }: { count: number | null }) {
  if (count === null || count <= 0) return null;
  return (
    <span aria-hidden className="shrink-0 text-xs font-medium tabular-nums text-sidebar-foreground">
      {count > 99 ? "99+" : String(count)}
    </span>
  );
}
