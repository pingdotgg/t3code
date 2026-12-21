import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { PairedBotPeer } from "@t3tools/client-runtime/state/bot";
import {
  deriveBotWorkAgents,
  type BotWorkAgent as Agent,
} from "@t3tools/client-runtime/state/bot-agents";
import {
  botThreadAgent,
  groupBotAgentsByRepository,
  partitionBotSettledAgents,
  type BotAgentGroup,
  type BotCodingRepoGroup,
} from "@t3tools/client-runtime/state/bot-work";
import {
  resolveThreadWorkingStartedAt,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import type { ThreadSubagentOverviewRow } from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest } from "@t3tools/client-runtime/state/threads";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { BotSyncedCodingAgent, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { ChevronRightIcon, FolderIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { pairedBotWorkSourcesAtom } from "../../state/bot";
import {
  useDescendantSubagentShells,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShells,
  useReopenedRemoteTasks,
  useSubagentChildShellsComplete,
} from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { threadFamilies } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProjectFavicon } from "../ProjectFavicon";
import { AgentElapsed } from "../chat/AgentElapsed";
import { toSubagentElapsedInput } from "../chat/threadSubagentsPanel.logic";
import { RelativeTimeLabel } from "../sidebar/SidebarThreadRow";
import {
  FLOATING_BOT_WORK_CLOSED_LIMIT,
  FloatingBotElapsedDuration,
  FloatingBotWorkCollapsibleHeader,
  FloatingBotWorkNote,
  FloatingBotWorkSectionHeader,
  FloatingBotWorkShowMore,
  formatFloatingBotModelName,
} from "./floatingBotWorkPrimitives";

const isoOf = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));

export function PeerBotFamilyMount({ peer }: { readonly peer: PairedBotPeer }) {
  useAtomMount(threadFamilies.mountAtom(peer.environmentId, peer.threadId, "floating-bot"));
  return null;
}

/** What any paired bot started, grouped identically to the mobile BotWorkPanel Coding tab. */
export function useFloatingBotWorkAgents(botRef: ScopedThreadRef) {
  const messages = useMessages();
  useAtomMount(threadFamilies.mountAtom(botRef.environmentId, botRef.threadId, "floating-bot"));
  const shells = useQuietThreadShells(true);
  const projection = useQuietThreadProjection(botRef)?.projection ?? null;
  const subagentShells = useDescendantSubagentShells(botRef);
  const reopenedRemoteTasks = useReopenedRemoteTasks(botRef);
  const childShellsComplete = useSubagentChildShellsComplete(botRef);
  const pairedWork = useAtomValue(
    pairedBotWorkSourcesAtom({
      environmentId: botRef.environmentId,
      threadId: botRef.threadId,
    }),
  );
  const { agents } = deriveBotWorkAgents({
    botRef,
    shells,
    projection,
    subagentShells,
    reopenedRemoteTasks,
    childShellsComplete,
    pairedWork,
    resolve: messages,
  });
  return { agents, botGroupIds: pairedWork.botGroupIds, peers: pairedWork.peers };
}

