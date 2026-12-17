import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectGraphifyStatusResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { cn } from "~/lib/utils";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { SonderMark } from "../sonder/SonderMark";
import type { SonderMarkState } from "../sonder/sonderMark.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const POLL_INTERVAL_MS = 30_000;

type GraphifyState = ProjectGraphifyStatusResult["state"];

const MARK_STATES: Record<GraphifyState, SonderMarkState> = {
  fresh: { lit: 8, pulse: false, diamond: "off", diamondFill: 0 },
  rebuilding: { lit: 4, pulse: true, diamond: "off", diamondFill: 0 },
  failed: { lit: 0, pulse: false, diamond: "warn", diamondFill: 1 },
  missing: { lit: 0, pulse: false, diamond: "off", diamondFill: 0 },
  noCli: { lit: 0, pulse: false, diamond: "off", diamondFill: 0 },
  slow: { lit: 8, pulse: false, diamond: "warn", diamondFill: 1 },
};

export function ComposerGraphifyBadge({
  environmentId,
  projectId,
  threadId,
  size,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  threadId: ThreadId | undefined;
  size: "sm" | "xs";
}) {
  const gt = useGT();
  const fetchStatus = useAtomCommand(projectEnvironment.graphifyStatus, { reportFailure: false });
  const rebuild = useAtomCommand(projectEnvironment.graphifyRebuild, { reportFailure: false });
  const canRebuild = useAtomValue(projectEnvironment.graphifyRebuild.permissionAtom(environmentId));
  const fetchStable = useStableCallback(
    (target: { environmentId: EnvironmentId; projectId: ProjectId; threadId?: ThreadId }) =>
      fetchStatus({
        environmentId: target.environmentId,
        input: {
          projectId: target.projectId,
          ...(target.threadId ? { threadId: target.threadId } : {}),
        },
      }),
  );
  const [status, setStatus] = useState<ProjectGraphifyStatusResult | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's graph health while the composer is mounted and the window is visible
  useEffect(() => {
    let live = true;
    const poll = async () => {
      if (!getDocumentActivity().visible) return;
      const result = await fetchStable({
        environmentId,
        projectId,
        ...(threadId ? { threadId } : {}),
      });
      if (live && result._tag === "Success") setStatus(result.value);
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS);
    const unsubscribe = subscribeDocumentActivity(() => void poll());
    return () => {
      live = false;
      clearInterval(timer);
      unsubscribe();
    };
  }, [fetchStable, environmentId, projectId, threadId]);

  if (status === null) return null;
  const { state, lastInjection } = status;
  const clickable = canRebuild && state !== "fresh" && state !== "rebuilding" && state !== "slow";
  const word = {
    fresh: gt`Graph`,
    rebuilding: gt`Rebuilding`,
    failed: gt`Graph failed`,
    missing: gt`No graph`,
    noCli: gt`No graphify`,
    slow: gt`Graph slow`,
  }[state];
  const hint = {
    fresh: gt`Graph context is added to every turn.`,
    rebuilding: gt`Rebuilding the graph.`,
    failed: gt`The last graph build failed. Click to rebuild.`,
    missing: gt`This project has no graph yet. Click to build one.`,
    noCli: gt`graphify is not installed or not on PATH. Click to check again.`,
    slow: gt`The graph is too slow to answer in 5 seconds, so turns skip it for 10 minutes.`,
  }[state];

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-composer-graphify-badge
            data-graphify-state={state}
            disabled={!clickable}
            onClick={() => {
              setStatus({ ...status, state: "rebuilding" });
              void rebuild({ environmentId, input: { projectId } });
            }}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-muted-foreground",
              clickable && "cursor-pointer hover:bg-accent hover:text-foreground",
              state === "failed" && "text-warning-foreground",
              size === "xs" ? "text-xs" : "text-sm",
            )}
          />
        }
      >
        <SonderMark state={MARK_STATES[state]} size={size === "xs" ? 12 : 14} />
        {word}
      </TooltipTrigger>
      <TooltipPopup>
        <div className="flex flex-col">
          <span>{hint}</span>
          {lastInjection ? (
            <span className="text-muted-foreground">
              {gt`+${{ tokens: lastInjection.tokens }} tokens from graph`}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
