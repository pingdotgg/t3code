import {
  externalBrowserThreadState,
  type ExternalBrowserThreadState,
} from "@t3tools/client-runtime/state/preview";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ExternalBrowserOriginDecision } from "@t3tools/contracts/externalBrowser";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { previewEnvironment, useExternalBrowserSnapshot } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { ComposerBanner } from "../chat/ComposerBanner";
import { Button } from "../ui/button";

type ExternalBrowserApproval = ExternalBrowserThreadState["pendingApprovals"][number];

/** The sites an agent is waiting to open in the user's own browser, each with its answer. */
function ExternalBrowserApprovalList({
  approvals,
  canAnswer,
  onAnswer,
}: {
  readonly approvals: ReadonlyArray<ExternalBrowserApproval>;
  readonly canAnswer: boolean;
  readonly onAnswer: (
    approval: ExternalBrowserApproval,
    decision: ExternalBrowserOriginDecision,
  ) => Promise<unknown>;
}) {
  const gt = useGT();
  const [answering, setAnswering] = useState<ReadonlySet<string>>(new Set());
  const answer = async (
    approval: ExternalBrowserApproval,
    decision: ExternalBrowserOriginDecision,
  ) => {
    setAnswering((current) => new Set(current).add(approval.approvalId));
    await onAnswer(approval, decision);
    setAnswering((current) => new Set([...current].filter((id) => id !== approval.approvalId)));
  };
  return approvals.map((approval) => (
    <ComposerBanner.Row key={approval.approvalId} layout="wrap-actions">
      <ComposerBanner.Content>
        <span className="min-w-0 break-words">
          <T>
            The agent wants to open{" "}
            <code className="font-mono">
              <Var>{approval.origin}</Var>
            </code>{" "}
            in <Var>{approval.browserLabel}</Var>.
          </T>
        </span>
      </ComposerBanner.Content>
      {canAnswer ? (
        <ComposerBanner.Actions>
          <Button
            size="xs"
            disabled={answering.has(approval.approvalId)}
            onClick={() => void answer(approval, "allow-thread")}
          >
            {gt({ context: "verb, lets the agent open a site" })`Allow`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={answering.has(approval.approvalId)}
            onClick={() => void answer(approval, "deny")}
          >
            {gt({ context: "verb, refuses to let the agent open a site" })`Deny`}
          </Button>
        </ComposerBanner.Actions>
      ) : null}
    </ComposerBanner.Row>
  ));
}

/** A thread's share of the user's own browsers, and the commands that answer and leave them. */
export function useExternalBrowserThread({ environmentId, threadId }: ScopedThreadRef) {
  const state = externalBrowserThreadState(useExternalBrowserSnapshot(environmentId), threadId);
  const canOperate = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const bindThread = useAtomCommand(previewEnvironment.externalBrowserBindThread);
  const resolveOriginApproval = useAtomCommand(
    previewEnvironment.externalBrowserResolveOriginApproval,
  );
  return {
    state,
    canOperate,
    returnToBuiltInPreview: () =>
      bindThread({ environmentId, input: { threadId, clientId: null } }),
    answer: (approval: ExternalBrowserApproval, decision: ExternalBrowserOriginDecision) =>
      resolveOriginApproval({
        environmentId,
        input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
      }),
  };
}

/**
 * Above the composer while an agent waits to open a site in the user's own browser. The agent's
 * request times out unanswered, so it shows without the Browser panel open.
 */
export function ExternalBrowserApprovals({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { state, canOperate, answer } = useExternalBrowserThread(threadRef);
  if (state.pendingApprovals.length === 0) return null;
  return (
    <ComposerBanner.Root variant="warning" density="comfortable" detached className="mb-2">
      <ComposerBanner.Scroll>
        <div className="grid gap-1.5">
          <ExternalBrowserApprovalList
            approvals={state.pendingApprovals}
            canAnswer={canOperate}
            onAnswer={answer}
          />
        </div>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
}
