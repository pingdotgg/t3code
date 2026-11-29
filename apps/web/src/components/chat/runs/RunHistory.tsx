import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, PluginRun, PluginRunRole, PluginRunSession } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { cn } from "~/lib/utils";
import { runsAtoms } from "~/rpc/runs";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { ThreadDetailsControl } from "../ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_CHEVRON_CLASS } from "../threadDetailsPanelStyles";
import { useRunRoleLabel } from "./runCopy";
import { runCommandOutcome } from "./runView.logic";

const PAGE_SIZE = 50;

interface RoleHistoryState {
  readonly sessions: ReadonlyArray<PluginRunSession>;
  readonly next: number | null;
  readonly request: "loading" | "ready" | "failed";
  readonly error: string | null;
}

export function RunHistory({
  environmentId,
  run,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
}) {
  return (
    <section className="flex flex-col border-t border-border/65 p-2">
      {(["driver", "supervisor"] as const).map((role) => (
        <RoleHistory
          key={`${environmentId}:${run.slug}:${role}`}
          environmentId={environmentId}
          run={run}
          role={role}
        />
      ))}
    </section>
  );
}

function RoleHistory({
  environmentId,
  run,
  role,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: PluginRun;
  readonly role: PluginRunRole;
}) {
  const gt = useGT();
  const roleLabel = useRunRoleLabel(role);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const listSessions = useAtomCommand(runsAtoms.listRunSessions, { reportFailure: false });
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState<RoleHistoryState | null>(null);
  // Only the latest request may land: collapsing and reopening starts over from the newest page.
  const latestRequest = useRef(0);
  const { incarnation, incarnations } = run.roles[role];

  const load = async (beforeIncarnation: number | null) => {
    const request = ++latestRequest.current;
    const kept = beforeIncarnation === null ? [] : (history?.sessions ?? []);
    setHistory({ sessions: kept, next: null, request: "loading", error: null });
    const result = await listSessions({
      environmentId,
      input: {
        slug: run.slug,
        role,
        limit: PAGE_SIZE,
        ...(beforeIncarnation === null ? {} : { beforeIncarnation }),
      },
    });
    if (request !== latestRequest.current) return;
    if (result._tag === "Success") {
      setHistory({
        sessions: [...kept, ...result.value.sessions],
        next: result.value.nextBeforeIncarnation,
        request: "ready",
        error: null,
      });
      return;
    }
    const outcome = runCommandOutcome(result);
    setHistory({
      sessions: kept,
      next: beforeIncarnation,
      request: "failed",
      error:
        outcome.kind === "refused"
          ? outcome.error.message
          : gt("Couldn't load earlier sessions. Check the connection and try again."),
    });
  };

  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) void load(null);
  };

  const retry = () => void load(history?.sessions.length ? history.next : null);

  return (
    <div className="flex flex-col">
      <ThreadDetailsControl aria-expanded={expanded} onClick={toggle}>
        <ChevronRightIcon
          aria-hidden
          className={cn(THREAD_DETAILS_PANEL_CHEVRON_CLASS, expanded && "rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate">
          {gt("{role} history · {count}", { role: roleLabel, count: incarnations })}
        </span>
      </ThreadDetailsControl>
      {expanded && history !== null ? (
        <div className="flex flex-col pt-1">
          {history.sessions.map((session) => (
            <SessionRow
              key={session.incarnation}
              environmentId={environmentId}
              session={session}
              current={session.incarnation === incarnation && session.endedAt === null}
              now={now}
            />
          ))}
          {history.request === "loading" ? (
            <div
              className="flex min-h-7 items-center gap-2 px-2.5 text-xs text-muted-foreground"
              role="status"
            >
              <Spinner size="sm" />
              {gt("Loading sessions…")}
            </div>
          ) : history.request === "failed" ? (
            <div className="flex flex-col items-start gap-1.5 px-2.5 py-1.5" role="alert">
              <p className="text-xs text-muted-foreground">{history.error}</p>
              <Button size="xs" variant="outline" onClick={retry}>
                {gt("Try again")}
              </Button>
            </div>
          ) : history.sessions.length === 0 ? (
            <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
              {gt("No earlier sessions")}
            </p>
          ) : history.next !== null ? (
            <ThreadDetailsControl tone="muted" onClick={() => void load(history.next)}>
              {gt("Show older")}
            </ThreadDetailsControl>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SessionRow({
  environmentId,
  session,
  current,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly session: PluginRunSession;
  readonly current: boolean;
  readonly now: number;
}) {
  const gt = useGT();
  const label = gt("Session {incarnation}", { incarnation: session.incarnation });
  const detail = current
    ? gt("Current")
    : session.endedAt === null
      ? null
      : gt("ended {ago}", { ago: formatRelativeTimeLabel(session.endedAt, now) });
  if (session.threadId === null) {
    return (
      <div className="flex min-h-7 items-center gap-2 px-2.5 text-xs text-foreground/80">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 text-muted-foreground">{gt("Not synced")}</span>
      </div>
    );
  }
  return (
    <ThreadDetailsControl
      render={
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(environmentId, session.threadId))}
        />
      }
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {detail !== null ? (
        <span className="shrink-0 text-xs font-normal text-muted-foreground">{detail}</span>
      ) : null}
    </ThreadDetailsControl>
  );
}
