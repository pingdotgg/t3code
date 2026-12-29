import type { ExternalBrowserThreadState } from "@t3tools/client-runtime/state/preview";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { GlobeIcon } from "lucide-react";

import { Button } from "../ui/button";
import { useExternalBrowserThread } from "./ExternalBrowserApprovals";

/** Which of the user's own browsers a thread uses, with the way back to the built-in preview. */
function ExternalBrowserBannerView({
  state,
  canOperate,
  onUseBuiltInPreview,
}: {
  readonly state: ExternalBrowserThreadState;
  readonly canOperate: boolean;
  readonly onUseBuiltInPreview: () => void;
}) {
  const gt = useGT();
  if (state.clientId === null) return null;
  const waiting = state.tabs.find((tab) => tab.controller === "you");

  return (
    <div className="flex min-h-6 min-w-0 items-center gap-2 border-b border-border/70 px-3 py-2 text-xs">
      <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
      {state.host && waiting ? (
        <span dir="auto" className="min-w-0 flex-1 truncate font-medium text-foreground">
          {gt`Waiting for you in ${{ browser: state.host.label }}: ${{ reason: waiting.handoffReason ?? "" }}`}
        </span>
      ) : state.host ? (
        <>
          <span className="shrink-0 font-medium text-foreground">{state.host.label}</span>
          <span dir="auto" className="min-w-0 flex-1 truncate text-muted-foreground">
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
  );
}

export function ExternalBrowserBanner({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { state, canOperate, returnToBuiltInPreview } = useExternalBrowserThread(threadRef);
  return (
    <ExternalBrowserBannerView
      state={state}
      canOperate={canOperate}
      onUseBuiltInPreview={() => void returnToBuiltInPreview()}
    />
  );
}
