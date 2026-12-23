import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpRightIcon, ServerIcon } from "lucide-react";
import { useState } from "react";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import {
  childThreadApprovalsAtom,
  environmentThreadDetails,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { ApprovalText } from "./ApprovalText";
import type { ChildPendingThreadSource } from "./ChildThreadUserInputs";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

const EMPTY_EXTRA_PENDING_THREADS: ReadonlyArray<ChildPendingThreadSource> = [];

function ChildApproval({
  entry,
  parentEnvironmentId,
  onInspectThread,
  onOpenThread,
}: {
  entry: ChildThreadApproval;
  parentEnvironmentId: EnvironmentId | null;
  onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const isRemote =
    parentEnvironmentId !== null && entry.thread.environmentId !== parentEnvironmentId;
  const remoteEnvironment = useEnvironment(isRemote ? entry.thread.environmentId : null);
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  const childLink = onOpenThread ? (
    <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
      {entry.title}
    </InlineButton>
  ) : (
    entry.title
  );
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="mb-2 flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate font-medium">
          <T>
            Approval needed from <Var>{childLink}</Var>
          </T>
        </p>
        {isRemote ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-info/10 px-1.5 py-0.5 text-3xs font-medium text-info-foreground">
            <ServerIcon aria-hidden className="size-2.5 shrink-0" />
            <span className="max-w-24 truncate">
              {remoteEnvironment?.label ?? entry.thread.environmentId}
            </span>
          </span>
        ) : null}
        {onInspectThread ? (
          <Button size="micro" variant="ghost-muted" onClick={() => onInspectThread(entry.thread)}>
            <T>View thread</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        ) : null}
      </div>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ExtraThreadApprovalLoader({
  source,
  parentEnvironmentId,
  onInspectThread,
  onOpenThread,
}: {
  readonly source: ChildPendingThreadSource;
  readonly parentEnvironmentId: EnvironmentId | null;
  readonly onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(source.thread));
  const approvals = pending?.approvals ?? [];
  if (approvals.length === 0) return null;
  return (
    <>
      {approvals.map((approval) => (
        <ChildApproval
          key={JSON.stringify([
            source.thread.environmentId,
            source.thread.threadId,
            approval.requestId,
          ])}
          entry={{
            thread: source.thread,
            title: source.title,
            approval,
          }}
          parentEnvironmentId={parentEnvironmentId}
          onInspectThread={onInspectThread}
          onOpenThread={onOpenThread}
        />
      ))}
    </>
  );
}

export function ChildThreadApprovals({
  threadRef,
  extraPendingThreads = EMPTY_EXTRA_PENDING_THREADS,
  onInspectThread,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  extraPendingThreads?: ReadonlyArray<ChildPendingThreadSource> | undefined;
  onInspectThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  onOpenThread?: ((threadId: ThreadId, environmentId?: EnvironmentId) => void) | undefined;
}) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const coveredThreadKeys = new Set(approvals.map((entry) => scopedThreadKey(entry.thread)));
  const extraApprovalSources = extraPendingThreads.filter(
    (source) =>
      source.hasPendingApprovals && !coveredThreadKeys.has(scopedThreadKey(source.thread)),
  );
  if (approvals.length === 0 && extraApprovalSources.length === 0) return null;
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {approvals.map((entry) => (
        <ChildApproval
          key={JSON.stringify([
            entry.thread.environmentId,
            entry.thread.threadId,
            entry.approval.requestId,
          ])}
          entry={entry}
          parentEnvironmentId={threadRef?.environmentId ?? null}
          onInspectThread={onInspectThread}
          onOpenThread={onOpenThread}
        />
      ))}
      {extraApprovalSources.map((source) => (
        <ExtraThreadApprovalLoader
          key={scopedThreadKey(source.thread)}
          source={source}
          parentEnvironmentId={threadRef?.environmentId ?? null}
          onInspectThread={onInspectThread}
          onOpenThread={onOpenThread}
        />
      ))}
    </div>
  );
}
