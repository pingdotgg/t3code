/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { PackageIcon, SquareKanbanIcon } from "lucide-react";

import type { CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { keepsArtifactsAtom } from "../artifacts/data";
import { openThreadArtifacts } from "../artifacts/thread/openArtifact";
import { ALL_SCOPE } from "../products/data";
import { findScope, lastScopeSlug } from "../products/store";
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
      // This list shows one Project, so a whole Product opens on its first.
      const slug = findScope(lastScopeSlug())?.projects[0]?.slug ?? ALL_SCOPE;
      useRightPanelStore
        .getState()
        .openMoorage(threadRef, moorageSurface("work-list", slug, "Work"));
    },
  };
}

/** "Show artifacts" beside the current thread, where its server keeps them. */
export function moorageArtifactsPaletteItems(
  threadRef: ScopedThreadRef,
  iconClass: string,
): ReadonlyArray<CommandPaletteActionItem> {
  if (appAtomRegistry.get(keepsArtifactsAtom(threadRef.environmentId)) !== true) return [];
  return [
    {
      kind: "action",
      value: "action:moorage-show-artifacts",
      searchTerms: ["artifacts", "pages", "pictures", "files", "moorage"],
      title: "Show artifacts",
      icon: <PackageIcon className={iconClass} />,
      run: async () => openThreadArtifacts(threadRef),
    },
  ];
}
