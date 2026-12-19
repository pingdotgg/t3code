import { useAtomValue } from "@effect/atom-react";
import type { CouncilSessionId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, PlusIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { councilAsk, councilListSessions } from "../../state/council";
import { useEnvironmentQuery } from "../../state/query";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { CouncilLaunchDialog } from "./CouncilLaunchDialog";
import { CouncilSessionDialog } from "./CouncilSessionDialog";
import {
  COUNCIL_MODE_LABELS,
  COUNCIL_SESSION_STATUS_LABELS,
  councilStatusBadgeVariant,
  councilStatusDotClass,
} from "./councilPanel.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

export function ThreadCouncilPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const canOperate = useAtomValue(councilAsk.permissionAtom(props.environmentId));
  const sessionsQuery = useEnvironmentQuery(
    councilListSessions({
      environmentId: props.environmentId,
      input: {
        projectId: props.projectId,
        options: { hostThreadId: props.threadId },
      },
    }),
    m,
  );
  const [launchOpen, setLaunchOpen] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<CouncilSessionId | null>(null);

  const sessions = sessionsQuery.data ?? [];

  return (
    <ThreadDetailsSection
      headingId="thread-details-council-heading"
      title={gt`Council`}
      data-thread-council-panel
      actions={
        <>
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                panel
                aria-label={gt`Open council live room`}
                onClick={() =>
                  void navigate({
                    to: "/council",
                    search: { env: props.environmentId, project: props.projectId },
                  })
                }
              >
                <ExternalLinkIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              </ThreadDetailsControl>
            }
            label={<T>Open council live room</T>}
          />
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                panel
                aria-label={gt`Refresh council sessions`}
                onClick={sessionsQuery.refresh}
              >
                <RefreshCwIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              </ThreadDetailsControl>
            }
            label={<T>Refresh council sessions</T>}
          />
          {canOperate ? (
            <SharedTooltipTrigger
              render={
                <ThreadDetailsControl
                  size="icon-xs"
                  variant="ghost"
                  part="icon"
                  panel
                  aria-label={gt`New council session`}
                  onClick={() => setLaunchOpen(true)}
                >
                  <PlusIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                </ThreadDetailsControl>
              }
              label={<T>New council session</T>}
            />
          ) : null}
        </>
      }
    >
      <div className="space-y-0.5">
        {sessionsQuery.error ? (
          <div className="px-2.5 py-1.5 text-2xs text-destructive-foreground">
            {sessionsQuery.error}
          </div>
        ) : sessions.length === 0 ? (
          <div className="px-2.5 py-1.5 text-2xs text-muted-foreground">
            <T>No council sessions yet.</T>
          </div>
        ) : (
          sessions.map((session) => (
            <ThreadDetailsControl
              key={session.sessionId}
              size="xs"
              variant="ghost"
              part="row"
              panel
              onClick={() => setSelectedSessionId(session.sessionId)}
            >
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  councilStatusDotClass(session.status),
                )}
                aria-hidden
              />
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                <span className="min-w-0 truncate">{session.title}</span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {m(COUNCIL_MODE_LABELS[session.mode])}
                </span>
              </span>
              <Badge size="sm" variant={councilStatusBadgeVariant(session.status)}>
                {m(COUNCIL_SESSION_STATUS_LABELS[session.status])}
              </Badge>
            </ThreadDetailsControl>
          ))
        )}
      </div>

      <CouncilLaunchDialog
        open={launchOpen}
        onOpenChange={setLaunchOpen}
        environmentId={props.environmentId}
        projectId={props.projectId}
        threadId={props.threadId}
        onCreated={(sessionId) => {
          sessionsQuery.refresh();
          setSelectedSessionId(sessionId);
        }}
        onFailed={sessionsQuery.refresh}
      />

      <CouncilSessionDialog
        environmentId={props.environmentId}
        sessionId={selectedSessionId}
        onClose={() => setSelectedSessionId(null)}
        onSessionChanged={sessionsQuery.refresh}
      />
    </ThreadDetailsSection>
  );
}
