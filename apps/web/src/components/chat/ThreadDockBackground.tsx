import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  commandDisplayText,
  commandProgramName,
} from "@t3tools/client-runtime/work-log/command-label";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, useGT } from "gt-react";
import { TerminalIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { SubagentProviderIcon } from "./SubagentProviderIcon";
import { deriveWaitingSubagents, type WaitingSubagent } from "./WaitingSubagents";
import { WatchedPullRequests } from "./WatchedPullRequests";

const NAMED_SUBAGENTS = 2;
const MAX_NAMES_LENGTH = 48;
const MAX_ROWS = 4;

/** What an ended turn left running, and the subagents of a live one. */
export interface ThreadBackgroundWork {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly runIsLive: boolean;
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => void;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

interface BackgroundCommand {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> | undefined;
  readonly startedAt: string | null;
  readonly threadId: ThreadId;
}

export interface ThreadBackgroundView {
  readonly agents: ReadonlyArray<WaitingSubagent>;
  readonly commands: ReadonlyArray<BackgroundCommand>;
  readonly watches: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** Only the user can finish it, such as a sign-in. */
  readonly forUser: boolean;
  /** The agent resumes once it is done; a dev server just runs. */
  readonly waiting: boolean;
  /** Names the work without its verb, or null for a mix that `title` sums up. */
  readonly name: string | null;
  readonly title: string;
  readonly startedAt: string | null;
}

const SETUP_STEP =
  /^(?:cd|sleep|export|source|\.|set)\s+(?:"[^"]*"|'[^']*'|[^;&|"'])*(?:&&|;|\n)\s*(?=\S)/u;

/** Drops the `cd <folder> && sleep 5;` agents start commands with, which hides the command itself. */
function withoutSetup(command: string) {
  let rest = command;
  while (SETUP_STEP.test(rest)) rest = rest.replace(SETUP_STEP, "");
  return rest;
}

/** `pnpm run checks --all` as "pnpm checks": the runner alone says little. */
function scriptName(command: string) {
  const [, runner, script] =
    /^(pnpm|npm|yarn|bun|vp|cargo|make)\s+(?:run\s+)?([a-z][\w:-]*)/u.exec(command) ?? [];
  return script === undefined ? null : `${runner} ${script}`;
}

export function threadBackgroundView(
  work: Pick<
    ThreadBackgroundWork,
    "environmentId" | "threadId" | "tasks" | "turnItems" | "runIsLive"
  >,
  resolve: MessageResolver,
  windowsHost = false,
): ThreadBackgroundView | null {
  const { agents, tasks: subagentTasks } = deriveWaitingSubagents(
    work.environmentId,
    work.tasks,
    work.turnItems,
    work.runIsLive,
  );
  const others = work.tasks.filter((task) => task.kind !== "subagent");
  const all = [...subagentTasks, ...others];
  if (all.length === 0) return null;
  const watches = others.filter(isPullRequestWatchTask);
  const commands = others
    .filter((task) => !isPullRequestWatchTask(task))
    .map((task): BackgroundCommand => {
      const key = task.nativeItemId ?? task.taskId;
      const item = work.turnItems.findLast((candidate) =>
        task.itemId === undefined
          ? candidate.id === key || candidate.nativeItemRef?.nativeId === key
          : candidate.id === task.itemId,
      );
      const shell = item?.type === "command_execution" ? item : undefined;
      const command = commandDisplayText(task.command ?? shell?.input ?? "").trim();
      const description = task.description?.trim() ?? "";
      const described = description !== "" && commandDisplayText(description).trim() !== command;
      return {
        id: task.taskId,
        name: described
          ? description
          : (scriptName(withoutSetup(command)) ??
            commandProgramName(withoutSetup(command), windowsHost) ??
            ""),
        command: command || description,
        item: shell as BackgroundCommand["item"],
        startedAt: item?.startedAt ? DateTime.formatIso(item.startedAt) : null,
        threadId: task.sourceThreadId ?? item?.threadId ?? work.threadId,
      };
    });
  const forUserTasks = all.filter((task) => task.needsUserAction === true);
  const forUser = forUserTasks.length > 0;
  const presentation = presentPendingBackgroundWork(all, resolve)!;
  const only = all.length === 1 ? commands[0] : undefined;
  const starts = [
    ...agents.flatMap((agent) => agent.startedAt ?? []),
    ...commands.flatMap((command) => command.startedAt ?? []),
  ].toSorted();
  const waiting = backgroundWorkHoldsCompletion(all);
  return {
    agents,
    commands,
    watches,
    forUser,
    waiting,
    name: forUser
      ? (commands.find((command) => command.id === forUserTasks[0]!.taskId)?.name ?? null) || null
      : only
        ? only.name || resolve(msg("a command"))
        : null,
    title:
      all.length === 1 && watches.length === 1
        ? // It already reads "Watching pull request #2".
          presentation.items[0]!.label
        : presentation.title,
    startedAt: starts[0] ?? null,
  };
}

/** What the pill says while the agent waits: the subagents by name, else the command. */
export function ThreadBackgroundLabel({
  view,
  open,
}: {
  view: ThreadBackgroundView;
  /** Opened, the rows above name the subagents. */
  open: boolean;
}): ReactNode {
  const gt = useGT();
  const { agents, commands, watches, forUser, waiting, name, title } = view;
  if (forUser) {
    return name === null ? gt`Waiting on you` : gt`Waiting on you: ${{ name }}`;
  }
  if (agents.length > 0 && commands.length === 0 && watches.length === 0) {
    const named =
      !open &&
      agents.length <= NAMED_SUBAGENTS &&
      agents.every((agent) => agent.name !== "") &&
      agents.reduce((length, agent) => length + agent.name.length, 0) <= MAX_NAMES_LENGTH;
    if (!named) {
      const count = agents.length;
      return gt`Waiting on ${plural(
        { count },
        { one: part`${{ count }} subagent`, other: part`${{ count }} subagents` },
      )}`;
    }
    return (
      // Its own element, so the names fade in when the pill closes instead of snapping in.
      <span data-activity="step">
        {gt({ context: "followed by the names of subagents at work" })`Waiting on`}{" "}
        {agents.map((agent, index) => (
          <Fragment key={agent.id}>
            {index === 0 ? null : ` ${gt`and`} `}
            <span className="inline-flex align-[-0.15em]">
              <SubagentProviderIcon
                environmentId={agent.environmentId}
                providerInstanceId={agent.providerInstanceId}
                className="size-3!"
              />
            </span>{" "}
            {agent.name}
          </Fragment>
        ))}
      </span>
    );
  }
  if (name === null) return title;
  return waiting ? gt`Waiting on ${{ name }}` : gt`Running ${{ name }}`;
}

function WaitingSubagentRow({
  agent,
  onOpenThread,
}: {
  agent: WaitingSubagent;
  onOpenThread: ThreadBackgroundWork["onOpenThread"];
}) {
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const { threadId } = agent;
  const name = agent.name || gt`Subagent`;
  return (
    <button
      type="button"
      data-activity="row"
      disabled={threadId === null}
      aria-label={gt`Open subagent: ${{ title: agent.title || name }}`}
      {...(threadId === null
        ? {}
        : trigger((intent) => onOpenThread(threadId, agent.environmentId, intent), {
            reference: { environmentId: agent.environmentId, threadId, title: agent.title || name },
          }))}
    >
      <SubagentProviderIcon
        environmentId={agent.environmentId}
        providerInstanceId={agent.providerInstanceId}
        className="size-3.5!"
      />
      <span className="truncate">{name}</span>
      <span className="ms-auto shrink-0 text-2xs text-muted-foreground">
        <AgentElapsed
          environmentId={agent.environmentId}
          agent={{ status: "running", startedAt: agent.startedAt, completedAt: null }}
        />
      </span>
    </button>
  );
}

/** The opened pill's rows for work outside the current step: commands, watches and subagents. */
export function ThreadBackgroundRows({
  work,
  view,
  showAgents,
  onAgents,
}: {
  work: ThreadBackgroundWork;
  view: ThreadBackgroundView;
  /** A live run lists its subagents itself, with the finished ones. */
  showAgents: boolean;
  onAgents: () => void;
}) {
  const gt = useGT();
  const streamsOutput = useCommandOutputStreaming(work.environmentId);
  const agents = showAgents ? view.agents : [];
  const shown = agents.slice(0, agents.length > MAX_ROWS ? MAX_ROWS - 1 : MAX_ROWS);
  return (
    <>
      {view.commands.map(({ id, command, item, startedAt, threadId }) => (
        <Fragment key={id}>
          <div data-activity="command">
            <TerminalIcon aria-hidden />
            <SharedTooltipTrigger
              render={
                <code dir="ltr" className="truncate">
                  {command}
                </code>
              }
              label={
                <code className="line-clamp-6 whitespace-pre-wrap wrap-anywhere">{command}</code>
              }
            />
            {startedAt !== null && view.commands.length + view.agents.length > 1 ? (
              <span className="ms-auto shrink-0 text-2xs">
                <AgentElapsed
                  environmentId={work.environmentId}
                  agent={{ status: "running", startedAt, completedAt: null }}
                />
              </span>
            ) : null}
          </div>
          {streamsOutput && item?.status === "running" ? (
            <div className="px-1 pb-1 text-xs empty:hidden">
              <CommandOutputPanel
                environmentId={work.environmentId}
                threadId={threadId}
                itemId={item.id}
                resizable="compact"
              />
            </div>
          ) : null}
        </Fragment>
      ))}
      {shown.map((agent) => (
        <WaitingSubagentRow key={agent.id} agent={agent} onOpenThread={work.onOpenThread} />
      ))}
      {agents.length > shown.length ? (
        <button
          type="button"
          data-activity="row"
          className="text-muted-foreground"
          onClick={onAgents}
        >
          {gt`View all ${{ count: agents.length }} agents`}
        </button>
      ) : null}
      {view.watches.length > 0 ? (
        <WatchedPullRequests
          threadRef={scopeThreadRef(work.environmentId, work.threadId)}
          tasks={view.watches}
        />
      ) : null}
    </>
  );
}
