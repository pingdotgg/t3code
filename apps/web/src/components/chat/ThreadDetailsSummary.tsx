import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT } from "gt-react";

import { useThreadDiscoveredPorts } from "../../portDiscoveryState";
import {
  useHiddenThreadKeys,
  useQuietThreadShell,
  useThreadRelationshipShells,
} from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";

export function VersionSummary({
  threadRef,
  gitCwd,
  showActions,
  showBranch,
  showChanges,
}: {
  threadRef: ScopedThreadRef;
  gitCwd: string | null;
  showActions: boolean;
  showBranch: boolean;
  showChanges: boolean;
}) {
  const gt = useGT();
  const thread = useQuietThreadShell(showBranch ? threadRef : null);
  // Share GitActionsControl's status subscription, including its remote-read policy.
  const { data } = useEnvironmentQuery(
    gitCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId: threadRef.environmentId,
          input: { cwd: gitCwd, includeRemote: showActions },
        }),
  );
  const pr = showBranch
    ? (resolveThreadCurrentPullRequestLink(thread?.pullRequests ?? [])?.number ??
      thread?.branchPullRequest?.number ??
      data?.pr?.number)
    : null;
  const branch = showBranch ? (data?.refName ?? thread?.branch) : null;
  const changes = showChanges && data?.hasWorkingTreeChanges ? data.workingTree : null;
  const count = changes?.fileCount ?? changes?.files.length ?? 0;
  return (
    <>
      <span className="col-start-1 truncate">
        {pr ? <span className="font-medium text-success">#{pr}</span> : branch}
        {(pr || branch) && count > 0 ? " · " : null}
        {count > 0 &&
          gt`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`}
      </span>
      {changes && (
        <span className="col-start-2 row-span-2 row-start-1 flex gap-1.5 font-mono text-xs">
          <span className="text-diff-addition-foreground">+{changes.insertions}</span>
          <span className="text-diff-deletion-foreground">−{changes.deletions}</span>
        </span>
      )}
    </>
  );
}

export function ActivitySummary({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const servers = useThreadDiscoveredPorts(threadRef);
  const count = servers.length;
  return (
    <>
      <span className="col-start-1 truncate">{gt`${plural({ count }, { one: part`${{ count }} server running`, other: part`${{ count }} servers running` })}`}</span>
      {count === 1 && (
        <span className="col-start-2 row-span-2 row-start-1 flex items-center gap-1.5 font-mono">
          <span className="size-1.5 rounded-full bg-success" />:{servers[0]!.port}
        </span>
      )}
    </>
  );
}

export function RelationshipsSummary({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shells = useThreadRelationshipShells(threadRef);
  const hidden = useHiddenThreadKeys();
  const count = shells.filter(
    (shell) =>
      shell.lineage.sideChat &&
      shell.lineage.parentThreadId === threadRef.threadId &&
      !hidden.has(threadKey({ environmentId: threadRef.environmentId, threadId: shell.id })),
  ).length;
  return (
    <span className="col-start-1 truncate">{gt`${plural({ count }, { one: part`${{ count }} side chat`, other: part`${{ count }} side chats` })}`}</span>
  );
}

export function ContextSummary({ usage }: { usage: ContextWindowSnapshot }) {
  const gt = useGT();
  if (!usage.maxTokens || usage.usedPercentage === null) return null;
  const used = Math.round(Math.max(0, Math.min(100, usage.usedPercentage)));
  return (
    <>
      <span className="col-start-1 truncate">{gt`Context: ${{ used }}% used`}</span>
      <svg
        aria-hidden
        className="col-start-2 row-span-2 row-start-1 size-6 -rotate-90"
        viewBox="0 0 24 24"
        fill="none"
        strokeWidth="3"
      >
        <circle cx="12" cy="12" r="9" className="stroke-foreground/15" />
        <circle
          cx="12"
          cy="12"
          r="9"
          pathLength="100"
          strokeDasharray={`${used} 100`}
          className="stroke-thread-details-accent"
        />
      </svg>
    </>
  );
}
