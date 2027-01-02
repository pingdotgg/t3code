import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_V2_ITEM_SUPPORT,
  resolveV2ItemSupport,
  v2ItemSupportEqual,
} from "@t3tools/client-runtime/state/item-support";
import { resolveReplyModel } from "@t3tools/client-runtime/state/reply-model";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

const REPLY_MODEL_LAYOUT = { flexShrink: 1, minHeight: 30, justifyContent: "center" } as const;

function replySupportAtom(
  environmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  { sourceItemId }: OrchestrationV2ProjectedTurnItem,
) {
  let previous = EMPTY_V2_ITEM_SUPPORT;
  const ref = scopeThreadRef(environmentId, sourceThreadId);
  return Atom.make((get) => {
    const scoped = get(environmentThreadDetails.quietThreadAtom(ref));
    const next =
      scoped === null
        ? EMPTY_V2_ITEM_SUPPORT
        : resolveV2ItemSupport(
            scoped.projection,
            sourceItemId,
            get(environmentThreadDetails.historyAtom(ref)),
          );
    if (!v2ItemSupportEqual(previous, next)) previous = next;
    return previous;
  });
}

/** The model that wrote the reply. A tap shows what was requested and what ran before. */
export function ReplyModel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { environmentId, projectedItem } = props;
  const theme = useTheme();
  const m = useMessages();
  const supportAtom = useMemo(
    () => replySupportAtom(environmentId, props.threadId, projectedItem),
    [environmentId, props.threadId, projectedItem],
  );
  const support = useAtomValue(supportAtom);
  const instanceId = support.reply?.report.instanceId;
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId), (providers) =>
    providers?.find((candidate) => candidate.instanceId === instanceId),
  );
  const replyModel = resolveReplyModel(support, provider, m);
  if (replyModel === null) return null;
  return (
    <Pressable
      onPress={() => alert(replyModel.label, replyModel.details.join("\n"))}
      accessibilityTitle={replyModel.label}
      layout={REPLY_MODEL_LAYOUT}
    >
      <Text fontSize={12} color={theme.muted} numberOfLines={1}>
        {replyModel.label}
      </Text>
    </Pressable>
  );
}
