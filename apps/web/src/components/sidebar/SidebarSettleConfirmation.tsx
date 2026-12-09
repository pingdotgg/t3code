import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironmentScope } from "../../state/session";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { Button } from "../ui/button";

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

function collectSubagentSettlement(
  roots: readonly EnvironmentThreadShell[],
  childrenByParent: ReadonlyMap<string, readonly EnvironmentThreadShell[]>,
) {
  const seen = new Set<string>();
  const ordered: EnvironmentThreadShell[] = [];
  function visit(thread: EnvironmentThreadShell) {
    const key = keyOf(thread);
    if (seen.has(key)) return;
    seen.add(key);
    for (const child of childrenByParent.get(key) ?? []) visit(child);
    if (thread.settledOverride !== "settled") ordered.push(thread);
  }
  for (const root of roots) visit(root);
  return ordered;
}

function subagentSettlementStatus(thread: EnvironmentThreadShell) {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput || thread.pendingSubagentRequest) {
    return "input";
  }
  if (threadRuntimeIsActive(thread.runtime) || thread.pendingBackgroundTasks.length > 0) {
    return "working";
  }
  return thread.latestRun?.status === "completed" ? "completed" : "idle";
}

type SettlementPlan = {
  roots: readonly EnvironmentThreadShell[];
  threads: readonly EnvironmentThreadShell[];
  busy: boolean;
  error: string | null;
};

function hasUnreviewedThreads(
  current: readonly EnvironmentThreadShell[],
  previous: readonly EnvironmentThreadShell[],
) {
  const reviewed = new Map(previous.map((thread) => [keyOf(thread), thread]));
  return current.some((thread) => {
    const prior = reviewed.get(keyOf(thread));
    return (
      !prior ||
      prior.latestRun?.runId !== thread.latestRun?.runId ||
      subagentSettlementStatus(prior) !== subagentSettlementStatus(thread)
    );
  });
}

export function useSidebarSettleConfirmation({
  childrenByParent,
  findThread,
  settleThread,
}: {
  childrenByParent: ReadonlyMap<string, readonly EnvironmentThreadShell[]> | undefined;
  findThread: (key: string) => EnvironmentThreadShell | undefined;
  settleThread: (
    thread: EnvironmentThreadShell,
    coSettlingKeys: ReadonlySet<string>,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [plan, setPlan] = useState<SettlementPlan | null>(null);
  const review = useStableCallback((keys: readonly string[]) => {
    if (plan?.busy) return true;
    if (!childrenByParent || !keys.some((key) => childrenByParent.has(key))) return false;
    const roots = keys.flatMap((key) => findThread(key) ?? []);
    const threads = collectSubagentSettlement(roots, childrenByParent);
    const rootKeys = new Set(keys);
    if (threads.every((thread) => rootKeys.has(keyOf(thread)))) return false;
    setPlan({ roots, threads, busy: false, error: null });
    return true;
  });
  const confirm = useStableCallback(async () => {
    if (!plan || plan.busy || !childrenByParent) return;
    const roots = plan.roots.flatMap((thread) => findThread(keyOf(thread)) ?? []);
    const threads = collectSubagentSettlement(roots, childrenByParent);
    if (threads.length === 0) {
      setPlan(null);
      return;
    }
    if (hasUnreviewedThreads(threads, plan.threads)) {
      setPlan({
        ...plan,
        threads,
        error: gt`The thread group changed. Review the updated counts before confirming.`,
      });
      return;
    }
    const live = appAtomRegistry.get(liveShellEnvironmentIdsAtom);
    if (
      threads.some(
        ({ environmentId }) =>
          !live.has(environmentId) ||
          !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      )
    ) {
      setPlan({
        ...plan,
        error: gt`Every thread needs a connected environment with permission to manage threads.`,
      });
      return;
    }
    setPlan({ ...plan, threads, busy: true, error: null });
    const coSettlingKeys = new Set(threads.map(keyOf));
    for (const thread of threads) {
      if (await settleThread(thread, coSettlingKeys)) continue;
      setPlan({
        ...plan,
        busy: false,
        error: gt`Could not settle ${{ title: thread.title }}. Earlier threads may already be settled.`,
      });
      return;
    }
    setPlan(null);
  });
  return { plan, review, cancel: () => setPlan(null), confirm };
}

const focusConfirmation = (region: HTMLElement | null) => region?.focus();

export function SidebarSettleConfirmation({
  threads,
  title,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  threads: readonly EnvironmentThreadShell[];
  title: string;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const gt = useGT();
  const counts = { input: 0, working: 0, completed: 0, idle: 0 };
  for (const thread of threads) counts[subagentSettlementStatus(thread)]++;
  const heading = gt`Settle this thread group?`;
  return (
    <section
      ref={focusConfirmation}
      tabIndex={-1}
      aria-label={heading}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || busy) return;
        event.stopPropagation();
        onCancel();
      }}
      className="mx-2 mb-2 space-y-2 rounded-md border border-warning/32 bg-warning-surface p-3 text-xs text-sidebar-foreground"
    >
      <h2 className="flex items-center gap-2 font-semibold">
        <TriangleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
        {heading}
      </h2>
      <p className="break-words font-medium">{title}</p>
      <p>
        {gt`${{ count: threads.length }} threads will be settled, including the selected threads and their unsettled subagents.`}
      </p>
      <ul className="flex flex-wrap gap-x-2 gap-y-1 text-secondary-label">
        {counts.input > 0 && <li>{gt`Waiting for input (${{ count: counts.input }})`}</li>}
        {counts.working > 0 && <li>{gt`Running (${{ count: counts.working }})`}</li>}
        {counts.idle > 0 && <li>{gt`Idle (${{ count: counts.idle }})`}</li>}
        {counts.completed > 0 && <li>{gt`Done (${{ count: counts.completed }})`}</li>}
      </ul>
      <p>
        {gt`Any running work will stop. Pending requests and queued messages will be cancelled.`}
      </p>
      {error && (
        <p role="alert" className="text-warning-foreground">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
          {gt`Cancel`}
        </Button>
        <Button
          type="button"
          variant="warning-outline"
          size="sm"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? gt`Settling…` : gt`Settle all`}
        </Button>
      </div>
    </section>
  );
}
