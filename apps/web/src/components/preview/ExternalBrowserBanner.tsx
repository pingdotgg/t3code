import { externalBrowserThreadState } from "@t3tools/client-runtime/state/preview";
import {
  AuthPreviewOperateScope,
  type ExternalBrowserOriginApproval,
  type ExternalBrowserOriginDecision,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { GlobeIcon } from "lucide-react";
import { useState } from "react";

import { previewEnvironment, useExternalBrowserSnapshot } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";

/** What a thread is doing in the user's own browser, and the answers it is waiting on. */
export function ExternalBrowserBanner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const state = externalBrowserThreadState(useExternalBrowserSnapshot(environmentId), threadId);
  const canOperate = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const bindThread = useAtomCommand(previewEnvironment.externalBrowserBindThread);
  const resolveOriginApproval = useAtomCommand(
    previewEnvironment.externalBrowserResolveOriginApproval,
  );
  const [answering, setAnswering] = useState<string | null>(null);

  if (state.clientId === null) return null;

  const answer = async (
    approval: ExternalBrowserOriginApproval,
    decision: ExternalBrowserOriginDecision,
  ) => {
    setAnswering(approval.approvalId);
    await resolveOriginApproval({
      environmentId,
      input: { clientId: approval.clientId, approvalId: approval.approvalId, decision },
    });
    setAnswering(null);
  };

  return (
    <div className="flex flex-col gap-1.5 border-b border-border/70 px-3 py-2 text-xs">
      <div className="flex min-h-6 min-w-0 items-center gap-2">
        <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
        {state.host ? (
          <>
            <span className="shrink-0 font-medium text-foreground">{state.host.label}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {state.tabs.map((tab) => tab.title ?? tab.url).join(" · ")}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1 text-muted-foreground">
            <T>The browser this thread uses is offline.</T>
          </span>
        )}
        {state.offline && canOperate ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void bindThread({ environmentId, input: { threadId, clientId: null } })}
          >
            {gt({ context: "verb, stops a thread from using the user's own browser" })`Unbind`}
          </Button>
        ) : null}
      </div>
      {state.pendingApprovals.map((approval) => (
        <div
          key={approval.approvalId}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/8 px-2.5 py-1.5"
        >
          <span className="min-w-0 break-words text-foreground">
            <T>
              The agent wants to open{" "}
              <code className="font-mono">
                <Var>{approval.origin}</Var>
              </code>{" "}
              in your browser.
            </T>
          </span>
          {canOperate ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <Button
                size="xs"
                disabled={answering === approval.approvalId}
                onClick={() => void answer(approval, "allow-thread")}
              >
                {gt({ context: "verb, lets the agent open a site" })`Allow`}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={answering === approval.approvalId}
                onClick={() => void answer(approval, "deny")}
              >
                {gt({ context: "verb, refuses to let the agent open a site" })`Deny`}
              </Button>
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
