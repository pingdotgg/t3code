import { useAtomValue } from "@effect/atom-react";
import type { ForkUpdaterState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CloudDownloadIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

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
  const isBusy = checking || isRebuilding;

  const tooltipLabel = isRebuilding
    ? gt`Rebuilding fork...`
    : isReady
      ? gt`Restart to update`
      : checking
        ? gt`Checking for updates...`
        : gt`Check for updates`;

  const handleClick = () => {
    if (environmentId === null || isBusy) return;
    if (isReady) {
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
              disabled={isBusy || (isReady && !canRestart)}
              onClick={handleClick}
              className={cn(
                "relative inline-flex size-7 items-center justify-center rounded-full border border-transparent transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isReady
                  ? "bg-info text-info-foreground shadow-sm hover:bg-info/90"
                  : isRebuilding
                    ? "bg-info/85 text-info-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {isRebuilding ? (
                <svg
                  className="pointer-events-none absolute -inset-px size-[30px]"
                  viewBox="0 0 30 30"
                  aria-hidden="true"
                >
                  <circle
                    cx="15"
                    cy="15"
                    r="13"
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity="0.24"
                    strokeWidth="2"
                  />
                  <circle
                    cx="15"
                    cy="15"
                    r="13"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeDasharray="24 60"
                    className="origin-center animate-spin motion-reduce:animate-none"
                  />
                </svg>
              ) : null}
              <CloudDownloadIcon className={cn("size-4", isRebuilding && "scale-85 opacity-90")} />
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
