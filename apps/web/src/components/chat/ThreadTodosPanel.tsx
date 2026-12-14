import { useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  deriveThreadSubagentsOverview,
  type ThreadSubagentsOverview,
} from "@t3tools/client-runtime/state/thread-subagents";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { ThreadId, type OrchestrationV2PlanStep, type ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  CircleIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useQuietThreadProjection,
  useReopenedRemoteTasks,
} from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { threadFamilies } from "~/state/threads";
import { findLatestTaskList } from "~/session-logic";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";

interface Owner {
  readonly key: string;
  readonly id: ThreadId | null;
  readonly title: string;
  readonly revision: string;
}

function todoOwners(
  overview: ThreadSubagentsOverview,
  parent: ThreadId,
  fallback: string,
): Owner[] {
  const owners = new Map<string, Owner>();
  const add = (
    key: string,
    id: ThreadId | null,
    title: string | null | undefined,
    revision: string,
  ) => {
    if (id === parent) return;
    const ownerKey = id === null ? "agent:" + key : "thread:" + id;
    if (!owners.has(ownerKey))
      owners.set(ownerKey, { key: ownerKey, id, title: title?.trim() || fallback, revision });
  };
  for (const row of [
    ...overview.rows,
    ...Array.from(overview.workflowMemberDescendants.values()).flat(),
  ]) {
    const group = row.workflowGroup;
    if (group) {
      for (const member of [
        ...group.phases.flatMap((phase) => phase.members),
        ...group.unphasedMembers,
      ]) {
        add(
          member.id,
          member.childThreadId ? ThreadId.make(member.childThreadId) : null,
          member.title,
          member.updatedAt,
        );
      }
    } else {
      const id = row.subagent?.remoteChild === undefined ? row.childThreadId : null;
      add(
        row.key,
        id,
        row.childShell?.title ?? row.subagent?.title,
        row.status + ":" + row.sortTimeMs,
      );
    }
  }
  return [...owners.values()];
}

export default function ThreadTodosPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const { environmentId, threadId } = threadRef;
  useOpenThreadFamily(threadRef, true);
  const family = threadFamilyRead(useAtomValue(threadFamilies.familyAtom(environmentId, threadId)));
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const shells = useDescendantSubagentShells(threadRef);
  const hidden = useHiddenThreadKeys();
  const reopenedRemoteTaskIds = useReopenedRemoteTasks(threadRef);
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: threadId,
    projection,
    shells,
    reopenedRemoteTaskIds,
    isThreadHidden: (id) => hidden.has(threadKey({ environmentId, threadId: id })),
    resolve,
  });
  const owners = todoOwners(overview, threadId, gt`Subagent`);
  const threadIds = owners.flatMap((owner) => (owner.id === null ? [] : [owner.id])).sort();
  const query = useEnvironmentQuery(
    threadIds.length
      ? orchestrationEnvironment.threadTodos({ environmentId, input: { threadIds } })
      : null,
  );
  const signature = JSON.stringify(owners.map((owner) => [owner.key, owner.revision]));
  const revision = useDebouncedValue(signature, 400);
  const previous = useRef(revision);
  const refresh = query.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh one batch when a child's shell reports progress or completion
  useEffect(() => {
    if (previous.current === revision) return;
    previous.current = revision;
    refresh();
  }, [revision, refresh]);
  if (!projection)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        <T>Waiting for thread details…</T>
      </p>
    );
  const groups: TodoGroup[] = [
    { key: "lead", id: null, title: gt`Lead`, steps: findLatestTaskList(projection)?.steps ?? [] },
    ...owners.map((owner) => ({
      ...owner,
      steps: owner.id === null || query.error ? null : (query.data?.[owner.id] ?? null),
    })),
  ];
  return (
    <ScrollArea className="h-full min-h-0">
      <div className="mx-auto max-w-xl space-y-3 p-4">
        {(query.error || family === "failed") && (
          <p role="alert" className="text-xs text-destructive-foreground">
            <T>Some subagent lists could not be loaded.</T>
          </p>
        )}
        <TodoGroups
          groups={groups}
          loading={family === "pending" || (threadIds.length > 0 && query.isPending)}
          refresh={threadIds.length ? refresh : null}
          open={(id) => useRightPanelStore.getState().openThread(threadRef, id)}
        />
      </div>
    </ScrollArea>
  );
}

