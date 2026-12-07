import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { useAssistantMessageText } from "../../state/use-thread-detail";
import type { GroupedThreadFeedRow } from "./pending-thread-feed";

/**
 * The feed holds while only a streaming reply's text grows, so that reply's row reads the live
 * text itself and re-renders alone.
 */
export function LiveReplyRow(props: {
  readonly entry: GroupedThreadFeedRow;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly children: (entry: GroupedThreadFeedRow) => ReactNode;
}) {
  const { entry } = props;
  const reply = entry.type === "message" && entry.message.streaming ? entry : null;
  const text = useAssistantMessageText(
    reply === null ? null : scopeThreadRef(props.environmentId, props.threadId),
    reply?.message.projectedItem?.item.id,
  );
  return props.children(
    reply === null || text === null || text === reply.message.text
      ? entry
      : { ...reply, message: { ...reply.message, text } },
  );
}
