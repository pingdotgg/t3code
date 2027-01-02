import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentThreadShell,
  ThreadStructureTurnItem,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import {
  BACKGROUND_WORK_STOP_RETRY_AFTER_MS,
  makeBackgroundWorkTurnItemsSelector,
  type PendingBackgroundWorkItem,
  presentPendingBackgroundWork,
  splitPendingBackgroundWork,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  type SubagentThreadTarget,
  subagentThreadTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  presentPullRequestWait,
  presentPullRequestWatchRead,
  pullRequestAuthorPriority,
  type PullRequestWaitReason,
  pullRequestWatchWakeText,
} from "@t3tools/client-runtime/thread-pull-requests";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  isPullRequestWatchTask,
  type PendingBackgroundWorkTask,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { formatDuration, formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import {
  m as mNow,
  type MessageResolver,
  useFormattingLocale,
  useMessages,
} from "../../i18n/messages.ts";
import { useElapsedClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { useReconciledThreadPullRequests } from "../../state/pullRequestObservations.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { TABULAR_FONT, useAppearanceTypography } from "../../ui/fonts.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  pullRequestListChecks,
  pullRequestStatus,
  toneColor,
} from "../pull-requests/pullRequestPresentation.ts";
import { DiffStats } from "../pull-requests/PullRequestUI.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation.ts";
import { useLinkedThreadReach } from "./ThreadAgentsScreen.tsx";

const REVIEW_LABELS = {
  "changes-requested": msg("Changes requested"),
  approved: msg({ context: "review status badge" })`Approved`,
  "review-required": msg({ context: "review status badge: review required" })`Review`,
} as const;

const CHECKS_LABELS = {
  passing: msg("Checks passing"),
  failing: msg("Checks failing"),
  pending: msg("Checks running"),
} as const;

const PULL_REQUEST_WAIT_ICONS: Record<PullRequestWaitReason, string> = {
  checks: "checklist",
  reviews: "text.bubble",
  any: "eye",
};

const NO_TASKS: ReadonlyArray<PendingBackgroundWorkTask> = [];
const COLLAPSED_WATCHES = 3;
const COMMAND_LINES = 4;
const COMMAND_CHARS = 160;
const OUTPUT_LINES = 12;
const OUTPUT_CHARS = 2000;

function usePendingBackgroundWork(threadRef: ScopedThreadRef, resolve: MessageResolver) {
  const tasks = useAtomValue(
    environmentThreadShells.threadShellAtom(threadRef),
    (shell) => shell?.pendingBackgroundTasks,
  );
  return { tasks: tasks ?? [], presentation: presentPendingBackgroundWork(tasks ?? [], resolve) };
}

/** The sheet's three sections: agents (those asking for input first), other work, watched pull requests. */
function backgroundWorkSections(input: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<PendingBackgroundWorkItem>;
  readonly tasks: ReadonlyArray<PendingBackgroundWorkTask>;
  readonly turnItems: ReadonlyArray<ThreadStructureTurnItem>;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
  readonly requests: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const byTask = new Map(input.tasks.map((task) => [task.taskId, task]));
  const byWatch = new Map(input.links.map((link) => [pullRequestWatchTaskId(link), link]));
  const watches = input.items
    .filter(isPullRequestWatchTask)
    .map((item) => {
      const link = byWatch.get(item.taskId);
      return {
        item,
        link,
        priority: link?.snapshot ? pullRequestAuthorPriority(link.snapshot) : Infinity,
      };
    })
    .sort((left, right) => left.priority - right.priority);
  const rows = input.items
    .filter((item) => !isPullRequestWatchTask(item))
    .map((item) => {
      const pending = byTask.get(item.taskId);
      const itemKey = pending?.nativeItemId ?? item.taskId;
      const turnItem = input.turnItems.findLast((candidate) =>
        pending?.itemId === undefined
          ? candidate.id === itemKey ||
            candidate.nativeItemRef?.nativeId === itemKey ||
            (candidate.type === "subagent" && candidate.subagentId === item.taskId)
          : candidate.id === pending.itemId,
      );
      const agent = turnItem?.type === "subagent" ? turnItem : undefined;
      const childThreadId = item.childThreadId ?? agent?.childThreadId ?? null;
      const remoteChild = agent?.remoteChild;
      const request = input.requests.find(
        (child) =>
          child.environmentId === (remoteChild?.environmentId ?? input.environmentId) &&
          child.id === (remoteChild?.threadId ?? childThreadId),
      );
      return { item, pending, turnItem, agent, childThreadId, remoteChild, request };
    });
  return {
    agents: rows
      .filter((row) => row.item.kind === "subagent")
      .sort((left, right) => Number(!!right.request) - Number(!!left.request)),
    work: rows.filter((row) => row.item.kind !== "subagent"),
    watches,
    showRepository: new Set(watches.map(({ link }) => link?.repository)).size > 1,
  };
}

type Sections = ReturnType<typeof backgroundWorkSections>;

/**
 * The last `lines` lines as plain text, bounded so one endless line cannot fill the sheet. Only
 * those lines are stripped of escapes, so a chunk does not cost the whole buffer.
 */
function commandOutputTail(text: string, lines: number) {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  let cut = end;
  for (let line = 0; line < lines && cut >= 0; line += 1) {
    cut = cut === 0 ? -1 : text.lastIndexOf("\n", cut - 1);
  }
  const plain = terminalOutputPlainText(text.slice(cut + 1, end)).replaceAll("\t", "    ");
  return { text: plain.slice(-OUTPUT_CHARS), clipped: cut >= 0 || plain.length > OUTPUT_CHARS };
}

/** Ticks alone, so a running row's clock re-renders nothing around it. */
function LiveElapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAtMs: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const nowMs = useElapsedClock(props.environmentId, props.startedAtMs);
  return (
    <Text font={TABULAR_FONT} fontSize={12} color={theme.muted}>
      {formatLiveDuration(Math.max(0, nowMs - props.startedAtMs), m, locale)}
    </Text>
  );
}

