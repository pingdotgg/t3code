import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderSession,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  sideThreadOpenIntentOf,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import {
  compactBackgroundWorkLabels,
  presentPendingBackgroundWork,
  presentProviderGoal,
  providerGoalControls,
  type RunStopPresentation,
} from "@t3tools/client-runtime/state/thread-execution";
import { childThreadInputsTitle } from "@t3tools/client-runtime/state/threads";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";
import * as DateTime from "effect/DateTime";
import { msg, T, Var, mSource } from "gt-react";
import {
  CircleDashedIcon,
  CircleStopIcon,
  GitBranchIcon,
  MessageCircleIcon,
  ShieldQuestionIcon,
  TargetIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { tickTextContent } from "~/lib/tickTextContent";
import { isMacPlatform } from "~/lib/utils";
import { isSensitiveBranchName } from "~/privacy/privacyMode";
import { BackgroundWorkDetailsPanel, BackgroundWorkDetailsTrigger } from "./BackgroundWorkDetails";
import { UserExclamationIcon } from "../UserExclamationIcon";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ThreadNowItem } from "./ThreadNow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function extensionStatusBannerItem(
  statuses: NonNullable<OrchestrationV2ProviderSession["extensionStatuses"]>,
): ComposerBannerStackItem | null {
  if (statuses.length === 0) return null;
  return {
    id: "pi-extension-status",
    variant: "default",
    icon: <span>▸</span>,
    title: <output>{`Pi · ${statuses.map((status) => status.text).join(" · ")}`}</output>,
  };
}

/** Subagents and side chats waiting on the user, unless the parent is itself waiting on them. */
export function childInputNowItem(
  input: {
    readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
    readonly parentAwaitingUser: boolean;
    // A task delegated to a linked environment lives there, not where the parent runs.
    readonly onOpenThread: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
      intent?: SideThreadOpenIntent,
    ) => void;
  },
  resolve: MessageResolver = mSource,
  t: UiTranslator = translateUi.bind(null, "en"),
): (ThreadNowItem & { readonly waitingLabel: string }) | null {
  const { childThreadInputs, onOpenThread } = input;
  const first = childThreadInputs[0];
  if (!first || input.parentAwaitingUser) return null;
  return {
    id: `child-input:${first.id}`,
    // The only line at the end of the timeline that needs you gets the info color.
    icon: first.hasPendingApprovals ? (
      <ShieldQuestionIcon className="text-info-foreground" />
    ) : (
      <MessageCircleIcon className="text-info-foreground" />
    ),
    title: childThreadInputsTitle(childThreadInputs, t),
    waitingLabel: childThreadInputs.every((child) => child.lineage.sideChat === true)
      ? resolve(msg("Side chat waiting"))
      : resolve(msg("Subagent waiting")),
    description: childThreadInputs.map((child, index) => (
      <Fragment key={child.id}>
        {index > 0 ? " " : null}
        <span className="whitespace-nowrap">
          <InlineButton
            tone="muted"
            onClick={(event) =>
              onOpenThread(
                child.id,
                child.environmentId,
                sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
              )
            }
          >
            <span data-privacy="title">{child.title}</span>
          </InlineButton>
          {index < childThreadInputs.length - 1 ? "," : null}
        </span>
      </Fragment>
    )),
    actions: (
      <InlineButton
        onClick={(event) =>
          onOpenThread(
            first.id,
            first.environmentId,
            sideThreadOpenIntentOf(event, isMacPlatform(navigator.platform)),
          )
        }
      >
        {first.hasPendingApprovals ? resolve(msg("Open approval")) : resolve(msg("Open question"))}
      </InlineButton>
    ),
  };
}

/** The thread's goal, for the end of the timeline. */
export function goalNowItem(
  input: {
    readonly threadId: ThreadId;
    readonly goal: OrchestrationV2ProviderGoal;
    /** The driver of the thread's provider; it decides which controls the server accepts. */
    readonly driver: ProviderDriverKind | null;
    readonly isWorking: boolean;
    readonly onSendCommand: (text: string, failureMessage: string) => Promise<void>;
  },
  resolve: MessageResolver = mSource,
): ThreadNowItem {
  const { isWorking, onSendCommand } = input;
  const presentation = presentProviderGoal(input.goal, isWorking, resolve);
  const controls = providerGoalControls({
    goal: input.goal,
    driver: input.driver,
    busy: isWorking,
  });
  return {
    id: `goal:${input.threadId}`,
    icon: <TargetIcon />,
    title: (
      <Popover>
        <PopoverTrigger openOnHover render={<InlineButton />}>
          {presentation.title}
          {presentation.usage === null ? null : ` · ${presentation.usage}`}
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          width="md"
          padding="compact"
          aria-label={resolve(msg("Goal objective"))}
        >
          <p data-privacy="message" className="whitespace-pre-wrap wrap-anywhere text-sm">
            {presentation.objective}
          </p>
        </PopoverPopup>
      </Popover>
    ),
    description: <span data-privacy="message">{presentation.objective}</span>,
    actions: controls.canClear ? (
      <>
        {controls.canResume ? (
          <>
            <InlineButton
              onClick={() =>
                void onSendCommand("/goal resume", resolve(msg("Failed to resume goal.")))
              }
            >
              {resolve(msg("Resume"))}
            </InlineButton>
            <span aria-hidden>·</span>
          </>
        ) : null}
        <InlineButton
          tone="muted"
          onClick={() => void onSendCommand("/goal clear", resolve(msg("Failed to clear goal.")))}
        >
          {resolve(msg("Clear"))}
        </InlineButton>
      </>
    ) : undefined,
  };
}