export function FloatingBotWorkCodingTab({
  botShell,
  agents,
  botGroupIds,
  peers,
}: {
  readonly botShell: EnvironmentThreadShell | null;
  readonly agents: ReadonlyArray<Agent>;
  readonly botGroupIds: ReadonlySet<string>;
  readonly peers: ReadonlyArray<PairedBotPeer>;
}) {
  const gt = useGT();
  const projects = useProjects();
  const identities = useEnvironmentIdentities();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const showSettledMachine = peers.length > 1;

  const [finishedShown, setFinishedShown] = useState(FLOATING_BOT_WORK_CLOSED_LIMIT);
  const [settledExpanded, setSettledExpanded] = useState(true);
  const [settledShowAll, setSettledShowAll] = useState(false);
  const [collapsedCodingRepoKeys, setCollapsedCodingRepoKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleCodingRepo = (nodeKey: string) => {
    setCollapsedCodingRepoKeys((current) => {
      const next = new Set(current);
      if (next.has(nodeKey)) next.delete(nodeKey);
      else next.add(nodeKey);
      return next;
    });
  };

  const projectsByKey = new Map<string, EnvironmentProject>();
  const projectsByTitle = new Map<string, EnvironmentProject>();
  for (const project of projects) {
    projectsByKey.set(
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project,
    );
    const normalizedTitle = project.title.trim().toLowerCase();
    if (!project.isScratch && normalizedTitle.length > 0 && !projectsByTitle.has(normalizedTitle)) {
      projectsByTitle.set(normalizedTitle, project);
    }
  }

  const machineOf = (environmentId: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === environmentId)?.label ??
    peers.find((peer) => peer.environmentId === environmentId)?.peerLabel ??
    null;

  const describeAgent = (agent: Agent) => {
    if (agent.kind === "synced") {
      const normalizedTitle = agent.agent.projectTitle?.trim().toLowerCase() ?? "";
      const matchedProject =
        normalizedTitle.length > 0 ? (projectsByTitle.get(normalizedTitle) ?? null) : null;
      return {
        project: matchedProject,
        machine: machineOf(agent.agent.environmentId) ?? agent.machineLabel,
        fallbackRepoName: matchedProject === null ? agent.agent.projectTitle : null,
      };
    }
    return {
      project:
        agent.projectRef === null
          ? null
          : (projectsByKey.get(scopedProjectKey(agent.projectRef)) ?? null),
      machine:
        agent.kind === "thread"
          ? machineOf(agent.shell.environmentId)
          : (agent.row.subagent?.remoteChild?.label ??
            machineOf(
              agent.row.subagent?.remoteChild?.environmentId ?? agent.sourceBotRef.environmentId,
            )),
    };
  };

  const agentsIn = (group: BotAgentGroup) => agents.filter((agent) => agent.group === group);
  const needsYou = agentsIn("needsYou");
  const running = agentsIn("running");
  const mergeWaiting = agentsIn("mergeWaiting");
  const finishedAgents = agentsIn("finished");
  const settled = partitionBotSettledAgents(agentsIn("settled"), {
    nowMs: Number.isNaN(nowMs) ? 0 : nowMs,
  });

  const renderTreeAgent = (agent: Agent, showMachine: boolean, isLast: boolean) => {
    if (agent.kind === "thread") {
      return (
        <ThreadAgentRow
          key={agent.key}
          shell={agent.shell}
          machine={machineOf(agent.shell.environmentId)}
          showMachine={showMachine}
          isLast={isLast}
        />
      );
    }
    if (agent.kind === "task") {
      return (
        <TaskAgentRow
          key={agent.key}
          row={agent.row}
          machine={
            agent.row.subagent?.remoteChild?.label ??
            machineOf(
              agent.row.subagent?.remoteChild?.environmentId ?? agent.sourceBotRef.environmentId,
            )
          }
          workingStartedAt={agent.workingStartedAt}
          showMachine={showMachine}
          isLast={isLast}
          sourceBotRef={agent.sourceBotRef}
        />
      );
    }
    return (
      <SyncedAgentRow
        key={agent.key}
        agent={agent.agent}
        machine={machineOf(agent.agent.environmentId) ?? agent.machineLabel}
        showMachine={showMachine}
        isLast={isLast}
      />
    );
  };

  const renderRepoGroups = (
    sectionKey: Exclude<BotAgentGroup, "settled">,
    list: ReadonlyArray<Agent>,
    dimmed = false,
  ) => {
    const groups = groupBotAgentsByRepository(list, describeAgent);
    return groups.map((group) => {
      const nodeKey = `${sectionKey}:${group.key}`;
      const expanded = !collapsedCodingRepoKeys.has(nodeKey);
      return (
        <Fragment key={nodeKey}>
          <CodingRepoHeaderRow
            group={group}
            expanded={expanded}
            dimmed={dimmed}
            onToggle={() => toggleCodingRepo(nodeKey)}
          />
          {expanded
            ? group.items.map((agent, index) =>
                renderTreeAgent(agent, group.hasMultipleMachines, index === group.items.length - 1),
              )
            : null}
        </Fragment>
      );
    });
  };

  const renderRepoSection = (
    sectionKey: Exclude<BotAgentGroup, "settled">,
    title: string,
    list: ReadonlyArray<Agent>,
  ) => {
    if (list.length === 0) return null;
    return (
      <Fragment key={sectionKey}>
        <FloatingBotWorkSectionHeader title={title} count={list.length} />
        {renderRepoGroups(sectionKey, list)}
      </Fragment>
    );
  };

  const renderSettledAgent = (agent: Agent) => {
    if (agent.kind === "thread") {
      return (
        <SettledThreadAgentRow
          key={agent.key}
          shell={agent.shell}
          machine={showSettledMachine ? machineOf(agent.shell.environmentId) : null}
          settledAt={agent.settledAtIso}
        />
      );
    }
    if (agent.kind === "task") {
      return (
        <SettledTaskAgentRow
          key={agent.key}
          row={agent.row}
          remoteTitle={agent.remoteTitle}
          machine={
            showSettledMachine
              ? (agent.row.subagent?.remoteChild?.label ??
                machineOf(agent.sourceBotRef.environmentId))
              : null
          }
          settledAt={agent.settledAtIso}
          sourceBotRef={agent.sourceBotRef}
        />
      );
    }
    return (
      <SettledSyncedAgentRow
        key={agent.key}
        agent={agent.agent}
        machine={machineOf(agent.agent.environmentId) ?? agent.machineLabel}
        settledAt={agent.settledAtIso}
      />
    );
  };

  return (
    <div className="flex flex-col pb-3">
      {renderRepoSection("needsYou", gt`Waiting on you`, needsYou)}
      {renderRepoSection(
        "running",
        gt({ context: "agents that are working now" })`Running`,
        running,
      )}
      {renderRepoSection("mergeWaiting", gt`Waiting for merge`, mergeWaiting)}

      {finishedAgents.length > 0 ? (
        <>
          <FloatingBotWorkCollapsibleHeader
            title={gt`Finished agents`}
            count={finishedAgents.length}
            expanded={finishedShown > 0}
            onToggle={() =>
              setFinishedShown(finishedShown > 0 ? 0 : FLOATING_BOT_WORK_CLOSED_LIMIT)
            }
          />
          {finishedShown > 0 ? (
            <>
              {renderRepoGroups("finished", finishedAgents.slice(0, finishedShown), true)}
              {finishedAgents.length - finishedShown > 0 ? (
                <FloatingBotWorkShowMore
                  count={Math.min(
                    finishedAgents.length - finishedShown,
                    FLOATING_BOT_WORK_CLOSED_LIMIT,
                  )}
                  onPress={() => setFinishedShown(finishedShown + FLOATING_BOT_WORK_CLOSED_LIMIT)}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {settled.all.length > 0 ? (
        <>
          <FloatingBotWorkCollapsibleHeader
            title={gt({ context: "thread list section" })`Settled`}
            count={settled.all.length}
            expanded={settledExpanded}
            onToggle={() => setSettledExpanded(!settledExpanded)}
          />
          {settledExpanded ? (
            <>
              {(settledShowAll ? settled.all : settled.visible).map(renderSettledAgent)}
              {!settledShowAll && settled.hidden.length > 0 ? (
                <FloatingBotWorkShowMore
                  count={settled.hidden.length}
                  onPress={() => setSettledShowAll(true)}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {botShell !== null && botGroupIds.size === 0 && agents.length === 0 ? (
        <FloatingBotWorkNote>
          {gt`Threads the bot starts are listed here once it has a thread group. Turn on Thread groups to get one.`}
        </FloatingBotWorkNote>
      ) : botShell !== null && agents.length === 0 ? (
        <FloatingBotWorkNote>{gt`The bot has started no agents yet.`}</FloatingBotWorkNote>
      ) : null}
    </div>
  );
}

interface AgentStatusBadge {
  readonly label: string;
  readonly containerClassName: string;
  readonly textClassName: string;
}

function AgentTime({ agent }: { readonly agent: Agent }) {
  if (agent.kind === "synced") {
    return <CompactRelativeTime timestamp={agent.agent.activityAt} />;
  }
  if (agent.kind === "thread") {
    return agent.group === "running" ? (
      <FloatingBotElapsedDuration startedAt={resolveThreadWorkingStartedAt(agent.shell)} />
    ) : (
      <CompactRelativeTime
        timestamp={agent.shell.latestRun?.completedAt ?? agent.shell.updatedAt}
      />
    );
  }
  if (agent.row.active) {
    return (
      <FloatingBotElapsedDuration
        startedAt={agent.workingStartedAt ?? isoOf(agent.row.startedAt)}
      />
    );
  }
  return <CompactRelativeTime timestamp={isoOf(agent.row.completedAt ?? agent.row.updatedAt)} />;
}

function CompactRelativeTime({ timestamp }: { readonly timestamp: string | null }) {
  if (timestamp === null) return null;
  return (
    <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
      <RelativeTimeLabel timestamp={timestamp} />
    </span>
  );
}

function CodingRepoHeaderRow({
  group,
  expanded,
  dimmed,
  onToggle,
}: {
  readonly group: BotCodingRepoGroup<Agent>;
  readonly expanded: boolean;
  readonly dimmed: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const repoLabel =
    group.name ??
    gt({ context: "repository tree bucket for agents with no repository" })`Other tasks`;
  const firstMachine = group.machines[0] ?? null;
  const machineSummary =
    firstMachine === null
      ? null
      : group.machines.length > 1
        ? gt({
            context: "machine list summary on a repository header, e.g. mbp-m3 +1",
          })`${{ machine: firstMachine }} +${{ count: group.machines.length - 1 }}`
        : firstMachine;
  const newest = group.items[0];
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="mt-1.5 flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-xl bg-foreground/[0.045] px-2 py-1.5 text-left transition-colors hover:bg-foreground/[0.08] dark:bg-white/[0.055] dark:hover:bg-white/[0.09]"
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
          expanded && "rotate-90",
        )}
      />
      {group.project !== null ? (
        <span className={cn("inline-flex shrink-0", dimmed && "opacity-60")}>
          <ProjectFavicon
            project={group.project}
            fallbackProjects={group.fallbackProjects}
            className="size-3.5"
          />
        </span>
      ) : (
        <FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span
          className={cn(
            "truncate text-xs",
            dimmed ? "font-medium text-muted-foreground" : "font-semibold text-foreground",
          )}
        >
          {repoLabel}
        </span>
        {machineSummary === null ? null : (
          <span className="shrink-0 text-3xs text-muted-foreground">{machineSummary}</span>
        )}
      </span>
      <span className="w-5 shrink-0 text-right text-3xs text-muted-foreground tabular-nums">
        {group.items.length}
      </span>
      <span className="flex w-11 shrink-0 justify-end">
        {newest === undefined ? null : <AgentTime agent={newest} />}
      </span>
    </button>
  );
}

function resolveThreadStatusBadge(
  gt: ReturnType<typeof useGT>,
  agent: ReturnType<typeof botThreadAgent>,
  unread: boolean,
): AgentStatusBadge {
  switch (agent.status) {
    case "approval":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Approval`,
        containerClassName: "bg-warning/20",
        textClassName: "text-warning-foreground",
      };
    case "input":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Input`,
        containerClassName: "bg-warning/20",
        textClassName: "text-warning-foreground",
      };
    case "action":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Needs you`,
        containerClassName: "bg-warning/20",
        textClassName: "text-warning-foreground",
      };
    case "request":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Request`,
        containerClassName: "bg-warning/20",
        textClassName: "text-warning-foreground",
      };
    case "limited":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Limited`,
        containerClassName: "bg-warning/20",
        textClassName: "text-warning-foreground",
      };
    case "failed":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Failed`,
        containerClassName: "bg-destructive/18",
        textClassName: "text-destructive-foreground",
      };
    case "preparing":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Starting`,
        containerClassName: "bg-info/15",
        textClassName: "text-info-foreground",
      };
    case "working":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Running`,
        containerClassName: "bg-info/15",
        textClassName: "text-info-foreground",
      };
    case "waiting":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Waiting`,
        containerClassName: "bg-foreground/[0.07] dark:bg-white/[0.08]",
        textClassName: "text-muted-foreground",
      };
    case "connecting":
    case "reconnecting":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Connecting`,
        containerClassName: "bg-foreground/[0.07] dark:bg-white/[0.08]",
        textClassName: "text-muted-foreground",
      };
    case "offline":
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Offline`,
        containerClassName: "bg-foreground/[0.07] dark:bg-white/[0.08]",
        textClassName: "text-muted-foreground",
      };
    case "ready":
      if (agent.group === "mergeWaiting") {
        return {
          label: gt({ context: "compact status pill on a coding tree row" })`Merge`,
          containerClassName: "bg-info/15",
          textClassName: "text-info-foreground",
        };
      }
      return {
        label: gt({ context: "compact status pill on a coding tree row" })`Done`,
        containerClassName: "bg-foreground/[0.07] dark:bg-white/[0.08]",
        textClassName: unread ? "text-success-foreground" : "text-muted-foreground",
      };
  }
}

/** One agent, a launched thread or a delegated task alike, drawn as a right-angle tree child. */
function AgentTreeRow({
  statusBadge,
  dimmed = false,
  isLast,
  title,
  meta,
  time,
  badge,
  failure,
  hint,
  onOpen,
}: {
  readonly statusBadge: AgentStatusBadge;
  readonly dimmed?: boolean;
  readonly isLast: boolean;
  readonly title: string;
  readonly meta: ReadonlyArray<string | null>;
  readonly time: ReactNode;
  readonly badge?: string;
  readonly failure?: { readonly reason: string; readonly className: string } | null;
  readonly hint: string;
  readonly onOpen: (() => void) | null;
}) {
  const metaText = meta.filter((part) => part !== null && part.length > 0).join(" · ");
  const inner = (
    <>
      <div className="flex min-h-4.5 items-center gap-1.5">
        <span
          className={cn(
            "inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-3xs leading-none font-semibold",
            statusBadge.containerClassName,
            statusBadge.textClassName,
          )}
        >
          {statusBadge.label}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs",
            dimmed ? "text-muted-foreground" : "font-medium text-foreground",
          )}
        >
          {title}
        </span>
        {badge === undefined ? null : (
          <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">{badge}</span>
        )}
        {onOpen === null ? null : (
          <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />
        )}
      </div>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-3xs text-muted-foreground">{metaText}</span>
        {time}
      </div>
      {failure ? (
        <span className={cn("truncate text-3xs", failure.className)}>{failure.reason}</span>
      ) : null}
    </>
  );

  return (
    <div className="relative pl-5">
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute top-0 left-2.5 w-px bg-border/70",
          isLast ? "h-4.5" : "bottom-0",
        )}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute top-4.5 left-2.5 h-px w-2 bg-border/70"
      />
      {onOpen === null ? (
        <div aria-label={hint} className="flex flex-col gap-0.5 rounded-lg px-1.5 py-1.5">
          {inner}
        </div>
      ) : (
        <button
          type="button"
          aria-description={hint}
          onClick={onOpen}
          className="flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-foreground/[0.05] dark:hover:bg-white/[0.06]"
        >
          {inner}
        </button>
      )}
    </div>
  );
}

function ThreadAgentRow({
  shell,
  machine,
  showMachine,
  isLast,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly machine: string | null;
  readonly showMachine: boolean;
  readonly isLast: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const pullRequest = resolveThreadCurrentPullRequestLink(shell.pullRequests);
  const agent = botThreadAgent(shell);
  const unread = hasUnseenCompletion(shell);
  return (
    <AgentTreeRow
      statusBadge={resolveThreadStatusBadge(gt, agent, unread)}
      dimmed={agent.group === "finished"}
      isLast={isLast}
      title={shell.title}
      meta={[
        showMachine ? machine : null,
        formatFloatingBotModelName(shell.modelSelection.model),
        shell.branch,
      ]}
      time={
        agent.group === "running" ? (
          <FloatingBotElapsedDuration startedAt={resolveThreadWorkingStartedAt(shell)} />
        ) : (
          <CompactRelativeTime timestamp={shell.latestRun?.completedAt ?? shell.updatedAt} />
        )
      }
      failure={
        agent.failure === null
          ? null
          : {
              reason: agent.failure,
              className:
                agent.status === "limited"
                  ? "text-warning-foreground"
                  : "text-destructive-foreground",
            }
      }
      {...(pullRequest === null ? {} : { badge: `#${pullRequest.number}` })}
      hint={gt`Opens this agent's thread`}
      onOpen={() =>
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(shell.environmentId, shell.id)),
        })
      }
    />
  );
}

function TaskAgentRow({
  row,
  machine,
  workingStartedAt,
  showMachine,
  isLast,
  sourceBotRef,
}: {
  readonly row: ThreadSubagentOverviewRow;
  readonly machine: string | null;
  readonly workingStartedAt: string | null;
  readonly showMachine: boolean;
  readonly isLast: boolean;
  readonly sourceBotRef: ScopedThreadRef;
}) {
  const { subagent, childShell } = row;
  const gt = useGT();
  const router = useRouter();
  const request = childShell === null ? null : subagentRequest(childShell);
  const title = childShell?.title.trim() || subagent?.title?.trim() || gt`Subagent`;
  const linkedOpener = useLinkedThreadOpener(sourceBotRef, subagent?.remoteChild, title);

  const openTarget =
    linkedOpener !== null
      ? () => linkedOpener.open("primary")
      : row.childThreadId !== null
        ? () =>
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(sourceBotRef.environmentId, row.childThreadId!),
              ),
            })
        : null;

  const statusBadge: AgentStatusBadge =
    request !== null
      ? {
          label:
            request === "approval"
              ? gt({ context: "compact status pill on a coding tree row" })`Approval`
              : gt({ context: "compact status pill on a coding tree row" })`Input`,
          containerClassName: "bg-warning/20",
          textClassName: "text-warning-foreground",
        }
      : row.active
        ? {
            label: gt({ context: "compact status pill on a coding tree row" })`Running`,
            containerClassName: "bg-info/15",
            textClassName: "text-info-foreground",
          }
        : row.status === "failed"
          ? {
              label: gt({ context: "compact status pill on a coding tree row" })`Failed`,
              containerClassName: "bg-destructive/18",
              textClassName: "text-destructive-foreground",
            }
          : {
              label: gt({ context: "compact status pill on a coding tree row" })`Done`,
              containerClassName: "bg-foreground/[0.07] dark:bg-white/[0.08]",
              textClassName: "text-muted-foreground",
            };

  const elapsedInput = toSubagentElapsedInput(row);
  return (
    <AgentTreeRow
      statusBadge={statusBadge}
      dimmed={!row.active && request === null && row.status !== "failed"}
      isLast={isLast}
      title={title}
      meta={[
        showMachine ? (subagent?.remoteChild?.label ?? machine) : null,
        formatFloatingBotModelName(
          subagent?.executedModel ?? subagent?.model ?? childShell?.modelSelection.model,
        ),
      ]}
      time={
        row.active ? (
          elapsedInput.startedAt !== null ? (
            <span className="shrink-0 text-3xs text-muted-foreground tabular-nums">
              <AgentElapsed agent={elapsedInput} compact />
            </span>
          ) : (
            <FloatingBotElapsedDuration startedAt={workingStartedAt} />
          )
        ) : (
          <CompactRelativeTime timestamp={isoOf(row.completedAt ?? row.updatedAt)} />
        )
      }
      hint={
        openTarget === null
          ? gt`Provider-managed agent`
          : linkedOpener?.mode === "linked" && subagent?.remoteChild !== undefined
            ? gt`Opens a read-only view of this agent's thread on ${{ label: subagent.remoteChild.label }}`
            : gt`Opens this agent's thread`
      }
      onOpen={openTarget}
    />
  );
}

function SyncedAgentRow({
  agent,
  machine,
  showMachine,
  isLast,
}: {
  readonly agent: BotSyncedCodingAgent;
  readonly machine: string | null;
  readonly showMachine: boolean;
  readonly isLast: boolean;
}) {
  const gt = useGT();
  return (
    <AgentTreeRow
      statusBadge={{
        label: gt({ context: "compact status pill on a coding tree row" })`Offline`,
        containerClassName: "bg-foreground/[0.07] dark:bg-white/[0.08]",
        textClassName: "text-muted-foreground",
      }}
      dimmed={agent.group === "finished" || agent.group === "settled"}
      isLast={isLast}
      title={agent.title}
      meta={[showMachine ? machine : null, formatFloatingBotModelName(agent.model)]}
      time={<CompactRelativeTime timestamp={agent.activityAt} />}
      {...(agent.pullRequest === null ? {} : { badge: `#${agent.pullRequest.number}` })}
      hint={gt`This machine is offline`}
      onOpen={null}
    />
  );
}

function SettledAgentRow({
  title,
  machine,
  settledAt,
  hint,
  onOpen,
}: {
  readonly title: string;
  readonly machine: string | null;
  readonly settledAt: string | null;
  readonly hint: string;
  readonly onOpen: (() => void) | null;
}) {
  const content = (
    <>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{title}</span>
      {machine === null ? null : (
        <span className="max-w-22 shrink-0 truncate text-3xs text-muted-foreground/80">
          {machine}
        </span>
      )}
      <CompactRelativeTime timestamp={settledAt} />
    </>
  );
  if (onOpen === null) {
    return (
      <div
        aria-description={hint}
        className="flex min-h-8 items-center gap-2 rounded-lg px-1.5 py-1"
      >
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-description={hint}
      onClick={onOpen}
      className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-foreground/[0.05] dark:hover:bg-white/[0.06]"
    >
      {content}
    </button>
  );
}

function SettledThreadAgentRow({
  shell,
  machine,
  settledAt,
}: {
  readonly shell: EnvironmentThreadShell;
  readonly machine: string | null;
  readonly settledAt: string | null;
}) {
  const gt = useGT();
  const router = useRouter();
  return (
    <SettledAgentRow
      title={shell.title}
      machine={machine}
      settledAt={settledAt}
      hint={gt`Opens this agent's thread`}
      onOpen={() =>
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(shell.environmentId, shell.id)),
        })
      }
    />
  );
}

