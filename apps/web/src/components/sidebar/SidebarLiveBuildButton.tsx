import type { DesktopLiveBuildState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { HammerIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { upgradeFromSource, useDesktopLiveBuildState } from "../../state/desktopLiveBuild";
import { formatFullTimestamp } from "../../timestampFormat";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Rebuilds the app from its source checkout. Only in an app packaged to allow that. */
export function SidebarLiveBuildButton() {
  const state = useDesktopLiveBuildState();
  return state?.available ? <SidebarLiveBuildButtonContent state={state} /> : null;
}

function SidebarLiveBuildButtonContent({ state }: { readonly state: DesktopLiveBuildState }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  // Covers the confirmation too, where the app itself is idle.
  const [requesting, setRequesting] = useState(false);
  const working = state.status === "building" || state.status === "restarting";
  const label =
    state.status === "building"
      ? gt("Building the latest source…")
      : state.status === "restarting"
        ? gt("Restarting the backend…")
        : gt("Upgrade from source");
  const details = [
    // The rest of a failure is build output, which the failure toast already showed.
    state.message?.split("\n")[0],
    state.status === "restart-required"
      ? gt("A built upgrade is waiting for a backend restart.")
      : undefined,
    state.active
      ? gt("Running the build from {time}.", {
          time: formatFullTimestamp(state.active.createdAt, timestampFormat),
        })
      : gt("Running the bundled version."),
    state.shellOutdated
      ? gt("Changes to the desktop shell (apps/desktop) still need a reinstall.")
      : undefined,
  ].filter((line) => line !== undefined && line !== "");

  const upgrade = async () => {
    if (requesting || working) return;
    setRequesting(true);
    await upgradeFromSource(
      async () =>
        (await readLocalApi()?.dialogs.confirm(
          [
            gt("The new build changes the backend. Restart the backend now?"),
            gt("Any running tasks will be interrupted."),
          ].join("\n"),
        )) ?? false,
    );
    setRequesting(false);
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={label}
              aria-busy={working || undefined}
              aria-disabled={requesting || working || undefined}
              onClick={() => void upgrade()}
              size="icon"
            >
              {working ? (
                <LoaderCircleIcon className="animate-spin" />
              ) : (
                <HammerIcon
                  className={cn(
                    (state.status === "restart-required" || state.message !== null) &&
                      "text-warning",
                  )}
                />
              )}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="top">
          <div className="text-left">
            <div className="font-medium">{label}</div>
            {details.map((line) => (
              <div key={line} className="text-muted-foreground">
                {line}
              </div>
            ))}
          </div>
        </TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}