function Elapsed(props: {
  readonly environmentId: EnvironmentId;
  readonly timing: Pick<ThreadStructureTurnItem, "status" | "startedAt" | "completedAt">;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { status, startedAt, completedAt } = props.timing;
  if (startedAt === null) return null;
  const startedAtMs = DateTime.toEpochMillis(startedAt);
  if (isOrchestrationV2WorkActive(status))
    return <LiveElapsed environmentId={props.environmentId} startedAtMs={startedAtMs} />;
  const durationMs = completedAt === null ? 0 : DateTime.toEpochMillis(completedAt) - startedAtMs;
  return durationMs <= 0 ? null : (
    <Text fontSize={12} color={theme.muted}>
      {formatDuration(durationMs, m)}
    </Text>
  );
}

function SectionTitle(props: { readonly text: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      fontWeight="bold"
      color={theme.foreground}
      numberOfLines={1}
      layout={{ flexShrink: 1 }}
    >
      {props.text}
    </Text>
  );
}

function AgentRow(props: {
  readonly row: Sections["agents"][number];
  readonly environmentId: EnvironmentId;
  readonly target: SubagentThreadTarget | null;
  readonly onOpen: (target: SubagentThreadTarget, title: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { row, target } = props;
  const { agent, request, item } = row;
  const info = agent ? resolveSubagentRowPresentation(agent, target !== null, m) : null;
  const title = (agent?.title ? info?.title : undefined) ?? item.label;
  const progress = subagentCardDetail(info?.detail || agent?.prompt.slice(0, 500));
  const status =
    request && target
      ? request.hasPendingApprovals
        ? m(msg("Open approval"))
        : m(msg("Open question"))
      : info?.statusLabel;
  const body = (
    <View
      layout={{ minHeight: 56, justifyContent: "center", gap: 2, paddingTop: 6, paddingBottom: 6 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={14}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {title}
        </Text>
        {status ? (
          <Text fontSize={12} color={request ? theme.working : theme.muted}>
            {status}
          </Text>
        ) : null}
        {agent ? <Elapsed environmentId={props.environmentId} timing={agent} /> : null}
      </View>
      {progress && progress !== title ? (
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {progress}
        </Text>
      ) : null}
    </View>
  );
  return target === null ? (
    body
  ) : (
    <Pressable onPress={() => props.onOpen(target, item.label)}>{body}</Pressable>
  );
}

/**
 * A running command's output, live. It alone subscribes, so each chunk re-renders this one text
 * and nothing else in the sheet; unmounting ends the subscription.
 */
function CommandOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { monoFont } = useAppearanceTypography();
  const result = useAtomValue(
    orchestrationEnvironment.v2.commandOutput({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId },
    }),
  );
  const view = AsyncResult.getOrElse(result, () => null);
  const tail = commandOutputTail(view?.output.text ?? "", OUTPUT_LINES);
  const text =
    tail.text !== ""
      ? view?.output.truncated || tail.clipped
        ? `…\n${tail.text}`
        : tail.text
      : AsyncResult.isFailure(result)
        ? m(msg("Couldn't load output."))
        : view === null
          ? m(msg("Loading output…"))
          : view.running
            ? null
            : m(msg("No output."));
  return text === null ? null : (
    <View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
      <Text
        fontSize={11}
        lineHeight={16}
        color={theme.muted}
        numberOfLines={0}
        layout={{ marginLeft: 12, marginRight: 12, marginTop: 8, marginBottom: 8 }}
        {...(monoFont === undefined ? {} : { font: monoFont })}
      >
        {text}
      </Text>
    </View>
  );
}

function WorkRow(props: {
  readonly row: Sections["work"][number];
  readonly environmentId: EnvironmentId;
  readonly streams: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { monoFont } = useAppearanceTypography();
  const [expanded, setExpanded] = useState(false);
  const { item, pending, turnItem } = props.row;
  const execution = turnItem?.type === "command_execution" ? turnItem : null;
  const command = commandDisplayText(pending?.command ?? execution?.input ?? "");
  const title = command && (!pending?.description || command === item.label) ? null : item.label;
  const showHeader = title !== null || item.needsUserAction;
  const elapsed = execution ? (
    <Elapsed environmentId={props.environmentId} timing={execution} />
  ) : null;
  const clipped =
    command.length > COMMAND_CHARS || command.split("\n", COMMAND_LINES + 1).length > COMMAND_LINES;
  const mono = monoFont === undefined ? {} : { font: monoFont };
  return (
    <View layout={{ gap: 6 }}>
      {showHeader ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {item.needsUserAction ? (
            <Icon name="user.exclamation" size={15} color={theme.foreground} />
          ) : null}
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={2}
            layout={{ flex: 1 }}
          >
            {item.needsUserAction
              ? m(
                  msg`Waiting on you · ${{ kind: title ?? m(msg({ context: "noun, a running shell command" })`Command`) }}`,
                )
              : (title ?? "")}
          </Text>
          {elapsed}
        </View>
      ) : null}
      {command || execution ? (
        <View
          layout={{ overflow: "hidden", borderWidth: 1 }}
          style={{ background: theme.subtle, borderColor: theme.border, cornerRadius: 12 }}
        >
          {command ? (
            <Pressable
              disabled={!clipped}
              onPress={() => setExpanded(!expanded)}
              layout={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 8,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <Text fontSize={12} lineHeight={17} color={theme.muted} {...mono}>
                $
              </Text>
              <View layout={{ flex: 1, gap: 4 }}>
                <Text
                  fontSize={12}
                  lineHeight={17}
                  color={theme.foreground}
                  numberOfLines={clipped && !expanded ? COMMAND_LINES : 0}
                  {...mono}
                >
                  {command}
                </Text>
                {clipped ? (
                  <Text fontSize={12} color={theme.muted}>
                    {expanded ? m(msg("Show less")) : m(msg("Show more"))}
                  </Text>
                ) : null}
              </View>
              {showHeader ? null : elapsed}
            </Pressable>
          ) : null}
          {props.streams && execution?.status === "running" ? (
            <CommandOutput
              environmentId={props.environmentId}
              threadId={pending?.sourceThreadId ?? execution.threadId}
              itemId={execution.id}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const WatchRow = memo(function WatchRow(props: {
  readonly link: ThreadPullRequestLink;
  readonly showRepository: boolean;
  readonly onOpen: (link: ThreadPullRequestLink) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { link } = props;
  const pr = link.snapshot;
  const status = pr === null ? null : pullRequestStatus(pr);
  const open = pr?.state === "open";
  const checks = open ? pullRequestListChecks(pr.checksState ?? undefined) : null;
  const conflict =
    open && !pr.isDraft && pr.mergeability === "conflicting"
      ? m(msg`Conflicts with ${{ branch: pr.baseBranch }}`)
      : null;
  const review = open && pr.reviewDecision ? m(REVIEW_LABELS[pr.reviewDecision]) : null;
  const note = conflict ?? review;
  return (
    <Pressable
      onPress={() => props.onOpen(link)}
      layout={{
        minHeight: 56,
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      {status === null ? null : (
        <Icon name={status.icon} size={16} color={toneColor(theme, status.tone)} />
      )}
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
          {pr?.title ?? `${link.repository} #${link.number}`}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <DiffStats additions={pr?.additions ?? 0} deletions={pr?.deletions ?? 0} />
          {checks === null || !pr?.checksState ? null : (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name={checks.icon} size={12} color={toneColor(theme, checks.tone)} />
              <Text fontSize={11} color={theme.muted}>
                {m(CHECKS_LABELS[pr.checksState])}
              </Text>
            </View>
          )}
          {props.showRepository && pr !== null ? (
            <Text fontSize={11} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
              {link.repository}
            </Text>
          ) : null}
          {note === null ? null : (
            <Text
              fontSize={11}
              color={conflict === null ? theme.muted : theme.danger}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {note}
            </Text>
          )}
        </View>
      </View>
    </Pressable>
  );
});

/** What wakes the agent, when the server last looked, and what is wrong if it can't. */
function WatchDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly link: ThreadPullRequestLink;
  readonly watch: ThreadPullRequestWatch;
}) {
  const theme = useTheme();
  const m = useMessages();
  const nowMs = useNowMinuteMs();
  const read = presentPullRequestWatchRead(
    props.watch,
    useAtomValue(pullRequests.watchRead(props.environmentId, props.projectId, props.link)),
    toServerClock(props.environmentId, nowMs),
    m,
  );
  return (
    <View layout={{ gap: 4, paddingLeft: 26, paddingBottom: 10 }}>
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {pullRequestWatchWakeText(props.watch, m)}
      </Text>
      {read?.problem ? (
        <Text fontSize={12} color={theme.warningForeground} numberOfLines={0}>
          {read.problem}
        </Text>
      ) : null}
      {read === null ? null : (
        <Text fontSize={12} color={theme.muted}>
          {read.checked}
        </Text>
      )}
    </View>
  );
}

function WatchedPullRequests(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly watches: Sections["watches"];
  readonly showRepository: boolean;
  readonly divided: boolean;
  readonly onOpen: (link: ThreadPullRequestLink) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(true);
  const count = props.watches.length;
  const hidden = count - COLLAPSED_WATCHES;
  return (
    <View>
      {props.divided ? (
        <View layout={{ height: 1, marginBottom: 4 }} style={{ background: theme.border }} />
      ) : null}
      <View
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <SectionTitle
          text={m(
            msg`${plural({ count }, { one: part`Watching ${{ count }} pull request`, other: part`Watching ${{ count }} pull requests` })}`,
          )}
        />
        {hidden > 0 ? (
          <Pressable
            onPress={() => setExpanded(!expanded)}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text fontSize={12} color={theme.muted}>
              {expanded ? m(msg("Show less")) : m(msg`Show ${{ count: hidden }} more`)}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {(expanded ? props.watches : props.watches.slice(0, COLLAPSED_WATCHES)).map(
        ({ link, item }) =>
          link === undefined ? (
            <Text
              key={item.taskId}
              fontSize={14}
              color={theme.foreground}
              layout={{ paddingTop: 8, paddingBottom: 8 }}
            >
              {item.label}
            </Text>
          ) : (
            <View key={item.taskId}>
              <WatchRow link={link} showRepository={props.showRepository} onOpen={props.onOpen} />
              {link.watch === undefined || props.projectId === undefined ? null : (
                <WatchDetail
                  environmentId={props.environmentId}
                  projectId={props.projectId}
                  link={link}
                  watch={link.watch}
                />
              )}
            </View>
          ),
      )}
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
  const { environmentId } = threadRef;
  const shellAtom = environmentThreadShells.threadShellAtom(threadRef);
  const tasks = useAtomValue(shellAtom, (shell) => shell?.pendingBackgroundTasks) ?? NO_TASKS;
  const projectId = useAtomValue(shellAtom, (shell) => shell?.projectId);
  const links = useReconciledThreadPullRequests(
    environmentId,
    useAtomValue(shellAtom, (shell) => shell?.pullRequests),
  );
  const selectTurnItems = useMemo(() => makeBackgroundWorkTurnItemsSelector(tasks), [tasks]);
  const turnItems = useAtomValue(
    environmentThreadDetails.structureValueAtom(threadRef, selectTurnItems),
  );
  const requests = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const streams = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      configs.get(environmentId)?.environment.capabilities.commandOutputStreaming === true,
  );
  const { empty, agents, work, watches, showRepository } = useMemo(() => {
    const items = presentPendingBackgroundWork(tasks, m)?.items;
    return {
      empty: items === undefined,
      ...backgroundWorkSections({
        environmentId,
        items: items ?? [],
        tasks,
        turnItems,
        links,
        requests,
      }),
    };
  }, [environmentId, tasks, m, turnItems, links, requests]);
  const reach = useLinkedThreadReach(environmentId, agents);

  const openThread = (target: SubagentThreadTarget, title: string) => {
    if (target.linked !== undefined) {
      navigation.replace("LinkedThread", {
        viaEnvironmentId: target.linked.viaEnvironmentId,
        environmentId: target.environmentId,
        threadId: target.threadId,
        label: target.linked.label,
        title,
      });
      return;
    }
    navigation.replace("Thread", {
      environmentId: target.environmentId,
      threadId: target.threadId,
      title,
      subtitle: "",
    });
  };
  const openPullRequest = useCallback(
    (link: ThreadPullRequestLink) => {
      if (projectId === undefined) return;
      navigation.replace("PullRequest", {
        environmentId,
        projectId,
        fromLinkedList: true,
        host: link.host,
        repository: link.repository,
        number: link.number,
        title: link.snapshot?.title ?? `#${link.number}`,
      });
    },
    [environmentId, navigation, projectId],
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Background work")) }} />
      <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24}>
        {empty ? (
          <Text
            key="empty"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("Nothing running in the background."))}
          </Text>
        ) : null}
        {agents.length > 0 ? (
          <View key="agents" layout={{ paddingBottom: 8 }}>
            <View layout={{ minHeight: 32, justifyContent: "center" }}>
              <SectionTitle text={m(msg("Subagents"))} />
            </View>
            {agents.map((row) => (
              <AgentRow
                key={row.item.taskId}
                row={row}
                environmentId={environmentId}
                target={subagentThreadTarget(
                  row,
                  environmentId,
                  reach.ownConnection,
                  reach.isLinked,
                )}
                onOpen={openThread}
              />
            ))}
          </View>
        ) : null}
        {work.length > 0 ? (
          <View
            key="work"
            layout={{ gap: 12, paddingTop: agents.length > 0 ? 0 : 12, paddingBottom: 12 }}
          >
            {agents.length > 0 ? (
              <View layout={{ height: 1 }} style={{ background: theme.border }} />
            ) : null}
            {work.map((row) => (
              <WorkRow
                key={row.item.taskId}
                row={row}
                environmentId={environmentId}
                streams={streams}
              />
            ))}
          </View>
        ) : null}
        {watches.length > 0 ? (
          <WatchedPullRequests
            key="watches"
            environmentId={environmentId}
            projectId={projectId}
            watches={watches}
            showRepository={showRepository}
            divided={agents.length + work.length > 0}
            onOpen={openPullRequest}
          />
        ) : null}
      </ScrollPage>
    </View>
  );
}

/**
 * apps/mobile's background status lines above the composer: work only the user can finish, then
 * (while `showBackground`) what still runs, each opening the list. One Stop interrupts the whole
 * run, so both lines share its state and only one offers it. An accepted Stop stays pending
 * while those tasks are listed, for a while.
 */
export function BackgroundWorkLines(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
  readonly showBackground: boolean;
  readonly onClose: (() => void) | null;
}) {
  const m = useMessages();
  const { tasks } = usePendingBackgroundWork(props.threadRef, m);
  const { userAction, background } = splitPendingBackgroundWork(tasks, m);
  const links = useAtomValue(
    environmentThreadShells.threadShellAtom(props.threadRef),
    (shell) => shell?.pullRequests,
  );
  const wait = presentPullRequestWait({ pendingBackgroundTasks: tasks, pullRequests: links }, m);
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
  const showBackground = props.showBackground && background !== null;
  const stopControl = { pending, canOperate: props.canOperate, onStop: () => void runStop() };

  return (
    <>
      {userAction === null ? null : (
        <BackgroundWorkLine
          threadRef={props.threadRef}
          icon="user.exclamation"
          title={userAction.title}
          stop={showBackground ? null : stopControl}
          onClose={null}
        />
      )}
      {showBackground ? (
        <BackgroundWorkLine
          threadRef={props.threadRef}
          icon={
            wait !== null
              ? PULL_REQUEST_WAIT_ICONS[wait.reason]
              : background.waiting
                ? "person.2"
                : "terminal"
          }
          title={wait?.title ?? background.title}
          stop={stopControl}
          onClose={props.onClose}
        />
      ) : null}
    </>
  );
}

function BackgroundWorkLine(props: {
  readonly threadRef: ScopedThreadRef;
  readonly icon: string;
  readonly title: string;
  readonly stop: {
    readonly pending: boolean;
    readonly canOperate: boolean;
    readonly onStop: () => void;
  } | null;
  readonly onClose: (() => void) | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { stop } = props;
  return (
    <GlassSurface
      cornerRadius={22}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: 44,
        paddingLeft: 14,
        paddingRight: 6,
      }}
    >
      {props.onClose ? (
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <Icon name="xmark" size={11} color={theme.secondary} />
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => {
          props.onClose?.();
          navigation.push("ThreadBackgroundWork", props.threadRef);
        }}
        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
      >
        <Icon name={props.icon} size={13} color={theme.foreground} />
        <Text
          fontSize={13}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          layout={{ flex: 1 }}
        >
          {props.title}
        </Text>
      </Pressable>
      {stop === null ? null : (
        <Pressable
          onPress={stop.onStop}
          layout={{ height: 32, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
          style={{
            background: theme.secondaryButton,
            cornerRadius: 16,
            opacity: !stop.canOperate || stop.pending ? 0.4 : 1,
          }}
        >
          <Text fontSize={13} fontWeight="medium" color={theme.secondaryButtonForeground}>
            {stop.pending ? m(msg("Stopping...")) : m(msg({ context: "verb, button" })`Stop`)}
          </Text>
        </Pressable>
      )}
    </GlassSurface>
  );
}
