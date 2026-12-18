import { useAtomValue } from "@effect/atom-react";
import { providerUpdateWaitMessage } from "@t3tools/client-runtime/contract-labels";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isProviderUpdateCancellable,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { environmentIdsKey } from "~/state/environmentAtomList";
import {
  environmentProvidersListAtom,
  environmentUpdateStatesAtom,
  serverEnvironment,
} from "~/state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { collectWaitingUpdateProviders } from "../ProviderUpdateLaunchNotification.logic";
import { useServerUpdate } from "../ServerUpdateAction";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  describeUpdateCapsule,
  formatUpdateElapsed,
  RUN_STATUS_LABELS,
  resolveRestoredRetry,
  resolveUpdateRunMachineStatus,
  type UpdateEverythingMachine,
  type UpdateEverythingRun,
  type UpdateRunLocalState,
  type UpdateRunMachineView,
} from "./updateEverything.logic";
import {
  dismissSettledUpdateRunMachines,
  postponeUpdateRestart,
  retryFailedUpdateRunServers,
} from "./updateEverythingRun";

function useNow(intervalMs: number | null): number {
  const step = intervalMs ?? 60_000;
  const subscribe = (onChange: () => void) => {
    if (intervalMs === null) return () => {};
    const timer = setInterval(onChange, intervalMs);
    return () => clearInterval(timer);
  };
  return useSyncExternalStore(subscribe, () => Math.floor(Date.now() / step) * step);
}

interface UpdateRunMachineRowView extends UpdateRunMachineView {
  readonly waitingProviders: ReadonlyArray<ServerProvider>;
}

function useUpdateRunMachineViews(
  run: UpdateEverythingRun,
  current: ReadonlyArray<UpdateEverythingMachine>,
): ReadonlyArray<UpdateRunMachineRowView> {
  const m = useMessages();
  const idsKey = environmentIdsKey(run.machines.map(({ environmentId }) => environmentId));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(idsKey));
  const providersByMachine = useAtomValue(environmentProvidersListAtom(idsKey));
  return run.machines.map((machine, index) => ({
    machine,
    status: resolveUpdateRunMachineStatus(machine, run.phase, updateStates[index]!),
    restoredRetry: resolveRestoredRetry(machine, current, m),
    waitingProviders: collectWaitingUpdateProviders(providersByMachine[index] ?? []),
  }));
}

function restartSecondsLeft(run: UpdateEverythingRun, now: number): number | null {
  return run.phase === "countdown" && run.restartAt !== null
    ? Math.max(0, Math.ceil((run.restartAt - now) / 1000))
    : null;
}

function localStatusLabel(
  run: UpdateEverythingRun,
  local: UpdateRunLocalState,
  now: number,
  resolve: MessageResolver,
) {
  const seconds = restartSecondsLeft(run, now);
  if (seconds !== null) return resolve(msg`restarts in ${{ seconds }}s`);
  if (run.phase === "installing") return resolve(msg("restarting"));
  if (local?.status === "downloading") {
    return local.percent === null
      ? resolve(msg("downloading"))
      : resolve(msg`downloading ${{ percent: Math.floor(local.percent) }}%`);
  }
  return resolve(msg("restarts after the servers"));
}

