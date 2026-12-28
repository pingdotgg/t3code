import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import {
  makeBackgroundWorkTurnItemsSelector,
  presentPendingBackgroundWork,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  presentPullRequestWatchRead,
  pullRequestAuthorPriority,
  pullRequestWatchWakeText,
} from "@t3tools/client-runtime/thread-pull-requests";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Haptics from "expo-haptics";
import { T, Var, useGT, useMessages, plural, part } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useChildThreadInputs } from "../../state/entities";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { useReconciledThreadPullRequests } from "../../state/pull-request-observations";
import { composerPullRequests } from "../../state/pull-requests";
import { environmentThreadShells } from "../../state/threads";
import { useThreadStructureValue } from "../../state/use-thread-detail";
import { PullRequestDiffStats } from "../pull-requests/PullRequestPresentation";
import { pullRequestListReviewStatus } from "../pull-requests/pullRequestList";
import {
  pullRequestChecksStatus,
  pullRequestConflict,
  pullRequestStatus,
} from "../pull-requests/pullRequestStatus";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useSubagentElapsed } from "./ThreadAgentsSheet";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";
import { ThreadCommandOutput, useCommandOutputStreaming } from "./thread-command-output";
import { CommandCodeText } from "./thread-work-log";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

function AgentElapsed({
  environmentId,
  subagent,
}: {
  environmentId: EnvironmentId;
  subagent: Parameters<typeof useSubagentElapsed>[1];
}) {
  const elapsed = useSubagentElapsed(environmentId, subagent, true);
  return elapsed ? (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  ) : null;
}

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const target = route.params;
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const pendingTasks = thread?.pendingBackgroundTasks ?? [];
  const turnItems = useThreadStructureValue(
    threadRef,
    makeBackgroundWorkTurnItemsSelector(pendingTasks),
  );
  const presentation = presentPendingBackgroundWork(pendingTasks, m);
  const requests = useChildThreadInputs(threadRef);
  const streams = useCommandOutputStreaming(target.environmentId);
  const { themeAppearance } = useAppearancePreferences();
  const openPr = useOpenPullRequest({ replace: true, context: thread ?? undefined });
  const links = useReconciledThreadPullRequests(target.environmentId, thread?.pullRequests ?? []);
  const [expanded, setExpanded] = useState(true);
  const byTask = new Map(pendingTasks.map((task) => [task.taskId, task]));
  const byWatch = new Map(links.map((link) => [pullRequestWatchTaskId(link), link]));
  const items = presentation?.items ?? [];
  const watches = items
    .filter(isPullRequestWatchTask)
    .map((item) => {
      const link = byWatch.get(item.taskId);
      return {
        item,
        link,
        priority: link?.snapshot ? pullRequestAuthorPriority(link.snapshot) : Infinity,
      };
    })
    .sort((a, b) => a.priority - b.priority);
  const count = watches.length;
  const showRepository = new Set(watches.map(({ link }) => link?.repository)).size > 1;
  const rows = items
    .filter((item) => !isPullRequestWatchTask(item))
    .map((item) => {
      const pending = byTask.get(item.taskId);
      const itemKey = pending?.nativeItemId ?? item.taskId;
      const turnItem = turnItems.findLast((candidate) =>
        pending?.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (candidate.type === "subagent" && candidate.subagentId === item.taskId)
          : candidate.id === pending.itemId,
      );
      const agent = turnItem?.type === "subagent" ? turnItem : undefined;
      const childThreadId = item.childThreadId ?? agent?.childThreadId ?? null;
      const remoteChild = agent?.remoteChild;
      const request = requests.find(
        (child) =>
          child.environmentId === (remoteChild?.environmentId ?? target.environmentId) &&
          child.id === (remoteChild?.threadId ?? childThreadId),
      );
      return { item, pending, turnItem, agent, childThreadId, remoteChild, request };
    });
  const agents = rows
    .filter((row) => row.item.kind === "subagent")
    .sort((a, b) => Number(!!b.request) - Number(!!a.request));
  const work = rows.filter((row) => row.item.kind !== "subagent");
  const reach = useLinkedThreadReach(target.environmentId, agents);
  const openThread = (child: SubagentThreadTarget, title: string) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source: target, replace: true });
      return;
    }
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Background work`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="px-4 pt-2"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {presentation === null ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              <T>Nothing running in the background.</T>
            </Text>
          ) : null}
          {agents.length > 0 ? (
            <View className="pb-2">
              <Text
                accessibilityRole="header"
                className="py-1.5 font-t3-bold text-sm"
              >{gt`Subagents`}</Text>
              {agents.map((row) => {
                const { agent, request, item } = row;
                const child = subagentThreadTarget(
                  row,
                  target.environmentId,
                  reach.ownConnection,
                  reach.isLinked,
                );
                const info = agent ? resolveSubagentRowPresentation(agent, !!child, m) : null;
                const title = agent?.title ? info?.title : item.label;
                const progress = subagentCardDetail(info?.detail || agent?.prompt.slice(0, 500));
                const status =
                  request && child
                    ? request.hasPendingApprovals
                      ? gt`Open approval`
                      : gt`Open question`
                    : info?.statusLabel;
                return (
                  <Pressable
                    key={item.taskId}
                    disabled={!child}
                    accessibilityRole={child ? "link" : "text"}
                    onPress={() => {
                      if (child) openThread(child, item.label);
                    }}
                    className="min-h-14 justify-center gap-0.5 py-1.5 active:opacity-60"
                  >
                    <View className="flex-row items-center gap-2">
                      <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm">
                        {title}
                      </Text>
                      {status ? (
                        <Text
                          className={cn(
                            "text-xs",
                            request ? "text-adaptive-sky-600-400" : "text-foreground-muted",
                          )}
                        >
                          {status}
                        </Text>
                      ) : null}
                      {agent?.startedAt ? (
                        <AgentElapsed environmentId={target.environmentId} subagent={agent} />
                      ) : null}
                    </View>
                    {progress && progress !== title ? (
                      <Text numberOfLines={1} className="text-xs text-foreground-muted">
                        {progress}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {work.length ? (
            <View className={cn("gap-3 py-3", agents.length > 0 && "border-t border-border")}>
              {work.map(({ item, pending, turnItem }) => {
                const execution = turnItem?.type === "command_execution" ? turnItem : null;
                const command = commandDisplayText(pending?.command ?? execution?.input ?? "");
                const title =
                  command && (!pending?.description || command === item.label) ? null : item.label;
                const showHeader = !!title || item.needsUserAction;
                const elapsed = execution?.startedAt ? (
                  <AgentElapsed environmentId={target.environmentId} subagent={execution} />
                ) : null;
                const actionLabel =
                  title ?? gt({ context: "noun, a running shell command" })`Command`;
                return (
                  <View key={item.taskId} className="gap-1.5">
                    {showHeader ? (
                      <View className="flex-row items-center gap-2">
                        {item.needsUserAction ? (
                          <SymbolView
                            name="user.exclamation"
                            size={15}
                            tintColorClassName="accent-foreground"
                          />
                        ) : null}
                        <Text className="min-w-0 flex-1 font-t3-medium text-sm" numberOfLines={2}>
                          {item.needsUserAction ? (
                            <T>
                              Waiting on you · <Var>{actionLabel}</Var>
                            </T>
                          ) : (
                            title
                          )}
                        </Text>
                        {elapsed}
                      </View>
                    ) : null}
                    {command || execution ? (
                      <View className="overflow-hidden rounded-xl border border-border">
                        {command ? (
                          <BackgroundCommand
                            command={command}
                            theme={themeAppearance}
                            elapsed={showHeader ? null : elapsed}
                          />
                        ) : null}
                        {streams && execution?.status === "running" ? (
                          <ThreadCommandOutput
                            environmentId={target.environmentId}
                            threadId={pending?.sourceThreadId ?? execution.threadId}
                            itemId={execution.id}
                            themeAppearance={themeAppearance}
                            resizeLabel={title ?? command.slice(0, 100)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {count > 0 ? (
            <View className={cn(rows.length > 0 && "border-t border-border pt-1")}>
              <View className="min-h-11 flex-row items-center justify-between gap-2">
                <Text accessibilityRole="header" className="shrink font-t3-bold text-sm">
                  {gt`${plural({ count }, { one: part`Watching ${{ count }} pull request`, other: part`Watching ${{ count }} pull requests` })}`}
                </Text>
                {count > 3 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded }}
                    className="min-h-14 justify-center active:opacity-60"
                    onPress={() => setExpanded(!expanded)}
                  >
                    <Text className="text-xs text-foreground-muted">
                      {expanded ? gt`Show less` : gt`Show ${{ count: count - 3 }} more`}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {(expanded ? watches : watches.slice(0, 3)).map(({ link, item }) =>
                link ? (
                  <View key={item.taskId}>
                    <WatchRow link={link} showRepository={showRepository} onOpen={openPr} />
                    {link.watch && thread ? (
                      <WatchDetail
                        environmentId={target.environmentId}
                        projectId={thread.projectId}
                        link={link}
                        watch={link.watch}
                      />
                    ) : null}
                  </View>
                ) : (
                  <Text key={item.taskId} className="py-2 text-sm">
                    {item.label}
                  </Text>
                ),
              )}
            </View>
          ) : null}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

function BackgroundCommand({
  command,
  theme,
  elapsed,
}: {
  command: string;
  theme: "light" | "dark";
  elapsed: ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const toggleLabel = expanded ? gt`Show less` : gt`Show more`;
  return (
    <View className="flex-row items-start gap-2 bg-row-hover px-3 py-2">
      <Pressable
        disabled={!clipped}
        accessibilityRole={clipped ? "button" : "text"}
        accessibilityLabel={clipped ? [toggleLabel, command.slice(0, 100)].join(", ") : command}
        accessibilityState={clipped ? { expanded } : {}}
        onPress={() => setExpanded(!expanded)}
        className="min-w-0 flex-1 flex-row gap-2 active:opacity-70"
      >
        <Text className="font-mono text-2xs leading-normal text-foreground-muted">$</Text>
        <View className="min-w-0 flex-1">
          <CommandCodeText
            command={command}
            theme={theme}
            numberOfLines={clipped && !expanded ? 4 : undefined}
            onTextLayout={
              clipped && !expanded
                ? undefined
                : (event) => setClipped(event.nativeEvent.lines.length > 4)
            }
          />
          {clipped ? (
            <Text className="pt-1 text-xs text-foreground-muted">{toggleLabel}</Text>
          ) : null}
        </View>
      </Pressable>
      {elapsed}
    </View>
  );
}

/** What wakes the agent, when the server last looked, and what is wrong if it can't. */
function WatchDetail({
  environmentId,
  projectId,
  link,
  watch,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  link: ThreadPullRequestLink;
  watch: ThreadPullRequestWatch;
}) {
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const read = presentPullRequestWatchRead(
    watch,
    useAtomValue(composerPullRequests.watchRead(environmentId, projectId, link)),
    toServerClock(environmentId, nowMs),
    m,
  );
  return (
    <View className="gap-1 pb-2.5 pl-6.5">
      <Text className="text-xs text-foreground-muted">{pullRequestWatchWakeText(watch, m)}</Text>
      {read?.problem ? (
        <Text className="text-xs text-warning-foreground">{read.problem}</Text>
      ) : null}
      {read ? <Text className="text-xs text-foreground-muted">{read.checked}</Text> : null}
    </View>
  );
}

function WatchRow({
  link,
  showRepository,
  onOpen,
}: {
  link: ThreadPullRequestLink;
  showRepository: boolean;
  onOpen: (url: string) => Promise<boolean>;
}) {
  const m = useMessages();
  const gt = useGT();
  const pr = link.snapshot;
  const state = pr ? pullRequestStatus(pr, m) : null;
  const checks =
    pr?.state === "open" && pr.checksState ? pullRequestChecksStatus(pr.checksState) : null;
  const conflict = pr ? pullRequestConflict(pr, m) : null;
  const review =
    pr?.state === "open" && pr.reviewDecision
      ? pullRequestListReviewStatus(
          { reviewDecision: pr.reviewDecision, viewerReviewRequested: false },
          m,
        )
      : null;
  const reviewLabel =
    pr?.reviewDecision === "changes-requested" ? review?.accessibleLabel : review?.label;
  const title = pr?.title ?? `${link.repository} #${link.number}`;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => void onOpen(link.url)}
      accessibilityLabel={[
        title,
        link.repository,
        state?.label,
        conflict?.label,
        review?.accessibleLabel,
        checks
          ? pr?.checksState === "passing"
            ? gt`checks passing`
            : pr?.checksState === "failing"
              ? gt`checks failing`
              : gt`checks pending`
          : null,
      ]
        .filter(Boolean)
        .join(", ")}
      className="min-h-14 flex-row items-center gap-2.5 py-1.5 active:opacity-60"
    >
      {state ? <SymbolView name={state.icon} size={16} tintColorClassName={state.tint} /> : null}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="font-t3-medium text-sm" numberOfLines={2}>
          {title}
        </Text>
        <View className="flex-row items-center gap-2">
          <PullRequestDiffStats
            additions={pr?.additions ?? 0}
            deletions={pr?.deletions ?? 0}
            compact
          />
          {checks ? (
            <View className="shrink-0 flex-row items-center gap-1">
              <SymbolView name={checks.icon} size={12} tintColorClassName={checks.tint} />
              <Text className="text-2xs text-foreground-muted">
                {pr?.checksState === "passing"
                  ? gt`Checks passing`
                  : pr?.checksState === "failing"
                    ? gt`Checks failing`
                    : gt`Checks running`}
              </Text>
            </View>
          ) : null}
          {showRepository && pr?.title ? (
            <Text className="shrink text-2xs text-foreground-muted" numberOfLines={1}>
              {link.repository}
            </Text>
          ) : null}
          {conflict || review ? (
            <Text
              numberOfLines={1}
              className={cn(
                "shrink text-2xs",
                conflict ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {conflict?.label ?? reviewLabel}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}
