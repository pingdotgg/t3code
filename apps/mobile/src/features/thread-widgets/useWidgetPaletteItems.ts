import { useAtomValue } from "@effect/atom-react";
import { widgetLiveAtom } from "@t3tools/client-runtime/thread-widgets/live";
import { widgetKey } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";

import { useOpenWidget, useThreadWidgetPins } from "./threadWidgets";

/** Opens each widget pinned to the thread, and runs the commands its app offers. */
export function useWidgetPaletteItems(threadRef: ScopedThreadRef | null) {
  const gt = useGT();
  const pins = useThreadWidgetPins(threadRef);
  const live = useAtomValue(widgetLiveAtom);
  const { open, runCommand } = useOpenWidget();
  if (threadRef === null) return [];
  return pins.flatMap((pin) => [
    {
      key: `widget:${pin.id}`,
      kind: "action" as const,
      title: gt`Open ${{ widget: pin.name }}`,
      searchTerms: [pin.name, "widget", "app", "open"],
      run: () => open(threadRef, pin.id),
    },
    ...(live[widgetKey(threadRef, pin.id)]?.commands ?? []).map((command) => ({
      key: `widget:${pin.id}:${command.id}`,
      kind: "action" as const,
      title: `${pin.name}: ${command.title}`,
      searchTerms: [pin.name, command.title, "widget"],
      run: () => runCommand(threadRef, pin.id, command),
    })),
  ]);
}
