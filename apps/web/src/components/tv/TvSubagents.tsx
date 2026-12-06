import { Link } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  ProviderDriverKind,
  type OrchestrationV2Subagent,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { msg, useGT, useMessages, plural, part } from "gt-react";
import { CheckIcon, CircleIcon, CircleXIcon, OctagonPauseIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { useEnvironmentProviders } from "~/state/environments";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { TV_ACTION } from "./TvControls";
import { isAwaitingInput, isOwnRunActive } from "./tvMissionActivity";

const STATUS = {
  running: {
    label: msg({ context: "TV subagent status" })`Running`,
    icon: CircleIcon,
    tone: "border-(--silk-cyan)/45 bg-(--silk-cyan)/12 text-(--silk-cyan)",
    indicator: "fill-current drop-shadow-[0_0_5px_currentColor]",
  },
  input: {
    label: msg({ context: "TV subagent status" })`Needs input`,
    icon: CircleIcon,
    tone: "border-(--silk-amber)/45 bg-(--silk-amber)/12 text-(--silk-amber)",
    indicator: "fill-current drop-shadow-[0_0_5px_currentColor]",
  },
  done: {
    label: msg({ context: "TV subagent status" })`Done`,
    icon: CheckIcon,
    tone: "border-(--silk-green)/30 bg-(--silk-green)/8 text-(--silk-green)",
    indicator: "",
  },
  failed: {
    label: msg({ context: "TV subagent status" })`Failed`,
    icon: CircleXIcon,
    tone: "border-(--silk-rose)/30 bg-(--silk-rose)/10 text-(--silk-rose)",
    indicator: "",
  },
  stopped: {
    label: msg({ context: "TV subagent status" })`Stopped`,
    icon: OctagonPauseIcon,
    tone: "border-(--silk-rose)/30 bg-(--silk-rose)/10 text-(--silk-rose)",
    indicator: "",
  },
  idle: {
    label: msg({ context: "thread status" })`Idle`,
    icon: CircleIcon,
    tone: "border-(--silk-soft-edge) text-tv-muted",
    indicator: "",
  },
};

function subagentStatus(
  shell: EnvironmentThreadShell | undefined,
  task: OrchestrationV2Subagent | undefined,
): keyof typeof STATUS {
  if (shell && (isAwaitingInput(shell) || shell.pendingSubagentRequest != null)) return "input";
  if (
    shell &&
    (isOwnRunActive(shell) || backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks))
  )
    return "running";
  const status =
    task && task.status !== "idle"
      ? task.status
      : (shell?.latestRun?.status ?? shell?.source.status);
  switch (status) {
    case "waiting":
      return "input";
    case "pending":
    case "queued":
    case "preparing":
    case "starting":
    case "running":
      return "running";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return "stopped";
    case "completed":
      return "done";
    default:
      return shell?.settledOverride === "settled" ? "done" : "idle";
  }
}

export function collectTvSubagentRows(
  thread: ScopedThreadRef,
  shells: readonly EnvironmentThreadShell[],
  tasks: readonly OrchestrationV2Subagent[],
) {
  const children = new Map<
    string,
    {
      ref: ScopedThreadRef;
      shell?: EnvironmentThreadShell;
      task?: OrchestrationV2Subagent;
    }
  >();
  for (const shell of shells) {
    if (shell.deletedAt) continue;
    const ref = scopeThreadRef(shell.environmentId, shell.id);
    children.set(scopedThreadKey(ref), { ref, shell });
  }
  // Settled child shells may be omitted from the live sidebar snapshot.
  for (const task of tasks) {
    const id = task.remoteChild?.threadId ?? task.childThreadId;
    if (!id) continue;
    const ref = scopeThreadRef(task.remoteChild?.environmentId ?? thread.environmentId, id);
    const key = scopedThreadKey(ref);
    const entry = children.get(key);
    if (
      !entry?.task ||
      DateTime.toEpochMillis(task.updatedAt) > DateTime.toEpochMillis(entry.task.updatedAt)
    ) {
      children.set(key, { ref, ...entry, task });
    }
  }
  return [...children.values()].map((child) => ({
    ...child,
    state: subagentStatus(child.shell, child.task),
    title: child.shell?.title ?? child.task?.title ?? child.ref.threadId,
  }));
}

export type TvSubagentRow = ReturnType<typeof collectTvSubagentRows>[number];

export function TvSubagentBrand({
  row,
  providers,
}: {
  row: TvSubagentRow;
  providers: readonly ServerProvider[] | undefined;
}) {
  const instance = row.shell?.providerInstanceId ?? row.task?.providerInstanceId;
  const provider = providers?.find((entry) => entry.instanceId === instance);
  const name = provider?.displayName ?? provider?.driver ?? row.task?.driver ?? instance ?? "";
  return (
    <span role="img" aria-label={name} className="flex shrink-0">
      <ProviderInstanceIcon
        driverKind={provider?.driver ?? row.task?.driver ?? ProviderDriverKind.make(name)}
        displayName={name}
        accentColor={provider?.accentColor}
        acpRegistryIconUrl={provider?.iconUrl}
        iconClassName="size-6"
      />
    </span>
  );
}

export function TvSubagentBadge({ state }: { state: TvSubagentRow["state"] }) {
  const messages = useMessages();
  const { label, icon: Icon, tone, indicator } = STATUS[state];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-tv-small font-bold",
        tone,
      )}
    >
      <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", indicator)} />
      {messages(label)}
    </span>
  );
}

export function TvSubagents({
  thread,
  shells,
  tasks,
}: {
  thread: ScopedThreadRef;
  shells: readonly EnvironmentThreadShell[];
  tasks: readonly OrchestrationV2Subagent[];
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders();
  const rows = collectTvSubagentRows(thread, shells, tasks);
  const running = rows.filter((row) => row.state === "running").length;
  return (
    <details>
      <summary className="min-h-12 cursor-pointer py-2.5">
        {running > 0 ? (
          <span className="rounded-full bg-(--silk-cyan)/12 px-2 py-0.5 font-semibold text-(--silk-cyan)">
            {gt`${{ running }} active · ${{ total: rows.length }} total`}
          </span>
        ) : (
          gt`${plural(
            { count: rows.length },
            {
              one: part`${{ count: rows.length }} subagent`,
              other: part`${{ count: rows.length }} subagents`,
            },
          )}`
        )}
      </summary>
      <div className="grid gap-2">
        {rows.map((row) => {
          const { ref, state } = row;
          return (
            <Link
              key={scopedThreadKey(ref)}
              to="/tv/$environmentId/$threadId"
              params={ref}
              className={cn(
                TV_ACTION,
                "w-full flex-col items-start gap-1.5 px-2.5 py-2.5 text-start",
                state === "running" &&
                  "border-(--silk-selection-edge-strong) bg-(--silk-surface-selected)",
              )}
            >
              <span className="flex w-full min-w-0 items-start gap-2.5">
                <TvSubagentBrand row={row} providers={providers.get(ref.environmentId)} />
                <span className="min-w-0 wrap-anywhere" dir="auto">
                  {row.title}
                </span>
              </span>
              <TvSubagentBadge state={state} />
            </Link>
          );
        })}
      </div>
    </details>
  );
}