/** A Stop the provider has not finished; Force stop once it stops answering. */
export function runStopNowItem(
  input: {
    readonly resolve?: MessageResolver;
    readonly threadId: ThreadId;
    readonly stop: RunStopPresentation;
    readonly canForceStop: boolean;
    readonly forceStopping: boolean;
    readonly onForceStop: () => void;
  },
  t: UiTranslator = translateUi.bind(null, "en"),
  resolve: MessageResolver = input.resolve ?? mSource,
): ThreadNowItem {
  const unresponsive = input.stop.state === "unresponsive";
  const requestedAtMs = Date.parse(input.stop.requestedAt);
  return {
    id: `run-stop:${input.threadId}`,
    icon: unresponsive ? (
      <TriangleAlertIcon className="text-warning-foreground" />
    ) : (
      <CircleStopIcon />
    ),
    title: t(unresponsive ? "Agent not responding to Stop" : "Stopping"),
    description: unresponsive
      ? t("It may be short on memory. Force stop kills its processes.")
      : undefined,
    actions: (
      <>
        <span
          ref={tickTextContent(
            (nowMs) => formatDuration(Math.max(1_000, nowMs - requestedAtMs), resolve),
            true,
          )}
          className="tabular-nums"
        />
        {unresponsive && input.canForceStop ? (
          <InlineButton disabled={input.forceStopping} onClick={input.onForceStop}>
            {t(input.forceStopping ? "Force stopping..." : "Force stop")}
          </InlineButton>
        ) : null}
      </>
    ),
  };
}

/**
 * Background commands and subagents, for the end of the timeline. Work only the user can finish
 * gets its own line, so it never hides among dev servers and watchers.
 */
export function backgroundWorkNowItems(
  input: BackgroundWorkNowInput,
  resolve: MessageResolver = mSource,
  t: UiTranslator = translateUi.bind(null, "en"),
): { readonly userAction: ThreadNowItem | null; readonly background: ThreadNowItem | null } {
  const forUser = input.tasks.filter((task) => task.needsUserAction === true);
  const background = input.tasks.filter((task) => task.needsUserAction !== true);
  return {
    // One Stop interrupts the whole run, so it goes on one line only.
    userAction: backgroundWorkNowItem(
      { ...input, tasks: forUser, showStop: background.length === 0 },
      true,
      resolve,
      t,
    ),
    background: backgroundWorkNowItem(
      { ...input, tasks: background, showStop: true },
      false,
      resolve,
      t,
    ),
  };
}

interface BackgroundWorkNowInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

