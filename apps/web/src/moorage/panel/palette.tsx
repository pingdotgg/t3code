/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { SquareKanbanIcon } from "lucide-react";

import type { CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { useRightPanelStore } from "~/rightPanelStore";
import { lastProjectSlug } from "../products/store";
import { moorageSurface } from "./surface";

/** "Show Work" beside the current thread: a Project's Work list in its right panel. */
export function moorageWorkPaletteItem(
  threadRef: ScopedThreadRef,
  iconClass: string,
): CommandPaletteActionItem {
  return {
    kind: "action",
    value: "action:moorage-show-work",
    searchTerms: ["work", "work items", "stories", "bugs", "backlog", "moorage"],
    title: "Show Work",
    icon: <SquareKanbanIcon className={iconClass} />,
    run: async () => {
      useRightPanelStore
        .getState()
        .openMoorage(threadRef, moorageSurface("work-list", lastProjectSlug(), "Work"));
    },
  };
}
