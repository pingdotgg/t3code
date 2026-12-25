import { Link, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import { spacePageSessionStatus, spacePageSessionStatusLabel } from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceRowAgentRun } from "@t2code/contracts/spaces";

import { Badge } from "~/components/ui/badge";
import { useThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";

const STATUS_VARIANT = {
  queued: "secondary",
  running: "info",
  needs_input: "warning",
  done: "success",
  failed: "error",
  cancelled: "outline",
  unknown: "outline",
} as const;

/** A run's live status from its thread, linking to the session. */
export function RowAgentRunChip({
  environmentId,
  run,
  nested,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: SpaceRowAgentRun;
  /** Inside a card that is itself a button, a link is not allowed. */
  readonly nested: boolean;
}) {
  const resolve = useMessages();
  const navigate = useNavigate();
  const ref = scopeThreadRef(environmentId, run.threadId);
  const status = spacePageSessionStatus(useThreadShell(ref) ?? undefined);
  const params = buildThreadRouteParams(ref);
  const open = () => void navigate({ to: "/$environmentId/$threadId", params });
  return (
    <Badge
      variant={STATUS_VARIANT[status]}
      render={
        nested ? (
          <span
            role="link"
            tabIndex={0}
            onClick={open}
            onKeyDown={(event) => {
              if (event.key === "Enter") open();
            }}
          />
        ) : (
          <Link to="/$environmentId/$threadId" params={params} />
        )
      }
    >
      {spacePageSessionStatusLabel(status, resolve)}
    </Badge>
  );
}
