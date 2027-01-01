import { useAtomValue } from "@effect/atom-react";
import { widgetLiveAtom } from "@t3tools/client-runtime/thread-widgets/live";
import { widgetKey } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { AppWindowIcon } from "lucide-react";

import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "../components/CommandPalette.logic";
import { openWidget, runWidgetCommand } from "./widgetLiveStore";
import { useThreadWidgetPins } from "./widgetPinsStore";

/** Opens each widget pinned to the thread, and runs the commands its app offers. */
export function useWidgetPaletteItems(
  threadRef: ScopedThreadRef | null,
): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const pins = useThreadWidgetPins(threadRef);
  const live = useAtomValue(widgetLiveAtom);
  if (threadRef === null) return [];
  return pins.flatMap((pin): CommandPaletteActionItem[] => {
    const widget = pin.name;
    const icon = <AppWindowIcon className={ITEM_ICON_CLASS} />;
    return [
      {
        kind: "action",
        value: `widget:${pin.id}`,
        searchTerms: [widget, "widget", "app", "open"],
        title: gt`Open ${{ widget }}`,
        icon,
        run: async () => openWidget(threadRef, pin),
      },
      ...(live[widgetKey(threadRef, pin.id)]?.commands ?? []).map(
        (command): CommandPaletteActionItem => ({
          kind: "action",
          value: `widget:${pin.id}:${command.id}`,
          searchTerms: [widget, command.title, "widget"],
          title: `${widget}: ${command.title}`,
          icon,
          run: async () => runWidgetCommand(threadRef, pin, command),
        }),
      ),
    ];
  });
}
