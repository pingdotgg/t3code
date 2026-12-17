import { useGT, useMessages, useLocale, T, Var } from "gt-react-native";
import { describeSchedule } from "../settings/SettingsScheduledTasksRouteScreen";
import {
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import {
  StackActions,
  useFocusEffect,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ScheduledTaskStatusDot } from "../settings/components/ScheduledTaskStatusDot";
import { useScheduledTaskActions } from "../settings/scheduled-task-actions";
import { startScheduledTaskEditor } from "../settings/scheduled-task-editor-state";
import { editDraft } from "../settings/scheduledTaskDraft";
import { formatNextScheduledTaskRun } from "../settings/scheduledTaskPresentation";
import { openSettings } from "../settings/settings-navigation";

type AutomationsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Scheduled tasks whose runs post into this thread. */
export function useThreadAutomations(target: AutomationsTarget | null) {
  const tasks = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.scheduledTasksLive({ environmentId: target.environmentId, input: {} }),
  );
  return {
    tasks:
      tasks.data?.tasks.filter(
        (task) =>
          task.threadId === target?.threadId && scheduledTaskThreadMode(task) !== "new_thread",
      ) ?? [],
    loaded: tasks.data !== null,
    timeZone: tasks.data?.timeZone,
    error: tasks.error,
  };
}

export function ThreadAutomationsSheet({ route }: StaticScreenProps<AutomationsTarget>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const target = route.params;
  const environmentId = target.environmentId;
  const automations = useThreadAutomations(target);
  const environmentLabel =
    useEnvironmentPresentation(environmentId).presentation?.entry.target.label ?? "";
  const [now, setNow] = useState(Date.now);
  useFocusEffect(
    useCallback(() => {
      setNow(Date.now());
      const timer = setInterval(() => setNow(Date.now()), 60_000);
      return () => clearInterval(timer);
    }, []),
  );
  const actions = useScheduledTaskActions(environmentId);
  const edit = (task: ScheduledTask) => {
    startScheduledTaskEditor({ environmentId, environmentLabel, draft: editDraft(task) });
    // Replacing the leaf sheet keeps the editor a detail of this thread, so Back and Save return here.
    navigation.dispatch(StackActions.replace("SettingsScheduledTaskEdit"));
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {automations.error ? (
        <Text className="pt-6 text-center text-sm text-danger-foreground">{automations.error}</Text>
      ) : !automations.loaded ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">{gt`Loading tasks…`}</Text>
      ) : automations.tasks.length === 0 ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          {gt`No scheduled tasks yet.`}
        </Text>
      ) : (
        automations.tasks.map((task) => (
          <AutomationRow
            key={task.id}
            task={task}
            now={now}
            timeZone={automations.timeZone}
            enabled={actions.isEnabled(task)}
            canOperate={actions.canOperate}
            onEdit={edit}
            onAction={(action) => void actions.act(task, action)}
          />
        ))
      )}
      <Pressable
        accessibilityRole="link"
        onPress={() => openSettings(navigation, "SettingsScheduledTasks")}
        className="items-center py-4 active:opacity-70"
      >
        <Text className="font-t3-medium text-sm text-foreground-secondary">
          {gt`Scheduled tasks`}
        </Text>
      </Pressable>
    </ScrollView>
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Scheduled tasks`} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function AutomationRow(props: {
  readonly task: ScheduledTask;
  readonly now: number;
  readonly timeZone: string | undefined;
  readonly enabled: boolean;
  readonly canOperate: boolean;
  readonly onEdit: (task: ScheduledTask) => void;
  readonly onAction: (action: "run" | "toggle") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { task } = props;
  const running = task.lastRunStatus === "running";
  return (
    <View className="flex-row items-center gap-3 border-b border-border py-3">
      <View className="size-4 items-center justify-center">
        <SymbolView
          name="calendar.badge.clock"
          size={15}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <ScheduledTaskStatusDot status={task.lastRunStatus} className="absolute -right-1 -top-1" />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit ${{ title: task.title }}`}
        onPress={() => props.onEdit(task)}
        className="min-w-0 flex-1 gap-0.5 active:opacity-70"
      >
        <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
          {task.title}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {!props.enabled
            ? gt`${{ schedule: describeSchedule(task, props.timeZone, m, locale) }} · Paused`
            : task.nextRunAt
              ? gt`${{ schedule: describeSchedule(task, props.timeZone, m, locale) }} · ${{ nextRun: formatNextScheduledTaskRun(task.nextRunAt, props.now, m) }}`
              : describeSchedule(task, props.timeZone, m, locale)}
        </Text>
        {task.blockedByPolicy ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={2}>
            {task.blockedByPolicy}
          </Text>
        ) : null}
        {task.lastRunError ? (
          <Text className="text-xs text-danger-foreground" numberOfLines={2}>
            <T>
              Last run failed: <Var>{task.lastRunError}</Var>
            </T>
          </Text>
        ) : null}
      </Pressable>
      {/* Webhook tasks run only on a request to their URL. */}
      {task.schedule.type === "webhook" ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Run now`}
          accessibilityState={{ disabled: !props.canOperate || running }}
          disabled={!props.canOperate || running}
          onPress={() => props.onAction("run")}
          className="-my-2 size-11 items-center justify-center active:opacity-70 disabled:opacity-40"
        >
          <SymbolView name="play" size={16} tintColorClassName="accent-icon" />
        </Pressable>
      )}
      <View className="self-stretch justify-center">
        <ThemedSwitch
          accessibilityLabel={props.enabled ? gt`Pause` : gt`Resume`}
          disabled={!props.canOperate}
          value={props.enabled}
          onValueChange={() => props.onAction("toggle")}
        />
      </View>
    </View>
  );
}
