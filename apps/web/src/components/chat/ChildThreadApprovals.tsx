import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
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
import { useState } from "react";
import { ShieldAlertIcon } from "~/lib/appIcons";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { ApprovalText } from "./ApprovalText";
import {
  ComposerPendingApprovalActions,
  resolveApprovalRisk,
} from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";

function ChildApproval({ entry }: { entry: ChildThreadApproval }) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = entry;
  const risk = resolveApprovalRisk(approval);
  const hasOptionWarning = approval.options?.some((option) => Boolean(option.warning)) ?? false;
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      data-slot="approval-card"
      data-risk={risk}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border p-3 text-xs shadow-card",
        risk === "high"
          ? hasOptionWarning
            ? "border-error/35 bg-error-surface/35"
            : "border-warning/35 bg-warning-surface/40"
          : "border-border/80 bg-background",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-foreground">
          <T>
            Approval needed from <Var>{entry.title}</Var>
          </T>
        </p>
        {risk === "high" ? (
          <Badge size="sm" variant={hasOptionWarning ? "error" : "warning"}>
            <ShieldAlertIcon aria-hidden className="size-3 shrink-0" />
            {gt`Elevated risk`}
          </Badge>
        ) : null}
      </div>
      <div className="rounded-lg border border-track/70 bg-muted/45 px-2.5 py-2">
        {approval.pushHooks ? (
          <div className="flex flex-col gap-1.5">
            <p>{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
            <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
          </div>
        ) : (
          <ApprovalText text={approval.detail || approval.requestKind} />
        )}
      </div>
      {approval.appName ? (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <div className="flex items-baseline gap-1.5">
            <dt className="text-muted-foreground">{gt`App`}</dt>
            <dd className="font-medium text-foreground wrap-anywhere">{approval.appName}</dd>
          </div>
        </dl>
      ) : null}
      {approval.responseCapability !== "live" ? (
        <p className="text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? (
        <p className="leading-relaxed text-muted-foreground">{approval.reason}</p>
      ) : null}
      {approval.fullAccessOverride ? (
        <p className="leading-relaxed text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-track/70 pt-2.5">
        <ComposerPendingApprovalActions
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          risk={risk}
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
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({ threadRef }: { threadRef: ScopedThreadRef | null }) {
  const approvals = useAtomValue(childThreadApprovalsAtom(threadRef));
  if (approvals.length === 0) return null;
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
        />
      ))}
    </div>
  );
}
