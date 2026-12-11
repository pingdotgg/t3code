import type { ExternalBrowserThreadState } from "@t3tools/client-runtime/state/preview";
import type { ExternalBrowserOriginDecision, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { GlobeIcon } from "lucide-react";

import { Button } from "../ui/button";
import {
  type ExternalBrowserApproval,
  ExternalBrowserApprovalList,
  useExternalBrowserThread,
} from "./ExternalBrowserApprovals";

/** What a thread is doing in the user's own browser, and the answers it is waiting on. */
export function ExternalBrowserBannerView({
  state,
  canOperate,
  onUseBuiltInPreview,
  onAnswer,
}: {
  readonly state: ExternalBrowserThreadState;
  readonly canOperate: boolean;
  readonly onUseBuiltInPreview: () => void;
  readonly onAnswer: (
    approval: ExternalBrowserApproval,
    decision: ExternalBrowserOriginDecision,
  ) => Promise<unknown>;
}) {
  const gt = useGT();
  if (state.clientId === null && state.pendingApprovals.length === 0) return null;

  return (
    <div className="flex flex-col gap-1.5 border-b border-border/70 px-3 py-2 text-xs">
      {state.clientId === null ? null : (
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
          {canOperate ? (
            <Button size="xs" variant="outline" onClick={onUseBuiltInPreview}>
              {gt`Use built-in preview`}
            </Button>
          ) : null}
        </div>
      )}
      <ExternalBrowserApprovalList
        approvals={state.pendingApprovals}
        canAnswer={canOperate}
        onAnswer={onAnswer}
      />
    </div>
  );
}

export function ExternalBrowserBanner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { state, canOperate, returnToBuiltInPreview, answer } = useExternalBrowserThread(threadRef);
  return (
    <ExternalBrowserBannerView
      state={state}
      canOperate={canOperate}
      onUseBuiltInPreview={() => void returnToBuiltInPreview()}
      onAnswer={answer}
    />
  );
}