export function SidebarUpdateCapsule({
  run,
  current,
  local,
  icon,
  onRestart,
}: {
  readonly run: UpdateEverythingRun;
  /** Every server as it is now, to rebuild the retry of a row restored after a relaunch. */
  readonly current: ReadonlyArray<UpdateEverythingMachine>;
  readonly local: UpdateRunLocalState;
  readonly icon: ReactNode;
  readonly onRestart?: () => Promise<void>;
}) {
  const machines = useUpdateRunMachineViews(run, current);
  const hasActiveMachine = machines.some(
    ({ status }) => status !== "done" && status !== "failed" && status !== "waiting",
  );
  const now = useNow(run.phase === "countdown" ? 1_000 : hasActiveMachine ? 30_000 : null);
  const gt = useGT();
  const m = useMessages();
  const view = describeUpdateCapsule(run, machines, local, now, m);
  const updateServer = useServerUpdate();
  const manageableIds = useEnvironmentsWithScope(run.machines, AuthProvidersManageScope);
  const cancelProviderUpdate = useAtomCommand(serverEnvironment.cancelProviderUpdate, {
    reportFailure: false,
  });
  const [cancellingKeys, setCancellingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const failed = machines.some(({ status }) => status === "failed");
  const settled = !hasActiveMachine && run.localVersion === null;
  const restartSeconds = restartSecondsLeft(run, now);
  const compactCountdown = restartSeconds === null ? null : m(msg`${{ seconds: restartSeconds }}s`);

  const handleCancelProviderUpdate = async (
    environmentId: EnvironmentId,
    provider: ServerProvider,
  ) => {
    const key = `${environmentId}:${provider.instanceId}`;
    if (cancellingKeys.has(key) || !readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
      return;
    }
    setCancellingKeys((previous) => new Set(previous).add(key));
    const result = await cancelProviderUpdate({
      environmentId,
      input: { provider: provider.driver, instanceId: provider.instanceId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not cancel ${{ provider: PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver }} update`,
          description:
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt`The provider update could not be cancelled.`,
        }),
      );
    }
    setCancellingKeys((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  };

  const actionLabel =
    view.action === "later" ? gt`Later` : view.action === "retry" ? gt`Retry` : gt`Dismiss`;
  const runAction = () => {
    if (view.action === "later") postponeUpdateRestart();
    else if (view.action === "retry") {
      retryFailedUpdateRunServers(
        updateServer,
        new Map(
          machines.flatMap(({ machine, restoredRetry }) =>
            restoredRetry === null ? [] : [[machine.environmentId, restoredRetry] as const],
          ),
        ),
        m,
      );
    } else dismissSettledUpdateRunMachines();
  };

  return (
    <Popover>
      <div
        className={cn(
          "relative ml-auto flex h-8 w-8 shrink-0 items-center justify-end rounded-full bg-sidebar-control-surface text-sidebar-foreground transition-[width] duration-200 ease-out motion-reduce:transition-none @min-[5rem]/sidebar-update:w-full",
          view.tone === "slow" && "ring-1 ring-warning/40 ring-inset",
          view.tone === "failed" && "ring-1 ring-destructive/40 ring-inset",
        )}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={
                view.slow ? `${view.label} ${view.slow.status} ${view.slow.elapsed}` : view.label
              }
              className="absolute inset-0 cursor-pointer rounded-full outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset"
            />
          }
        />
        <span className="pointer-events-none relative hidden min-w-0 flex-1 truncate pl-3 text-xs transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none @min-[5rem]/sidebar-update:block">
          {compactCountdown !== null ? (
            // The seconds start at zero width. If the label wraps to the clipped second line,
            // the seconds fill the first line.
            <span className="flex h-lh flex-wrap overflow-hidden tabular-nums">
              <span aria-hidden="true" className="min-w-0 flex-1 overflow-hidden">
                {compactCountdown}
              </span>
              <span className="min-w-max basis-full">{view.label}</span>
            </span>
          ) : (
            <span className={cn(view.tone === "failed" && "text-destructive")}>{view.label}</span>
          )}
          {view.slow ? (
            <span className="text-warning tabular-nums"> {view.slow.elapsed}</span>
          ) : null}
        </span>
        {view.action !== null ? (
          <button
            type="button"
            className={cn(
              "relative hidden shrink-0 cursor-pointer pr-3 pl-1.5 text-xs underline decoration-muted-foreground/60 underline-offset-3 hover:decoration-current transition-opacity duration-200 ease-out starting:opacity-0 motion-reduce:transition-none @min-[5rem]/sidebar-update:block",
              // Reserve 2.25rem for the seconds and their padding.
              restartSeconds !== null &&
                "max-w-[calc(100%-2.25rem)] truncate @max-[6rem]/sidebar-update:pr-2 @max-[6rem]/sidebar-update:pl-1",
            )}
            onClick={runAction}
          >
            {actionLabel}
          </button>
        ) : null}
        <span
          className={cn(
            "pointer-events-none relative grid size-8 shrink-0 place-items-center",
            view.action !== null && "@min-[5rem]/sidebar-update:hidden",
            restartSeconds !== null &&
              "rounded-full text-xs font-medium tabular-nums ring-1 ring-current/22 ring-inset",
          )}
        >
          {compactCountdown ?? icon}
        </span>
      </div>
      <PopoverPopup side="top" align="end" padding="compact" width="sm">
        <div className="flex flex-col gap-1 text-xs">
          {run.localVersion !== null ? (
            <div className="flex items-center justify-between gap-3">
              <span>
                <T>This app</T>
              </span>
              <span className="text-muted-foreground tabular-nums">
                {localStatusLabel(run, local, now, m)}
              </span>
            </div>
          ) : onRestart ? (
            <div className="flex items-center justify-between gap-3">
              <span>
                <T>This app</T>
              </span>
              <Button size="xs" variant="outline" onClick={() => void onRestart()}>
                <T>Restart to update</T>
              </Button>
            </div>
          ) : null}
          {machines.map(({ machine, status, waitingProviders }) => (
            <div key={machine.environmentId} className="flex min-w-0 flex-col gap-1">
              <div className="flex items-center justify-between gap-3">
                <span className="truncate">{machine.label}</span>
                <span
                  className={cn(
                    "shrink-0 tabular-nums",
                    status === "failed" ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {m(RUN_STATUS_LABELS[status])}
                  {status !== "done" && status !== "failed" && status !== "waiting"
                    ? ` ${formatUpdateElapsed(now - machine.startedAt, m)}`
                    : ""}
                </span>
              </div>
              {status === "providers"
                ? waitingProviders.map((provider) => {
                    const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
                    const canCancel =
                      isProviderUpdateCancellable(provider.updateState) &&
                      manageableIds.has(machine.environmentId);
                    const cancelKey = `${machine.environmentId}:${provider.instanceId}`;
                    const waitMessage = providerUpdateWaitMessage(provider.updateState, m);
                    return (
                      <div
                        key={provider.instanceId}
                        className="flex items-start justify-between gap-2 text-muted-foreground"
                      >
                        <span className="min-w-0 break-words">
                          {waitMessage ? `${providerName}: ${waitMessage}` : providerName}
                        </span>
                        {canCancel ? (
                          <Button
                            type="button"
                            size="micro"
                            variant="outline"
                            aria-label={gt`Cancel ${{ provider: providerName }} update`}
                            disabled={cancellingKeys.has(cancelKey)}
                            onClick={() =>
                              void handleCancelProviderUpdate(machine.environmentId, provider)
                            }
                          >
                            <T>Cancel</T>
                          </Button>
                        ) : null}
                      </div>
                    );
                  })
                : null}
              {machine.failure !== null ? (
                <span className="break-words text-muted-foreground">{machine.failure}</span>
              ) : null}
            </div>
          ))}
          {view.action !== null ? (
            <div className="mt-1 flex justify-end gap-1">
              <Button size="xs" variant="outline" onClick={runAction}>
                {actionLabel}
              </Button>
              {settled && failed && view.action !== "dismiss" ? (
                <Button size="xs" variant="ghost" onClick={dismissSettledUpdateRunMachines}>
                  <T>Dismiss</T>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
