import { useAtomValue } from "@effect/atom-react";
import { widgetLiveAtom } from "@t3tools/client-runtime/thread-widgets/live";
import { widgetKey } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import { threadWidgets, useThreadWidgetPins } from "./threadWidgets.ts";

const { open, runCommand } = threadWidgets.screenOpener((params) =>
  openTabDetail("Chats", "ThreadWidget", params),
);

/** Opens each widget pinned to the thread, and runs the commands its app offers. */
export function useWidgetPaletteItems(threadRef: ScopedThreadRef | null) {
  const m = useMessages();
  const pins = useThreadWidgetPins(threadRef);
  const live = useAtomValue(widgetLiveAtom);
  return useMemo(
    () =>
      threadRef === null
        ? []
        : pins.flatMap((pin) => [
            {
              key: `widget:${pin.id}`,
              kind: "action" as const,
              title: m(msg`Open ${{ widget: pin.name }}`),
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
          ]),
    [threadRef, pins, live, m],
  );
}
