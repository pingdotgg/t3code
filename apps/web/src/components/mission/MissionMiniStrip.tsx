import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { SonderMark } from "../sonder/SonderMark";
import { shellMarkState, SONDER_WARN_PERCENT } from "../sonder/sonderMark.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { MissionEntry } from "./mission.logic";
import { MissionApprovals } from "./MissionApproval";
import { MissionUserInputs } from "./MissionUserInput";

const EXPANDED_PANEL = "w-full border-t-0 px-1 py-1";

function ContextBar({ percent }: { percent: number | null }) {
  const clamped = Math.min(100, Math.max(0, percent ?? 0));
  return (
    <span
      aria-hidden="true"
      className="block h-0.5 w-5 overflow-hidden rounded-full bg-foreground/15"
    >
      <span
        className={cn(
          "block h-full rounded-full",
          clamped >= SONDER_WARN_PERCENT ? "bg-warning" : "bg-foreground",
        )}
        style={{ width: `${clamped}%` }}
      />
    </span>
  );
}

/** One thread mark per row; a thread that needs the user opens its approval or question below. */
export function MissionMiniStrip(props: {
  entries: ReadonlyArray<MissionEntry>;
  projectTitle: (thread: EnvironmentThreadShell) => string;
  onOpen: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {props.entries.map(({ thread, group }) => {
        const threadRef = { environmentId: thread.environmentId, threadId: thread.id };
        const project = props.projectTitle(thread);
        const percent = thread.contextPercent ?? null;
        return (
          <li key={`${thread.environmentId}:${thread.id}`} className="flex flex-col items-center">
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={project === "" ? thread.title : `${thread.title}, ${project}`}
                    className={cn(
                      "flex w-full flex-col items-center gap-1 rounded-md py-1.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      group === "failed" && "text-destructive",
                    )}
                    onClick={() => props.onOpen(thread)}
                  />
                }
              >
                <SonderMark state={shellMarkState(thread)} size={20} />
                <ContextBar percent={percent} />
              </TooltipTrigger>
              <TooltipPopup side="right">
                <span className="flex flex-col">
                  <span className="font-medium">{thread.title}</span>
                  {project === "" ? null : <span className="text-muted-foreground">{project}</span>}
                  {percent === null ? null : (
                    <span className="text-muted-foreground">
                      {gt`Context ${{ percent: Math.round(percent) }}%`}
                    </span>
                  )}
                </span>
              </TooltipPopup>
            </Tooltip>
            {group === "needs" && thread.hasPendingApprovals ? (
              <MissionApprovals
                threadRef={threadRef}
                className={EXPANDED_PANEL}
                onOpen={() => props.onOpen(thread)}
              />
            ) : null}
            {group === "needs" && thread.hasPendingUserInput ? (
              <MissionUserInputs
                threadRef={threadRef}
                className={EXPANDED_PANEL}
                onOpen={() => props.onOpen(thread)}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
