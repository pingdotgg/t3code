import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, StretchInitiator, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { mSource, T, useGT } from "gt-react";
import { ArrowUpRightIcon, RefreshCwIcon } from "lucide-react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import type { EnvironmentQueryView } from "../../state/query";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";

export function failureDescription(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

export function RefreshButton({
  onClick,
  pending,
}: {
  readonly onClick: () => void;
  readonly pending: boolean;
}) {
  const gt = useGT();
  return (
    <Button size="sm" variant="ghost" onClick={onClick} disabled={pending} aria-label={gt`Refresh`}>
      <RefreshCwIcon />{" "}
      <span className="hidden @min-[28rem]:inline">
        <T>Refresh</T>
      </span>
    </Button>
  );
}

export function QueryNotice({
  query,
  label,
}: {
  readonly query: EnvironmentQueryView<unknown>;
  readonly label: string;
}) {
  const gt = useGT();
  if (query.error && !query.isPending) {
    return (
      <div role="alert" className="flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
        <div className="min-w-0 flex-1 basis-48 wrap-anywhere">
          <p className="font-medium text-error">{gt`Could not load ${{ label }}`}</p>
          <p className="mt-1 text-muted-foreground">{query.error}</p>
        </div>
        <Button size="sm" variant="outline" onClick={query.refresh}>
          <T>Try again</T>
        </Button>
      </div>
    );
  }
  if (!query.isSuccess || query.isPending) {
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">{gt`Loading ${{ label }}…`}</p>
    );
  }
  return null;
}

export function OpenThread({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const navigate = useNavigate();
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => {
        const ref = scopeThreadRef(environmentId, threadId);
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(resolveThreadOpenRoute(ref, readThreadShell(ref), false)),
        });
      }}
    >
      <T>Open thread</T>
      <ArrowUpRightIcon />
    </Button>
  );
}

export function Initiator({ value }: { readonly value: StretchInitiator }) {
  const gt = useGT();
  return {
    user: gt`User`,
    delegated: gt`Subagent`,
    scheduled: gt`Scheduled task`,
    workflow: gt`Workflow`,
    outside_client: gt`External client`,
    peer: gt`Linked environment`,
  }[value];
}

export function ArgumentPreview({ value }: { readonly value: string }) {
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">
        <T>Redacted arguments</T>
      </p>
      <pre className="max-h-48 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap">
        {value || <T>None</T>}
      </pre>
    </div>
  );
}
