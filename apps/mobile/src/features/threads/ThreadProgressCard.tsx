import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  progressLanes,
  progressOverview,
  progressRow,
  progressStrip,
  transferDisplay,
  transferPreferencesAtom,
} from "@t3tools/client-runtime/progress-reporter";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProgressLaneSnapshot, ProgressTaskSnapshot } from "@t3tools/contracts/progress";
import { useGT, useMessages, part, plural } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import Animated, { FadeInDown, FadeOutUp, ReduceMotion } from "react-native-reanimated";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const progressTone = {
  error: "bg-danger-foreground",
  completed: "bg-emerald-500",
  paused: "bg-warning-foreground",
  normal: "bg-adaptive-sky-600-400",
  indeterminate: "bg-foreground-muted",
};

function DismissProgress({ onPress }: { onPress: () => void }) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Dismiss progress`}
      hitSlop={6}
      onPress={onPress}
      className="size-9 items-center justify-center"
    >
      <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
    </Pressable>
  );
}

function TransferDisplay({ task }: { task: ProgressTaskSnapshot }) {
  const options = transferDisplay(task, useMessages());
  const setPreferences = useAtomSet(transferPreferencesAtom);
  const [open, setOpen] = useState(false);
  if (!options) return null;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        className="min-h-9 flex-row items-center gap-2"
      >
        <SymbolView
          name="slider.horizontal.3"
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="flex-1 text-xs text-foreground-secondary">{options.title}</Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {open && (
        <>
          {options.settings.map(({ key, label, checked }) => (
            <View key={key} className="min-h-10 flex-row items-center gap-2">
              <Text className="flex-1 text-xs">{label}</Text>
              <ThemedSwitch
                accessibilityLabel={label}
                value={checked}
                onValueChange={(value) => setPreferences((prev) => ({ ...prev, [key]: value }))}
              />
            </View>
          ))}
          <Pressable
            accessibilityRole="button"
            onPress={() => setPreferences({})}
            className="min-h-9 justify-center"
          >
            <Text className="text-xs text-foreground-secondary">{options.reset}</Text>
          </Pressable>
        </>
      )}
    </View>
  );
}

function ProgressRow({
  row,
  lane,
  action,
}: {
  row: ProgressLaneSnapshot;
  lane?: boolean;
  action?: ReactNode;
}) {
  const display = progressRow(row, useMessages());
  const tone = progressTone[row.state];
  const completed = lane && row.state === "completed";
  const metrics = [display.rate, ...display.resources].filter(Boolean).join(" · ");
  const stats = [display.status, display.percent].filter(Boolean).join(" · ");
  if (completed) {
    return (
      <View className="flex-row items-start gap-1.5 py-1">
        <SymbolView name="checkmark" size={13} tintColorClassName="accent-foreground-muted" />
        <View className="min-w-0 flex-1">
          <Text className="text-xs text-foreground-secondary">{display.label}</Text>
          {!!display.detail && (
            <Text className="text-2xs text-foreground-muted">{display.detail}</Text>
          )}
          {!!metrics && (
            <Text className="text-2xs text-foreground-muted tabular-nums">{metrics}</Text>
          )}
        </View>
      </View>
    );
  }
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-1.5">
        <View className={`size-1.5 rounded-full ${tone}`} />
        <Text
          numberOfLines={2}
          className={
            lane ? "min-w-0 flex-1 font-t3-medium text-xs" : "min-w-0 flex-1 font-t3-medium text-sm"
          }
        >
          {display.label}
        </Text>
        {lane && !!stats && <Text className="font-t3-medium text-2xs tabular-nums">{stats}</Text>}
        {action}
      </View>
      <View
        className={
          lane
            ? "h-[2.5px] overflow-hidden rounded-full bg-subtle-strong"
            : "h-1 overflow-hidden rounded-full bg-subtle-strong"
        }
        accessibilityRole="progressbar"
        accessibilityLabel={row.label}
        accessibilityValue={
          row.percent == null ? undefined : { min: 0, max: 100, now: row.percent }
        }
      >
        <View className={`h-full rounded-full ${tone}`} style={{ width: display.width }} />
      </View>
      {(!!display.detail || (!lane && !!stats)) && (
        <View className="flex-row items-start gap-2">
          <Text className="min-w-0 flex-1 text-xs text-foreground-secondary" numberOfLines={2}>
            {display.detail}
          </Text>
          {!lane && !!stats && <Text className="font-t3-medium text-xs tabular-nums">{stats}</Text>}
        </View>
      )}
      {!!metrics && <Text className="text-2xs text-foreground-muted tabular-nums">{metrics}</Text>}
    </View>
  );
}

const branchEnter = FadeInDown.duration(180)
  .withInitialValues({ transform: [{ translateY: -5 }] })
  .reduceMotion(ReduceMotion.System);
const branchExit = FadeOutUp.duration(120).reduceMotion(ReduceMotion.System);

function BuildBranch({ last, children }: { last: boolean; children: ReactNode }) {
  return (
    <View className="relative ps-[18px] pt-1.5">
      {!last && (
        <View className="absolute inset-y-0 start-[3px] w-px bg-adaptive-sky-500-a25-400-a25" />
      )}
      <View className="absolute start-[3px] top-0 h-[23px] w-[15px] rounded-es-lg border-s border-b border-adaptive-sky-500-a25-400-a25" />
      {children}
    </View>
  );
}

export function ProgressTaskRows({
  task,
  last,
  action,
  onOpen,
}: {
  task: ProgressTaskSnapshot;
  last: boolean;
  action?: ReactNode;
  onOpen?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [lanesExpanded, setLanesExpanded] = useState(task.ui?.presentation !== "compact");
  const lanes = task.lanes.length;
  const headerAction = (
    <View className="flex-row items-center gap-1">
      {lanes > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: lanesExpanded }}
          accessibilityLabel={
            lanesExpanded
              ? gt`Collapse lanes for ${{ build: task.label }}`
              : gt`Expand lanes for ${{ build: task.label }}`
          }
          hitSlop={6}
          onPress={() => setLanesExpanded((open) => !open)}
          className="min-h-9 flex-row items-center gap-1 rounded-md px-2"
        >
          <Text className="text-2xs text-foreground-muted tabular-nums">
            {gt`${plural({ lanes }, { one: part`${{ lanes }} lane`, other: part`${{ lanes }} lanes` })}`}
          </Text>
          <SymbolView
            name={lanesExpanded ? "chevron.up" : "chevron.down"}
            size={11}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      )}
      {onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={task.threadId ? gt`Open thread` : gt`System monitor`}
          hitSlop={6}
          onPress={onOpen}
          className="size-9 items-center justify-center"
        >
          <SymbolView
            name="arrow.up.right"
            size={13}
            tintColorClassName="accent-foreground-muted"
          />
        </Pressable>
      ) : (
        action
      )}
    </View>
  );
  return (
    <BuildBranch last={last}>
      <View className="rounded-2xl border border-border-subtle bg-grouped-card px-3 py-2.5">
        <ProgressRow row={task} action={headerAction} />
        <TransferDisplay task={task} />
        {lanesExpanded && lanes > 0 && (
          <Animated.View entering={branchEnter} exiting={branchExit}>
            <BuildLanes task={task} />
          </Animated.View>
        )}
      </View>
    </BuildBranch>
  );
}

function BuildLanes({ task }: { task: ProgressTaskSnapshot }) {
  const { active, completed, completedLabel } = progressLanes(task, useMessages());
  const [open, setOpen] = useState(false);
  return (
    <View>
      {active.map((lane, index) => (
        <BuildBranch key={lane.id} last={index === active.length - 1}>
          <View className="ps-1.5 py-1">
            <ProgressRow row={lane} lane />
          </View>
        </BuildBranch>
      ))}
      {completed.length > 0 && (
        <View className="pt-1">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            onPress={() => setOpen(!open)}
            className="min-h-9 flex-row items-center gap-1.5"
          >
            <SymbolView
              name={open ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs text-foreground-muted">{completedLabel}</Text>
          </Pressable>
          {open && (
            <View className="ps-5">
              {completed.map((lane) => (
                <ProgressRow key={lane.id} lane row={lane} />
              ))}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

function SingleBuildBody({ task }: { task: ProgressTaskSnapshot }) {
  const display = progressRow(task, useMessages());
  const metrics = [display.rate, ...display.resources].filter(Boolean).join(" · ");
  const hasMeta = Boolean(display.detail || metrics);
  const lanes = task.lanes.length;
  if (!hasMeta && !display.transfer && lanes === 0) return null;
  return (
    <View className="gap-2 border-t border-border-subtle px-2.5 py-2">
      {hasMeta && (
        <View className="gap-0.5">
          {!!display.detail && (
            <Text className="text-xs text-foreground-secondary" numberOfLines={2}>
              {display.detail}
            </Text>
          )}
          {!!metrics && (
            <Text className="text-2xs text-foreground-muted tabular-nums">{metrics}</Text>
          )}
        </View>
      )}
      <TransferDisplay task={task} />
      {lanes > 0 && <BuildLanes key={task.id} task={task} />}
    </View>
  );
}

function ProgressStrip({
  view,
  expanded,
  unified,
  onToggle,
  action,
}: {
  view: ReturnType<typeof progressOverview>;
  expanded: boolean;
  unified?: boolean;
  onToggle: () => void;
  action: ReactNode;
}) {
  const strip = progressStrip(view, useMessages());
  const compare = !expanded && strip.previews.length > 0;
  const hideResources = Boolean(expanded && view.single);
  const tone = progressTone[strip.state];
  return (
    <View className={unified ? undefined : "overflow-hidden rounded-xl bg-subtle"}>
      <View className="flex-row items-center pr-1">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={strip.accessibilityLabel}
          accessibilityState={{ expanded }}
          hitSlop={5}
          onPress={onToggle}
          className="min-h-10 flex-1 justify-center gap-1 px-2.5 py-2"
        >
          <View className="flex-row items-center gap-1.5">
            <View className={`size-1.5 rounded-full ${tone}`} />
            <Text className="flex-1 text-xs font-t3-medium" numberOfLines={1}>
              {[strip.label, strip.detail].filter(Boolean).join(" · ")}
            </Text>
            {!!strip.stats && (
              <Text className="font-t3-medium text-xs tabular-nums">{strip.stats}</Text>
            )}
            {!compare && !hideResources && !!strip.resources && (
              <Text
                className="max-w-[35%] shrink text-2xs text-foreground-muted tabular-nums"
                numberOfLines={1}
              >
                {strip.resources}
              </Text>
            )}
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </View>
          {compare ? (
            <View className="flex-row gap-3.5 py-0.5">
              {strip.previews.map((preview) => (
                <View key={preview.id} className="min-w-0 flex-1 gap-1">
                  <View className="flex-row items-center gap-1">
                    <Text className="flex-1 text-2xs text-foreground-secondary" numberOfLines={1}>
                      {preview.label}
                    </Text>
                    <Text className="font-t3-medium text-2xs tabular-nums">{preview.value}</Text>
                  </View>
                  <View className="h-[3px] overflow-hidden rounded-full bg-subtle-strong">
                    <View
                      className={`h-full rounded-full ${progressTone[preview.state]}`}
                      style={{ width: preview.width }}
                    />
                  </View>
                </View>
              ))}
            </View>
          ) : (
            !expanded &&
            !!strip.activity && (
              <Text className="pl-3 text-2xs text-foreground-muted" numberOfLines={1}>
                {strip.activity}
              </Text>
            )
          )}
        </Pressable>
        {action}
      </View>
      {!compare && (
        <View className="h-0.5 bg-subtle-strong">
          <View className={`h-full ${tone}`} style={{ width: strip.width }} />
        </View>
      )}
    </View>
  );
}

export function ThreadProgressCard({
  environmentId,
  threadId,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  threadId?: string;
  onOpenThread?: (threadId: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.progressTasks({ environmentId, input: threadId ? { threadId } : {} }),
  );
  const allowed = useAtomValue(serverEnvironment.dismissProgressTask.permissionAtom(environmentId));
  const dismiss = useAtomCommand(serverEnvironment.dismissProgressTask, { reportFailure: false });
  const view = progressOverview(
    query.data?.tasks ?? [],
    useMessages(),
    threadId,
    useAtomValue(transferPreferencesAtom),
  );
  const [userExpanded, setExpanded] = useState<boolean>();
  const expanded = userExpanded ?? view.defaultExpanded;
  if (!view.tasks.length) return null;

  function dismissAction(task: ProgressTaskSnapshot) {
    if (!threadId || !allowed) return null;
    return (
      <DismissProgress
        onPress={() => {
          void dismiss({ environmentId, input: { id: task.id } }).then(() => query.refresh());
        }}
      />
    );
  }
  const { single } = view;
  const unifiedSingle = Boolean(threadId && single);
  const cards =
    expanded &&
    !unifiedSingle &&
    view.tasks.map((task, index) => {
      const target = task.threadId;
      return (
        <ProgressTaskRows
          key={task.id}
          task={task}
          last={index === view.tasks.length - 1}
          action={!single && dismissAction(task)}
          onOpen={target && onOpenThread ? () => onOpenThread(target) : undefined}
        />
      );
    });

  return (
    <View className={threadId ? "mx-3 mb-2" : undefined}>
      {unifiedSingle && single ? (
        <View className="overflow-hidden rounded-xl bg-subtle">
          <ProgressStrip
            view={view}
            expanded={expanded}
            unified
            onToggle={() => setExpanded(!expanded)}
            action={dismissAction(single)}
          />
          {expanded && (
            <ScrollView
              nestedScrollEnabled
              className="max-h-[244px]"
              keyboardShouldPersistTaps="handled"
            >
              <Animated.View entering={branchEnter}>
                <SingleBuildBody task={single} />
              </Animated.View>
            </ScrollView>
          )}
        </View>
      ) : threadId ? (
        <>
          <ProgressStrip
            view={view}
            expanded={expanded}
            onToggle={() => setExpanded(!expanded)}
            action={single && dismissAction(single)}
          />
          {expanded && (
            <ScrollView
              nestedScrollEnabled
              className="max-h-[244px]"
              keyboardShouldPersistTaps="handled"
            >
              <Animated.View entering={branchEnter}>{cards}</Animated.View>
            </ScrollView>
          )}
        </>
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="min-h-[34px] flex-row items-center gap-2"
          >
            <Text className="font-t3-medium text-foreground">{gt`Active Builds & Lanes`}</Text>
            <Text className="flex-1 text-xs text-foreground-muted tabular-nums">{view.title}</Text>
            <SymbolView
              name={expanded ? "chevron.up" : "chevron.down"}
              size={12}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
          {expanded && (
            <Animated.View entering={branchEnter} exiting={branchExit}>
              {cards}
            </Animated.View>
          )}
        </>
      )}
    </View>
  );
}
