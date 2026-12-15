import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useV2ItemSupport } from "../../state/v2-item-support";
import { canControlUnreadSteer } from "./unreadSteer";

export type UnreadSteerAction = "send_now" | "edit" | "remove";

/** Send now, Edit and Remove for a steer the agent has not read yet. */
export function UnreadSteerMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly busy: boolean;
  readonly onAction: (
    projectedItem: OrchestrationV2ProjectedTurnItem,
    action: UnreadSteerAction,
  ) => void;
  readonly tintColor: ColorValue;
}) {
  const gt = useGT();
  const support = useV2ItemSupport({
    environmentId: props.environmentId,
    sourceThreadId: props.projectedItem.sourceThreadId,
    sourceItemId: props.projectedItem.sourceItemId,
  });
  const permitted = useAtomValue(
    orchestrationEnvironment.controlUnreadSteer.permissionAtom(props.environmentId),
  );
  if (
    !canControlUnreadSteer({
      projectedItem: props.projectedItem,
      threadId: props.threadId,
      capabilities: support.providerSession?.capabilities,
      permitted,
    })
  ) {
    return null;
  }
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`Steer options`}
      actions={[
        {
          id: "send_now",
          title: gt`Send now`,
          subtitle: gt`Stops what the agent is doing`,
          image: "arrow.up",
        },
        { id: "edit", title: gt({ context: "verb, menu action" })`Edit`, image: "pencil" },
        {
          id: "remove",
          title: gt({ context: "verb, menu action" })`Remove`,
          attributes: { destructive: true },
        },
      ]}
      onPressAction={({ nativeEvent }) => {
        if (props.busy) return;
        const action = nativeEvent.event;
        if (action === "send_now" || action === "edit" || action === "remove") {
          props.onAction(props.projectedItem, action);
        }
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Steer options`}
        accessibilityState={{ disabled: props.busy }}
        disabled={props.busy}
        hitSlop={8}
        className="size-7 items-center justify-center"
        style={{ opacity: props.busy ? 0.4 : 1 }}
      >
        <SymbolView name="ellipsis" size={14} tintColor={props.tintColor} />
      </Pressable>
    </Menu>
  );
}