function backgroundWorkNowItem(
  input: BackgroundWorkNowInput & { readonly showStop: boolean },
  forUser: boolean,
  resolve: MessageResolver,
  t: UiTranslator,
): ThreadNowItem | null {
  const { onOpenThread } = input;
  const presentation = presentPendingBackgroundWork(input.tasks, t);
  if (presentation === null) return null;
  const rows = presentation.items.map((task) => {
    const itemKey =
      input.tasks.find((pending) => pending.taskId === task.taskId)?.nativeItemId ?? task.taskId;
    // Same key derivePendingBackgroundWork gives turn-item tasks; subagent items carry progress.
    const item = input.turnItems.findLast(
      (candidate) => (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey,
    );
    const subagent = item?.type === "subagent" ? item : undefined;
    return {
      task,
      taskId: task.taskId,
      kind: task.kind,
      label:
        item?.type === "command_execution" && commandDisplayText(item.input) === task.label ? (
          <span
            data-privacy="title"
            className="font-mono in-data-[slot=popover-popup]:whitespace-pre-wrap"
          >
            {task.label}
          </span>
        ) : task.label.includes("\n") ? (
          <span data-privacy="title" className="in-data-[slot=popover-popup]:whitespace-pre-wrap">
            {task.label}
          </span>
        ) : (
          <span data-privacy="title">{task.label}</span>
        ),
      activity: subagent?.progress?.replace(/\s+/gu, " ").trim() || null,
      startedAtMs: item?.startedAt ? DateTime.toEpochMillis(item.startedAt) : null,
      updatedAtMs: subagent ? DateTime.toEpochMillis(subagent.updatedAt) : 0,
    };
  });
  const [only] = rows.length === 1 ? rows : [];
  const onlyNamed =
    only !== undefined &&
    presentation.title ===
      t(presentation.waiting ? "Waiting · {label}" : "Running · {label}", {
        label: only.task.label,
      });
  const newest = rows
    .filter((row) => row.activity)
    .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs)[0];
  const isCommand = (row: (typeof rows)[number]) => row.task.kind !== "subagent";
  const startedAtMs = only?.startedAtMs ?? null;
  return {
    id: `${forUser ? "user-action" : "background-work"}:${input.threadId}`,
    icon: forUser ? (
      <UserExclamationIcon className="text-info-foreground" />
    ) : rows.every(isCommand) ? (
      <TerminalIcon />
    ) : (
      <CircleDashedIcon />
    ),
    title: forUser ? (
      <T>Waiting on you</T>
    ) : onlyNamed ? (
      <>
        {presentation.waiting ? (
          <T>
            Waiting · <Var>{only.label}</Var>
          </T>
        ) : (
          <T>
            Running · <Var>{only.label}</Var>
          </T>
        )}
      </>
    ) : (
      presentation.title
    ),
    description: forUser ? (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {row.label}
        </Fragment>
      ))
    ) : only ? (
      only.activity ? (
        <span data-privacy="message">{only.activity}</span>
      ) : null
    ) : newest ? (
      <>
        {newest.label}: <span data-privacy="message">{newest.activity}</span>
      </>
    ) : (
      compactBackgroundWorkLabels(rows, resolve).map((row, index) => (
        <Fragment key={row.taskId}>
          {index > 0 ? ", " : null}
          {typeof row.label === "string" ? (
            <span data-privacy="title">{row.label}</span>
          ) : (
            row.label
          )}
        </Fragment>
      ))
    ),
    actions: (
      <>
        {startedAtMs === null ? null : (
          <span
            ref={tickTextContent(
              (nowMs) => formatDuration(Math.max(1_000, nowMs - startedAtMs), resolve),
              true,
            )}
            className="tabular-nums"
          />
        )}
        <BackgroundWorkDetailsTrigger
          environmentId={input.environmentId}
          threadId={input.threadId}
          tasks={input.tasks}
          turnItems={input.turnItems}
          lineLabel={forUser ? undefined : only?.task.label}
        />
        {input.showStop ? (
          <InlineButton disabled={input.stopDisabled} onClick={() => void input.onStop()}>
            {input.stopping ? resolve(msg("Stopping...")) : resolve(msg("Stop"))}
          </InlineButton>
        ) : null}
      </>
    ),
    details: (
      <BackgroundWorkDetailsPanel
        environmentId={input.environmentId}
        threadId={input.threadId}
        tasks={input.tasks}
        turnItems={input.turnItems}
        onOpenThread={onOpenThread}
        lineLabel={forUser ? undefined : only?.task.label}
      />
    ),
  };
}

/** The local checkout moved off the branch this thread last ran on. */
export function branchMismatchBannerItem(
  input: {
    readonly mismatchKey: string;
    readonly mismatch: { readonly threadBranch: string; readonly currentBranch: string };
    readonly restoreDisabled: boolean;
    readonly restoring: boolean;
    readonly onRestore: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const { mismatch } = input;
  const branchTooltip = (
    <SharedTooltipTrigger
      render={
        <code
          data-privacy={isSensitiveBranchName(mismatch.threadBranch) ? "title" : undefined}
          className="min-w-0 truncate font-medium text-foreground"
        >
          {mismatch.threadBranch}
        </code>
      }
      label={
        <span
          data-privacy={
            isSensitiveBranchName(mismatch.threadBranch) ||
            isSensitiveBranchName(mismatch.currentBranch)
              ? "title"
              : undefined
          }
        >
          {resolve(
            msg`This thread last ran on ${{ branch: mismatch.threadBranch }}. Sending will continue on ${{ currentBranch: mismatch.currentBranch }}.`,
          )}
        </span>
      }
      side="top"
    />
  );
  return {
    id: `branch-mismatch:${input.mismatchKey}`,
    variant: "info",
    icon: <GitBranchIcon />,
    title: (
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0 font-normal text-muted-foreground">
          {resolve(msg("Branch changed from"))}
        </span>
        {branchTooltip}
      </span>
    ),
    actions: (
      <Button size="xs" variant="ghost" disabled={input.restoreDisabled} onClick={input.onRestore}>
        {input.restoring ? resolve(msg("Restoring...")) : resolve(msg("Restore branch"))}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss branch change notice")),
    onDismiss: input.onDismiss,
  };
}
