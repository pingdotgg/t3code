import { useAtomValue } from "@effect/atom-react";
import type { DesktopLiveBuildState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { HammerIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  liveBuildAutoRestartAtom,
  restartIntoPendingBuild,
  upgradeFromSource,
  useDesktopLiveBuildState,
} from "../../state/desktopLiveBuild";
import { restartInterruptedThreadCountAtom } from "../../state/threads";
import { formatFullTimestamp } from "../../timestampFormat";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Rebuilds the app from its source checkout. Only in an app packaged to allow that. */
export function SidebarLiveBuildButton() {
  const state = useDesktopLiveBuildState();
  return state?.available ? <SidebarLiveBuildButtonContent state={state} /> : null;
}

const WORKING_STATUSES: ReadonlySet<string> = new Set([
  "pulling",
  "installing",
  "building",
  "restarting",
]);

function SidebarLiveBuildButtonContent({ state }: { readonly state: DesktopLiveBuildState }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const autoRestart = useAtomValue(liveBuildAutoRestartAtom);
  // Null while the tasks that run are not known.
  const interruptedThreads = useAtomValue(restartInterruptedThreadCountAtom);
  // Covers the confirmation too, where the app itself is idle.
  const [requesting, setRequesting] = useState(false);
  const working = WORKING_STATUSES.has(state.status);
  const restartWaiting = state.status === "restart-required";
  // A shell older than the web build it loads leaves the newer fields out.
  const behind = state.behind ?? 0;
  const upstream = state.upstream ?? "";
  const pullSkipped = state.pullSkipped ?? undefined;
  const label =
    state.status === "pulling"
      ? gt("Getting the latest source…")
      : state.status === "installing"
        ? gt("Installing dependencies…")
        : state.status === "building"
          ? gt("Building the latest source…")
          : state.status === "restarting"
            ? gt("Restarting the backend…")
            : restartWaiting
              ? gt("Restart the backend to finish the upgrade")
              : gt("Upgrade from source");
  const details = [
    // The rest of a failure is build output, which the failure toast already showed.
    state.message?.split("\n")[0],
    !restartWaiting
      ? undefined
      : !autoRestart
        ? gt("A built upgrade is waiting for a backend restart.")
        : interruptedThreads === 0
          ? gt("The backend restarts in a moment.")
          : gt(
              "The backend restarts by itself once the running tasks finish. Click to restart now.",
            ),
    behind > 0
      ? gt(
          "{count, plural, one {{count} new commit on {upstream}.} other {{count} new commits on {upstream}.}}",
          { count: behind, upstream },
        )
      : undefined,
    pullSkipped,
    state.active
      ? gt("Running the build from {time}.", {
          time: formatFullTimestamp(state.active.createdAt, timestampFormat),
        })
      : gt("Running the bundled version."),
    state.shellOutdated
      ? gt("Changes to the desktop shell (apps/desktop) still need a reinstall.")
      : undefined,
  ].filter((line) => line !== undefined && line !== "");

  const restartNow = async () => {
    // Nothing runs, so there is nothing to ask about.
    if (interruptedThreads !== 0) {
      const confirmed = await readLocalApi()?.dialogs.confirm(
        [gt("Restart the backend now?"), gt("Any running tasks will be interrupted.")].join("\n"),
      );
      if (!confirmed) return;
    }
    await restartIntoPendingBuild();
  };

  const upgrade = async () => {
    if (requesting || working) return;
    setRequesting(true);
    await (
      restartWaiting
        ? restartNow()
        : upgradeFromSource(() => appAtomRegistry.get(restartInterruptedThreadCountAtom) !== 0)
    ).catch(() => undefined);
    setRequesting(false);
  };

  return (
    <SidebarMenuItem className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={label}
              className="relative"
              aria-busy={working || undefined}
              aria-disabled={requesting || working || undefined}
              onClick={() => void upgrade()}
              size="icon"
            >
              {working ? (
                <LoaderCircleIcon className="animate-spin" />
              ) : (
                <HammerIcon
                  className={cn((restartWaiting || state.message !== null) && "text-warning")}
                />
              )}
              {!working && !restartWaiting && behind > 0 ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0.5 right-0.5 grid h-3 min-w-3 place-items-center rounded-full bg-primary px-0.5 text-4xs leading-none font-semibold text-primary-foreground tabular-nums"
                >
                  {behind > 9 ? "9+" : behind}
                </span>
              ) : null}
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
