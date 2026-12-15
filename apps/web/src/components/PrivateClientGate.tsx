import type { ReactNode } from "react";
import { useLocation } from "@tanstack/react-router";
import { useComposerDraftStore, retryPrivateDraftSave } from "../composerDraftStore";
import { isPrivateClient, usePrivateClientStatus } from "../privateClientState";
import { Button } from "./ui/button";
import { isMsg, T, useMessages } from "gt-react";

export function PrivateClientGate({ children }: { children: ReactNode }) {
  const m = useMessages();
  const status = usePrivateClientStatus();
  const settings = useLocation({ select: (location) => location.pathname.startsWith("/settings") });
  if (!isPrivateClient) return children;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div role="status" className="flex items-center gap-3 border-b px-4 py-2 text-sm">
        <span>
          <T>Memory-only client.</T> {isMsg(status.message) ? m(status.message) : status.message}
        </span>
        {status.phase === "error" ? (
          <Button
            size="sm"
            onClick={() => {
              if (status.dirty) void retryPrivateDraftSave();
              else void useComposerDraftStore.persist.rehydrate();
            }}
          >
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1" inert={!status.hydrated && !settings}>
        {children}
      </div>
    </div>
  );
}
