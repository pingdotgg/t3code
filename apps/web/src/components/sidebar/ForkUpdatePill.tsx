import { useAtomValue } from "@effect/atom-react";
import type { ForkUpdaterState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CloudAlertIcon, CloudDownloadIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const RING_RADIUS = 10.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function useForkUpdaterState(): ForkUpdaterState | null {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const query = useEnvironmentQuery(
    environmentId !== null ? serverEnvironment.forkUpdaterLive({ environmentId, input: {} }) : null,
  );
  return query.data ?? null;
}

export function ForkUpdatePill({ state }: { readonly state: ForkUpdaterState }) {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const restartForkUpdate = useAtomCommand(serverEnvironment.restartForkUpdate, {
    label: "fork update restart",
  });
  const canRestart = useAtomValue(
    serverEnvironment.restartForkUpdate.permissionAtom(environmentId),
  );

  const isRebuilding = state.phase === "rebuilding";
  const isError = state.phase === "error";
  const stageLabels = {
    merge: gt`Merging branches`,
    build: gt`Building`,
    prepare: gt`Preparing app`,
    package: gt`Packaging`,
    install: gt`Installing`,
    relaunch: gt`Relaunching`,
  } as const;
  const progressLabel = state.progress
    ? gt`${{ stage: stageLabels[state.progress.stage] }} · ${{
        index: state.progress.stageIndex + 1,
      }} of ${{ count: state.progress.stageCount }}`
    : null;

  const tooltipLabel = isRebuilding
    ? (progressLabel ?? gt`Rebuilding fork...`)
    : isError
      ? (state.error ?? gt`Fork update failed`)
      : gt`Restart to update`;

  // Nothing to act on when up to date, so the pill only appears for ready, rebuilding, or error.
  if (state.phase === "idle") return null;

  const handleClick = () => {
    if (environmentId === null || isRebuilding || !canRestart) return;
    void restartForkUpdate({ environmentId, input: {} });
  };

  return (
    <SidebarMenuItem className="ms-auto shrink-0">
      <SharedTooltipTrigger
        label={tooltipLabel}
        align="end"
        render={
          <SidebarMenuButton
            size="icon"
            data-slot="fork-update-button"
            data-fork-phase={state.phase}
            aria-label={tooltipLabel}
            aria-busy={isRebuilding}
            disabled={!isRebuilding && !canRestart}
            onClick={handleClick}
            className={cn(isRebuilding && "cursor-default")}
          >
            {/* A span, not a bare svg: the button recolors direct svg children to the muted icon color. */}
            <span
              className={cn(
                "relative flex size-6 items-center justify-center",
                isError ? "text-error-foreground" : "text-info",
              )}
            >
              {isRebuilding ? (
                <svg
                  className={cn(
                    "pointer-events-none absolute inset-0 size-6",
                    !state.progress && "animate-spin motion-reduce:animate-none",
                  )}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r={RING_RADIUS} strokeOpacity="0.28" />
                  <circle
                    cx="12"
                    cy="12"
                    r={RING_RADIUS}
                    strokeLinecap="round"
                    className={
                      state.progress
                        ? "transition-[stroke-dasharray] ease-linear motion-reduce:transition-none"
                        : undefined
                    }
                    style={state.progress ? { transitionDuration: "5000ms" } : undefined}
                    strokeDasharray={
                      state.progress
                        ? `${state.progress.fraction * RING_CIRCUMFERENCE} ${RING_CIRCUMFERENCE}`
                        : `${RING_CIRCUMFERENCE / 3} ${RING_CIRCUMFERENCE}`
                    }
                    transform={state.progress ? "rotate(-90 12 12)" : undefined}
                  />
                </svg>
              ) : null}
              {isError ? (
                <CloudAlertIcon className="size-4" />
              ) : (
                <CloudDownloadIcon className={isRebuilding ? "size-3" : "size-4"} />
              )}
            </span>
          </SidebarMenuButton>
        }
      />
    </SidebarMenuItem>
  );
}