function SettledTaskAgentRow({
  row,
  remoteTitle,
  machine,
  settledAt,
  sourceBotRef,
}: {
  readonly row: ThreadSubagentOverviewRow;
  readonly remoteTitle: string | null;
  readonly machine: string | null;
  readonly settledAt: string | null;
  readonly sourceBotRef: ScopedThreadRef;
}) {
  const { subagent, childShell } = row;
  const gt = useGT();
  const router = useRouter();
  const title =
    childShell?.title.trim() || remoteTitle?.trim() || subagent?.title?.trim() || gt`Subagent`;
  const linkedOpener = useLinkedThreadOpener(sourceBotRef, subagent?.remoteChild, title);
  const openTarget =
    linkedOpener !== null
      ? () => linkedOpener.open("primary")
      : row.childThreadId !== null
        ? () =>
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                scopeThreadRef(sourceBotRef.environmentId, row.childThreadId!),
              ),
            })
        : null;
  return (
    <SettledAgentRow
      title={title}
      machine={machine}
      settledAt={settledAt}
      hint={
        openTarget === null
          ? gt`Provider-managed agent`
          : linkedOpener?.mode === "linked" && subagent?.remoteChild !== undefined
            ? gt`Opens a read-only view of this agent's thread on ${{ label: subagent.remoteChild.label }}`
            : gt`Opens this agent's thread`
      }
      onOpen={openTarget}
    />
  );
}

function SettledSyncedAgentRow({
  agent,
  machine,
  settledAt,
}: {
  readonly agent: BotSyncedCodingAgent;
  readonly machine: string | null;
  readonly settledAt: string | null;
}) {
  const gt = useGT();
  const offlineLabel = gt({ context: "machine status when disconnected" })`Offline`;
  const machineLabel = machine === null ? offlineLabel : `${machine} · ${offlineLabel}`;
  return (
    <SettledAgentRow
      title={agent.title}
      machine={machineLabel}
      settledAt={settledAt}
      hint={gt`This machine is offline`}
      onOpen={null}
    />
  );
}
