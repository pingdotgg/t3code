import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useQuietThreadShell } from "../../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { useThreadListActions } from "../home/useThreadListActions";
import { selectedThreadRowColors } from "./thread-list-v2-row-appearance";
import { resolveThreadListV2Status } from "./threadListV2";

export function SideChatListView(props: {
  readonly environmentId: EnvironmentId;
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeSideChatId: ThreadId;
  readonly onSelectSideChat: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const { confirmDeleteThread } = useThreadListActions();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);

  const deleteSideChat = (id: ThreadId) => {
    const ref = scopeThreadRef(props.environmentId, id);
    if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return;
    // The side-chat index ignores streaming changes. Check the latest shell before deleting.
    const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    if (thread === null) return;
    const draft = getComposerDraftSnapshot(scopedThreadKey(ref.environmentId, ref.threadId));
    if (
      thread.latestUserMessageAt === null &&
      draft.text.trim().length === 0 &&
      draft.attachments.length === 0
    ) {
      void runAtomCommand(
        appAtomRegistry,
        threadEnvironment.delete,
        {
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, onlyIfUnused: true },
        },
        { label: "side chat delete", reportFailure: false },
      );
    } else {
      confirmDeleteThread(thread);
    }
  };

  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="grow gap-1 p-3"
    >
      {props.sideChats.length === 0 ? (
        <View className="flex-1 items-center justify-center px-4">
          <Text className="text-center text-foreground-muted">{gt("No side chats yet")}</Text>
        </View>
      ) : (
        props.sideChats.map((sideChat) => (
          <SideChatRow
            key={sideChat.id}
            sideChat={sideChat}
            active={sideChat.id === props.activeSideChatId}
            onSelect={props.onSelectSideChat}
            onDelete={canOperate ? deleteSideChat : undefined}
          />
        ))
      )}
    </ScreenScrollView>
  );
}

function SideChatRow({
  sideChat,
  active,
  onSelect,
  onDelete,
}: {
  readonly sideChat: EnvironmentThreadShell;
  readonly active: boolean;
  readonly onSelect: (threadId: ThreadId) => void;
  readonly onDelete?: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const shell =
    useQuietThreadShell(scopeThreadRef(sideChat.environmentId, sideChat.id)) ?? sideChat;
  const timestamp = resolveThreadActivityTimestamp(shell);
  const status = resolveThreadListV2Status(shell);
  const activity =
    status === "approval"
      ? { label: gt("Needs approval"), className: "bg-warning-foreground" }
      : status === "input" || status === "request"
        ? { label: gt("Needs input"), className: "bg-adaptive-indigo-600-300" }
        : status === "working"
          ? { label: gt("Working", { $context: "thread status" }), className: "bg-primary" }
          : status === "waiting"
            ? { label: gt("Waiting", { $context: "thread status" }), className: "bg-primary" }
            : null;

  return (
    <View className={cn("flex-row items-center rounded-xl", active && "bg-thread-selected")}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        accessibilityLabel={gt("Switch to side chat {title}", { title: sideChat.title })}
        accessibilityHint={activity?.label}
        className="min-h-12 min-w-0 flex-1 flex-row items-center gap-2 rounded-xl px-3 active:bg-row-hover"
        onPress={() => onSelect(sideChat.id)}
      >
        {activity ? (
          <View className={cn("size-2 shrink-0 rounded-full", activity.className)} />
        ) : null}
        <Text
          className={cn(
            "flex-1 text-base",
            active ? selectedThreadRowColors.foregroundClassName : "text-foreground",
          )}
          numberOfLines={1}
        >
          {sideChat.title}
        </Text>
        {timestamp ? (
          <Text
            className={cn(
              "shrink-0 text-xs tabular-nums",
              active
                ? selectedThreadRowColors.mutedForegroundClassName
                : "text-foreground-tertiary",
            )}
            numberOfLines={1}
          >
            <RelativeTime timestamp={timestamp} />
          </Text>
        ) : null}
      </Pressable>
      {onDelete ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Delete side chat {title}", { title: sideChat.title })}
          className="size-12 shrink-0 items-center justify-center rounded-xl active:bg-row-hover"
          onPress={() => onDelete(sideChat.id)}
        >
          <SymbolView
            name="trash"
            size={16}
            tintColorClassName={
              active ? selectedThreadRowColors.mutedIconTintClassName : "accent-foreground-muted"
            }
          />
        </Pressable>
      ) : null}
    </View>
  );
}
