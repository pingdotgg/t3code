import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import { widgetNameForServer } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidget } from "@t3tools/contracts/threadWidget";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import { useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { threadWidgets, useCanPinWidgets, useThreadWidgetPins } from "./threadWidgets";

/** Pins an app the agent opened to its thread, or unpins it. */
export function WidgetPinButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly sourceThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
}) {
  const { threadRef, app } = props;
  const m = useMessages();
  const pinned = useThreadWidgetPins(threadRef).find((pin) => pin.source?.itemId === props.itemId);
  const canPin = useCanPinWidgets(threadRef.environmentId);
  const label = m(pinned ? WIDGET_COPY.unpin : WIDGET_COPY.pin);
  if (!canPin) return null;
  const toggle = () =>
    pinned
      ? threadWidgets.edit(threadRef, pinned.id, { type: "remove" }, m)
      : threadWidgets.pinApp(
          {
            environmentId: threadRef.environmentId,
            input: {
              threadId: threadRef.threadId,
              name: widgetNameForServer(app.server),
              app: { ...app } as unknown as ThreadWidget["app"],
              source: {
                threadId: props.sourceThreadId,
                itemId: props.itemId,
                revision: props.revision,
              },
            },
          },
          m,
        );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      className="-mt-1 mb-2 flex-row items-center gap-1.5 self-end px-1 py-1.5 active:opacity-70"
      onPress={() =>
        void toggle().catch((error: unknown) =>
          Dialog.alert(label, error instanceof Error ? error.message : undefined),
        )
      }
    >
      <SymbolView
        name={pinned ? "pin.slash" : "pin"}
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text className="text-xs text-foreground-muted">{label}</Text>
    </Pressable>
  );
}
