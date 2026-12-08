import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ContainerIcon, PlayIcon, SquareIcon } from "lucide-react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadShell } from "../../state/entities";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { useProjectRuntime } from "./useProjectRuntime";
import { useRuntimeControls } from "./useRuntimeControls";

/** Empty unless the active thread's project runs in a runtime. */
export function useRuntimePaletteItems(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const projectRef =
    threadRef === null || shell === null
      ? null
      : scopeProjectRef(threadRef.environmentId, shell.projectId);
  const runtime = useProjectRuntime(projectRef);
  const controls = useRuntimeControls(projectRef);
  if (runtime === null || threadRef === null) return [];

  const items: CommandPaletteActionItem[] = [
    {
      kind: "action",
      value: "action:open-runtime-tab",
      searchTerms: ["runtime", "container", "panels", "path check"],
      title: gt`Show runtime`,
      icon: <ContainerIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        useRightPanelStore.getState().open(threadRef, "runtime");
      },
    },
  ];
  if (runtime.config !== undefined && (runtime.state === "stopped" || runtime.state === "error")) {
    items.push({
      kind: "action",
      value: "action:start-runtime",
      searchTerms: ["runtime", "start", "container", "retry"],
      title: gt`Start runtime`,
      disabled: !controls.canStart,
      icon: <PlayIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await controls.start();
      },
    });
  }
  if (runtime.config?.stop !== undefined && runtime.state === "running") {
    items.push({
      kind: "action",
      value: "action:stop-runtime",
      searchTerms: ["runtime", "stop", "container"],
      title: gt`Stop runtime`,
      disabled: !controls.canStop,
      icon: <SquareIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await controls.stop(runtime.displayName);
      },
    });
  }
  return items;
}