interface TodoGroup {
  readonly key: string;
  readonly id: ThreadId | null;
  readonly title: string;
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep> | null;
}

export function TodoGroups({
  groups,
  loading,
  refresh,
  open,
}: {
  readonly groups: ReadonlyArray<TodoGroup>;
  readonly loading: boolean;
  readonly refresh: (() => void) | null;
  readonly open: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const [onlyOpen, setOnlyOpen] = useState(false);
  const lists = groups.map((group) => {
    const tasks = group.steps ?? [];
    const done = tasks.reduce((n, step) => n + Number(step.status === "completed"), 0);
    return {
      ...group,
      done,
      visible: onlyOpen ? tasks.filter((step) => step.status !== "completed") : tasks,
    };
  });
  const total = lists.reduce((sum, group) => sum + (group.steps?.length ?? 0), 0);
  const completed = lists.reduce((sum, group) => sum + group.done, 0);
  const states = { completed: gt`Completed`, running: gt`Running`, pending: gt`Pending` };
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium">
          <T>Todos</T>
        </h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {completed}/{total}
        </span>
        <span className="flex-1" />
        <Button
          variant={onlyOpen ? "secondary" : "ghost"}
          size="compact"
          aria-pressed={onlyOpen}
          onClick={() => setOnlyOpen(!onlyOpen)}
        >
          <T>Open only</T>
        </Button>
        {refresh && (
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={refresh}
            disabled={loading}
            aria-label={gt`Refresh`}
          >
            <RefreshCwIcon />
          </Button>
        )}
      </div>
      {total > 0 && (
        <progress
          className="block h-1 w-full accent-primary"
          aria-label={gt`Reported tasks`}
          value={completed}
          max={total}
        />
      )}
      {loading && (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Loading…</T>
        </p>
      )}
      {lists.map((group) => (
        <section key={group.key} className="space-y-2 border-t pt-3">
          <div className="flex items-center gap-2">
            <h3 className="min-w-0 flex-1 text-sm font-medium wrap-anywhere" dir="auto">
              {group.title}
            </h3>
            {group.steps && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {group.done}/{group.steps.length}
              </span>
            )}
            {group.id && (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Open ${{ name: group.title }}`}
                onClick={() => {
                  if (group.id) open(group.id);
                }}
              >
                <ArrowUpRightIcon />
              </Button>
            )}
          </div>
          {group.visible.length > 0 ? (
            <ul className="space-y-2">
              {group.visible.map((step) => {
                const Icon =
                  step.status === "completed"
                    ? CheckCircle2Icon
                    : step.status === "running"
                      ? CircleDotIcon
                      : CircleIcon;
                return (
                  <li key={step.id} className="flex items-start gap-2 text-sm leading-5">
                    <Icon
                      aria-hidden
                      className={
                        step.status === "completed"
                          ? "mt-0.5 size-4 shrink-0 text-success-foreground"
                          : step.status === "running"
                            ? "mt-0.5 size-4 shrink-0 text-info"
                            : "mt-0.5 size-4 shrink-0 text-muted-foreground"
                      }
                    />
                    <span className="sr-only">{states[step.status]}</span>
                    <span className="min-w-0 wrap-anywhere" dir="auto">
                      {step.text}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              {group.steps === null
                ? gt`Task list unavailable`
                : group.steps.length === 0
                  ? gt`No tasks reported`
                  : gt`All tasks completed`}
            </p>
          )}
        </section>
      ))}
    </>
  );
}
