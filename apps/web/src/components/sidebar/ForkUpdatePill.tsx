import { useAtomValue } from "@effect/atom-react";
import type { ForkUpdaterState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CloudAlertIcon, CloudDownloadIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const RING_RADIUS = 12.25;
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
  const [checking, setChecking] = useState(false);
  const checkProviderUpdates = useCheckProviderUpdates();
  const checkForkUpdate = useAtomCommand(serverEnvironment.checkForkUpdate, {
    label: "fork update check",
  });
  const restartForkUpdate = useAtomCommand(serverEnvironment.restartForkUpdate, {
    label: "fork update restart",
  });
  const canRestart = useAtomValue(
    serverEnvironment.restartForkUpdate.permissionAtom(environmentId),
  );

  const isReady = state.phase === "ready";
  const isRebuilding = state.phase === "rebuilding";
  const isError = state.phase === "error";
  const isBusy = checking || isRebuilding;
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
      : isReady
        ? gt`Restart to update`
        : checking
          ? gt`Checking for updates...`
          : gt`Check for updates`;

  const handleClick = () => {
    if (environmentId === null || isBusy) return;
    if (isReady || isError) {
      if (!canRestart) return;
      void restartForkUpdate({ environmentId, input: {} });
      return;
    }
    setChecking(true);
    void Promise.allSettled([
      checkProviderUpdates({ quiet: true }),
      checkForkUpdate({ environmentId, input: {} }),
    ]).then(() => {
      setChecking(false);
    });
  };

  return (
    <SidebarMenuItem className="ms-auto flex items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-slot="fork-update-button"
              data-fork-phase={state.phase}
              aria-label={tooltipLabel}
              aria-busy={isBusy}
              disabled={isBusy || ((isReady || isError) && !canRestart)}
              onClick={handleClick}
              className={cn(
                "relative inline-flex size-7 items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isReady
                  ? "bg-info text-white shadow-sm hover:bg-info/90"
                  : isRebuilding
                    ? "bg-info text-white"
                    : isError
                      ? "bg-error/10 text-error-foreground hover:bg-error/16"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {isRebuilding ? (
                <svg
                  className={cn(
                    "pointer-events-none absolute inset-0 size-full",
                    !state.progress && "animate-spin motion-reduce:animate-none",
                  )}
                  viewBox="0 0 28 28"
                  aria-hidden="true"
                >
                  <circle
                    cx="14"
                    cy="14"
                    r={RING_RADIUS}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity="0.28"
                    strokeWidth="2.25"
                  />
                  <circle
                    cx="14"
                    cy="14"
                    r={RING_RADIUS}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.25"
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
                        : "24 58"
                    }
                    transform={state.progress ? "rotate(-90 14 14)" : undefined}
                  />
                </svg>
              ) : null}
              {isError ? (
                <CloudAlertIcon className="size-4" />
              ) : (
                <CloudDownloadIcon
                  className={cn("size-4", isRebuilding && "scale-85 opacity-90")}
                />
              )}
            </button>
          }
        />
        <TooltipPopup side="top" align="end">
          {tooltipLabel}
        </TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}
