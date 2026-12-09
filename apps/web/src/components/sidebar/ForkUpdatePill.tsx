import { useAtomValue } from "@effect/atom-react";
import type { ForkUpdaterState } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { CloudAlertIcon, CloudDownloadIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuItem } from "../ui/sidebar";
import { ForkUpdateMenu } from "./ForkUpdateMenu";
import {
  buildForkUpdateMenu,
  FORK_REBUILD_ROW_ID,
  FORK_UPSTREAM_ROW_ID,
  initialSelection,
  toggle,
  tooltipLabel as forkTooltipLabel,
} from "./forkUpdateMenu.logic";
import { useUpdateEverything } from "./useUpdateEverything";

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
  const messages = useMessages();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const restartForkUpdate = useAtomCommand(serverEnvironment.restartForkUpdate, {
    label: "fork update restart",
  });
  const canRestart = useAtomValue(
    serverEnvironment.restartForkUpdate.permissionAtom(environmentId),
  );

  // The app itself updates through the fork rebuild, never an upstream download, so no local version.
  const everything = useUpdateEverything(null);
  const [open, setOpen] = useState(false);
  const [alignOffset, setAlignOffset] = useState(0);
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set());
  const triggerRef = useRef<HTMLButtonElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps popover alignment in step with the trigger's DOM position while the sidebar resizes
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const update = () => {
      setAlignOffset(8 - trigger.getBoundingClientRect().left);
    };
    update();
    return observeResize(trigger, update);
  }, [open]);

  const isRebuilding = state.phase === "rebuilding";
  const isError = state.phase === "error";
  const forkReady = state.phase === "ready";
  const stageLabels = {
    merge: gt`Merging branches`,
    build: gt`Building`,
    prepare: gt`Preparing app`,
    package: gt`Packaging`,
    install: gt`Installing`,
    relaunch: gt`Relaunching`,
  } as const;
  const progressLabel = state.progress
    ? gt`${{ stage: stageLabels[state.progress.stage] }}, step ${{
        index: state.progress.stageIndex + 1,
      }} of ${{ count: state.progress.stageCount }}`
    : null;

  const menu = buildForkUpdateMenu(
    {
      fork: state,
      machines: everything.machines.map((machine) => ({
        environmentId: machine.environmentId,
        label: machine.label,
        hostedByThisApp: machine.hostedByThisApp,
        serverVersion: machine.serverConfig?.environment.serverVersion ?? null,
      })),
      localEnvironmentId: environmentId,
      servers: everything.servers,
      providerMachines: everything.providerMachines,
    },
    messages,
  );
  const rows = menu.flatMap((machine) => [...machine.t3Rows, ...machine.providerRows]);
  const providerCount = rows.filter((row) => row.kind === "provider").length;
  const serverCount = rows.filter((row) => row.kind === "server").length;

  const tooltipLabel = isRebuilding
    ? (progressLabel ?? gt`Rebuilding fork...`)
    : isError
      ? (state.error ?? gt`Fork update failed`)
      : forkTooltipLabel(
          {
            fork: state,
            providerCount,
            serverCount,
            otherSummary: everything.summary,
          },
          messages,
        );

  // Nothing to act on when the fork and every provider and server are up to date.
  if (state.phase === "idle" && menu.length === 0) return null;

  const rebuildFork = (fetchUpstream = false) => {
    if (environmentId === null || !canRestart) return;
    void restartForkUpdate({ environmentId, input: { fetchUpstream } });
  };

  const handleClick = () => {
    if (isRebuilding) return;
    // A failed rebuild retries straight away; anything else opens the update menu.
    if (isError) {
      rebuildFork();
    }
  };

  const handleOpenChange = (nextOpen: boolean, details: { cancel: () => void }) => {
    if (nextOpen && (isRebuilding || isError || menu.length === 0)) {
      details.cancel();
      return;
    }
    if (nextOpen) {
      const triggerLeft = triggerRef.current?.getBoundingClientRect().left;
      if (triggerLeft !== undefined) setAlignOffset(8 - triggerLeft);
      setSelection(initialSelection(menu));
    }
    setOpen(nextOpen);
  };

  const runSelectedUpdates = async () => {
    const selectedRows = rows.filter((row) => selection.has(row.id));
    const include = {
      provider: (rowEnvironmentId: typeof environmentId, instanceId: string) =>
        rowEnvironmentId !== null && selection.has(`provider:${rowEnvironmentId}:${instanceId}`),
      server: (rowEnvironmentId: typeof environmentId) =>
        rowEnvironmentId !== null && selection.has(`server:${rowEnvironmentId}`),
    };
    const hasProviderOrServerUpdates = selectedRows.some(
      (row) => row.kind === "provider" || row.kind === "server",
    );
    const rebuildSelected = selection.has(FORK_REBUILD_ROW_ID);
    const fetchUpstream = selection.has(FORK_UPSTREAM_ROW_ID);
    setOpen(false);
    if (hasProviderOrServerUpdates) await everything.run({ include });
    if (rebuildSelected) rebuildFork(fetchUpstream);
  };

  const updateButton = (
    <button
      type="button"
      data-slot="fork-update-button"
      data-fork-phase={state.phase}
      aria-label={tooltipLabel}
      aria-busy={isRebuilding}
      disabled={(forkReady || isError) && !canRestart}
      onClick={handleClick}
      ref={triggerRef}
      className={cn(
        "relative inline-flex size-7 items-center justify-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-64",
        isError
          ? "bg-error/10 text-error-foreground hover:bg-error/16"
          : isRebuilding
            ? "cursor-default bg-info text-white"
            : "bg-info text-white shadow-sm hover:bg-info/90",
      )}
    >
      {isRebuilding ? (
        <svg
          className={cn(
            "pointer-events-none absolute inset-0 size-7",
            !state.progress && "animate-spin motion-reduce:animate-none",
          )}
          viewBox="0 0 28 28"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.25"
          aria-hidden="true"
        >
          <circle cx="14" cy="14" r={RING_RADIUS} strokeOpacity="0.28" />
          <circle
            cx="14"
            cy="14"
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
            transform={state.progress ? "rotate(-90 14 14)" : undefined}
          />
        </svg>
      ) : null}
      {isError ? (
        <CloudAlertIcon className="size-4" />
      ) : (
        <CloudDownloadIcon className={cn("size-4", isRebuilding && "scale-85 opacity-90")} />
      )}
    </button>
  );

  return (
    <SidebarMenuItem className="ms-auto flex shrink-0 items-center">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <SharedTooltipTrigger
          label={tooltipLabel}
          align="end"
          disabled={open}
          render={<PopoverTrigger render={updateButton} />}
        />
        <PopoverPopup
          width="md"
          side="top"
          align="start"
          alignOffset={alignOffset}
          sideOffset={12}
          padding="none"
          initialFocus={false}
          aria-label={gt`Update`}
        >
          <ForkUpdateMenu
            machines={menu}
            selection={selection}
            onToggle={(id) => setSelection((current) => toggle(current, id))}
            onCancel={() => setOpen(false)}
            onUpdate={() => void runSelectedUpdates()}
          />
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
