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
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { useAppearanceTypography } from "../../ui/fonts.ts";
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
  readonly command: string | undefined;
  readonly described: boolean;
  readonly onOpen: (item: PendingBackgroundWorkItem) => void;
}) {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const { item, command, described } = props;
  const kindLabel = m(KIND_LABELS[item.kind]);
  const title = !described && command !== undefined ? kindLabel : item.label;
  const showKindSubtitle = described || command === undefined;
  const showCommand = command !== undefined && command !== title;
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
          {title}
        </Text>
        {showKindSubtitle ? (
          <Text fontSize={12} color={theme.muted}>
            {kindLabel}
          </Text>
        ) : null}
        {showCommand ? (
          <Text
            fontSize={12}
            lineHeight={17}
            color={theme.muted}
            numberOfLines={0}
            {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
          >
            {command}
          </Text>
        ) : null}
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
  const { tasks, presentation } = usePendingBackgroundWork(threadRef, m);
  const detail = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const turnItems = detail?.projection.turnItems ?? [];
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
          presentation.items.map((item) => {
            const pending = tasks.find((candidate) => candidate.taskId === item.taskId);
            const itemKey = pending?.nativeItemId ?? item.taskId;
            let turnItemCommand: string | undefined;
            if (pending?.command === undefined) {
              for (let index = turnItems.length - 1; index >= 0; index -= 1) {
                const candidate = turnItems[index];
                if (candidate === undefined) continue;
                const matched =
                  pending?.itemId === undefined
                    ? (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey
                    : candidate.id === pending.itemId;
                if (matched) {
                  if (candidate.type === "command_execution") {
                    turnItemCommand = candidate.input;
                  }
                  break;
                }
              }
            }
            const rawCommand = pending?.command ?? turnItemCommand;
            const command = rawCommand?.trim() ? commandDisplayText(rawCommand) : undefined;
            const described = Boolean(pending?.description?.trim());
            return (
              <BackgroundWorkRow
                key={item.taskId}
                item={item}
                command={command}
                described={described}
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
            );
          })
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

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 44,
        paddingLeft: 14,
        paddingRight: 6,
        borderWidth: 1,
      }}
      style={{ background: theme.glassFallback, cornerRadius: 22, borderColor: theme.border }}
    >
      <Pressable
        onPress={() => navigation.push("ThreadBackgroundWork", props.threadRef)}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
      >
        <Icon
          name={presentation.waiting ? "person.2" : "terminal"}
          size={13}
          color={theme.foreground}
        />
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {presentation.title}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => void runStop()}
        layout={{ height: 32, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
        style={{
          background: theme.secondaryButton,
          cornerRadius: 16,
          opacity: !props.canOperate || pending ? 0.4 : 1,
        }}
      >
        <Text fontSize={13} fontWeight="medium" color={theme.secondaryButtonForeground}>
          {pending ? m(msg("Stopping...")) : m(msg({ context: "verb, button" })`Stop`)}
        </Text>
      </Pressable>
    </View>
  );
}
