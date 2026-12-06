import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  type PendingBackgroundWorkItem,
  presentPendingBackgroundWork,
} from "@t3tools/client-runtime/state/thread-execution";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { flattenThemeColor } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

const KIND_LABELS = {
  subagent: msg("Subagent"),
  command: msg({ context: "noun, a running shell command" })`Command`,
  monitor: msg({ context: "noun, a background watcher task" })`Monitor`,
  background_task: msg("Background task"),
} as const;

const KIND_ICONS = {
  subagent: "person.2",
  command: "terminal",
  monitor: "clock",
  background_task: "terminal",
} as const;

function usePendingBackgroundWork(threadRef: ScopedThreadRef, resolve: MessageResolver) {
  const tasks = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => shell?.pendingBackgroundTasks,
  );
  return { tasks: tasks ?? [], presentation: presentPendingBackgroundWork(tasks ?? [], resolve) };
}

function BackgroundWorkRow(props: {
  readonly item: PendingBackgroundWorkItem;
  readonly onOpen: (item: PendingBackgroundWorkItem) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingTop: 14,
        paddingBottom: 14,
      }}
    >
      <Icon name={KIND_ICONS[item.kind]} size={15} color={theme.muted} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {item.label}
        </Text>
        <Text fontSize={12} color={theme.muted}>
          {m(KIND_LABELS[item.kind])}
        </Text>
      </View>
      {item.childThreadId === undefined ? null : (
        <Icon name="chevron.right" size={12} color={theme.iconSubtle} />
      )}
    </View>
  );
  return (
    <View>
      {item.childThreadId === undefined ? (
        row
      ) : (
        <Pressable onPress={() => props.onOpen(item)}>{row}</Pressable>
      )}
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
    </View>
  );
}

/** apps/mobile's ThreadBackgroundWorkSheet: what the thread still runs after its turn ended. */
export function ThreadBackgroundWorkScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadBackgroundWork"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const { presentation } = usePendingBackgroundWork(threadRef, m);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage paddingHorizontal={20} paddingBottom={24}>
        {presentation === null ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Nothing running in the background."))}
          </Text>
        ) : (
          presentation.items.map((item) => (
            <BackgroundWorkRow
              key={item.taskId}
              item={item}
              onOpen={(opened) => {
                if (opened.childThreadId === undefined) return;
                navigation.replace("Thread", {
                  environmentId: threadRef.environmentId,
                  threadId: opened.childThreadId,
                  title: opened.label,
                  subtitle: "",
                });
              }}
            />
          ))
        )}
      </ScrollPage>
    </View>
  );
}

/**
 * apps/mobile's background status line above the composer: what still runs, opening the list,
 * and Stop. An accepted Stop stays pending while those tasks are listed, for a while.
 */
export function BackgroundWorkLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { tasks, presentation } = usePendingBackgroundWork(props.threadRef, m);
  const [stop, setStop] = useState<{
    readonly taskIds: ReadonlyArray<string>;
    readonly accepted: boolean;
  } | null>(null);
  const accepted = stop?.accepted === true;
  // An accepted Stop gives up waiting after a while, so a task that keeps running can be stopped again.
  useEffect(() => {
    if (!accepted) return;
    const timer = setTimeout(() => setStop(null), BACKGROUND_WORK_STOP_RETRY_AFTER_MS);
    return () => clearTimeout(timer);
  }, [accepted]);
  if (presentation === null) return null;
  const pending =
    stop !== null && (!stop.accepted || tasks.some((task) => stop.taskIds.includes(task.taskId)));

  const runStop = async () => {
    if (pending || !props.canOperate) return;
    setStop({ taskIds: tasks.map((task) => task.taskId), accepted: false });
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.interruptTurn,
      {
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      setStop((current) => (current === null ? null : { ...current, accepted: true }));
      return;
    }
    setStop(null);
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      void showAlert(
        mNow(msg("Could not update thread")),
        errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")),
      );
    }
  };

  const singleItem = presentation.items.length === 1 ? presentation.items[0] : undefined;
  const hasNamedSingleItem =
    singleItem !== undefined &&
    presentation.title.includes(" · ") &&
    presentation.title.endsWith(singleItem.label);
  const statusTitle = hasNamedSingleItem
    ? presentation.waiting
      ? m(msg({ context: "thread status" })`Waiting`)
      : m(msg({ context: "thread status" })`Running`)
    : presentation.title;
  const statusDetail = hasNamedSingleItem ? singleItem.label : undefined;
  const surfaceBackground = flattenThemeColor(
    theme.surfaceTokens.card.backgroundColor,
    theme.screen,
  );
  const surfaceBorder =
    theme.surfaceTokens.card.borderColor === "transparent"
      ? theme.border
      : theme.surfaceTokens.card.borderColor;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 40,
        paddingLeft: 12,
        paddingRight: 6,
        borderWidth: 1,
      }}
      style={{ background: surfaceBackground, cornerRadius: 16, borderColor: surfaceBorder }}
    >
      <Pressable
        onPress={() => navigation.push("ThreadBackgroundWork", props.threadRef)}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40 }}
      >
        <Icon
          name={presentation.waiting ? "person.2" : "terminal"}
          size={13}
          color={theme.iconMuted}
        />
        <View
          layout={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Text
            fontSize={12}
            fontWeight="medium"
            color={statusDetail === undefined ? theme.muted : theme.secondary}
            numberOfLines={1}
            layout={{ flexShrink: statusDetail === undefined ? 1 : 0 }}
          >
            {statusTitle}
          </Text>
          {statusDetail === undefined ? null : (
            <Text
              fontSize={12}
              color={theme.muted}
              numberOfLines={1}
              ellipsizeMode="tail"
              layout={{ flex: 1, minWidth: 0 }}
            >
              {statusDetail}
            </Text>
          )}
        </View>
      </Pressable>
      <Pressable
        onPress={() => void runStop()}
        layout={{ height: 28, justifyContent: "center", paddingLeft: 10, paddingRight: 10 }}
        style={{
          background: theme.subtle,
          cornerRadius: 14,
          opacity: !props.canOperate || pending ? 0.4 : 1,
        }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
          {pending ? m(msg("Stopping...")) : m(msg({ context: "verb, button" })`Stop`)}
        </Text>
      </Pressable>
    </View>
  );
}
