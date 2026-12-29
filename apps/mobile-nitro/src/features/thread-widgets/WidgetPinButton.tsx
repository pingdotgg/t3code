import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { WIDGET_COPY } from "@t3tools/client-runtime/thread-widgets/copy";
import { widgetNameForServer } from "@t3tools/client-runtime/thread-widgets/pins";
import type { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadWidget } from "@t3tools/contracts/threadWidget";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { mcpAppEnvironment } from "../../state/mcpApps.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { threadWidgets, useThreadWidgetPins } from "./threadWidgets.ts";

/** Pins an app the agent opened to its thread, or unpins it. */
export function WidgetPinButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly sourceThreadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
  readonly app: McpAppReference;
}) {
  const { threadRef, app } = props;
  const theme = useTheme();
  const m = useMessages();
  const pinned = useThreadWidgetPins(threadRef).find((pin) => pin.source?.itemId === props.itemId);
  return (
    <Pressable
      onPress={() => {
        if (pinned) {
          void threadWidgets.change(threadRef, pinned.id, { type: "remove" });
          return;
        }
        void runAtomCommand(appAtomRegistry, mcpAppEnvironment.pinWidget, {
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
        });
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-end",
        gap: 6,
        height: 36,
        paddingLeft: 16,
        paddingRight: 16,
        marginBottom: 4,
      }}
    >
      <Icon name={pinned ? "pin.slash" : "pin"} size={12} color={theme.muted} />
      <Text fontSize={12} color={theme.muted}>
        {m(pinned ? WIDGET_COPY.unpin : WIDGET_COPY.pin)}
      </Text>
    </Pressable>
  );
}
