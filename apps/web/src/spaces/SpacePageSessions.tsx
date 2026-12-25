import { useGT, useMessages } from "gt-react";
import { Link } from "@tanstack/react-router";
import { BotIcon } from "lucide-react";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import {
  spacePageSessionReasonLabel,
  spacePageSessionStatus,
  spacePageSessionStatusLabel,
  type SpacePageSessionStatus,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpacePageId, SpacePageSession } from "@t2code/contracts/spaces";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useThreadShell, useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useSpacesFeatures } from "./pageActions";
import { useRelativeText } from "./SpacePageEditedBy";

const STATUS_VARIANT = {
  queued: "secondary",
  running: "info",
  needs_input: "warning",
  done: "success",
  failed: "error",
  cancelled: "outline",
  unknown: "outline",
} as const satisfies Record<SpacePageSessionStatus, string>;

const NO_SESSIONS: readonly SpacePageSession[] = [];

function SessionRow({
  environmentId,
  session,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly session: SpacePageSession;
  readonly onNavigate: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const ref = scopeThreadRef(environmentId, session.threadId);
  const shell = useThreadShell(ref);
  const status = spacePageSessionStatus(shell ?? undefined);
  const when = useRelativeText(session.lastAt);
  return (
    <li>
      <Link
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(ref)}
        onClick={onNavigate}
        className="flex flex-col gap-0.5 rounded-md px-2 py-1.5 hover:bg-accent"
      >
        <span className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm">{shell?.title ?? gt`Session`}</span>
          <Badge variant={STATUS_VARIANT[status]} size="sm">
            {spacePageSessionStatusLabel(status, resolve)}
          </Badge>
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {spacePageSessionReasonLabel(session.reasons, resolve)} · {when}
        </span>
      </Link>
    </li>
  );
}

/** Header button and popover: the sessions that used this page, with their live status. */
export function SpacePageSessions({
  environmentId,
  pageId,
}: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}) {
  const gt = useGT();
  const enabled = useSpacesFeatures(environmentId).pageSessions === true;
  const [open, setOpen] = useState(false);
  const result = useEnvironmentQueryData(
    enabled
      ? spacesEnvironment.pageSessions({ environmentId, input: { environmentId, pageId } })
      : null,
  );
  const shells = useVisibleThreadShells(enabled);
  if (!enabled) return null;
  const sessions = result?.items ?? NO_SESSIONS;
  const threadIds = new Set(sessions.map((session) => session.threadId));
  const active = shells.filter((shell) => {
    if (shell.environmentId !== environmentId || !threadIds.has(shell.id)) return false;
    const status = spacePageSessionStatus(shell);
    return status === "queued" || status === "running" || status === "needs_input";
  }).length;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            aria-label={
              active === 0 ? gt`Sessions` : gt`Sessions, ${{ count: String(active) }} working`
            }
          />
        }
      >
        <BotIcon />
        {active === 0 ? null : active}
      </PopoverTrigger>
      <PopoverPopup align="end" width="md">
        {result === null ? (
          <p className="text-sm text-muted-foreground">{gt`Loading sessions…`}</p>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{gt`No sessions have used this page yet.`}</p>
        ) : (
          <ul className="flex max-h-72 flex-col overflow-y-auto" aria-label={gt`Sessions`}>
            {sessions.map((session) => (
              <SessionRow
                key={session.threadId}
                environmentId={environmentId}
                session={session}
                onNavigate={() => setOpen(false)}
              />
            ))}
          </ul>
        )}
      </PopoverPopup>
    </Popover>
  );
}
