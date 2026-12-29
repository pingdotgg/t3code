import { T, useGT, useMessages, plural, part } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { refusedUpdateReason, type ServerUpdateState } from "@t3tools/client-runtime/state/server";
import { useState } from "react";

import { environmentIdsKey } from "~/state/environmentAtomList";
import type { EnvironmentPresentation } from "~/state/environments";
import { environmentScheduledUpdatesAtom, environmentUpdateStatesAtom } from "~/state/server";
import {
  buildVersionMismatchDismissalKey,
  dismissServerUpdateFailure,
  dismissVersionMismatch,
  isServerUpdateFailureDismissed,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import {
  ServerUpdateAction,
  ServerUpdateErrorText,
  ServerUpdateProgress,
  ServerUpdatesAction,
} from "../ServerUpdateAction";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ComposerServerUpdateIcon } from "./ComposerServerUpdateStatus";

export function useAutoBalanceUpdateBanner(
  environments: readonly EnvironmentPresentation[],
): ComposerBannerStackItem | null {
  const gt = useGT();
  const m = useMessages();
  const environmentIds = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const updateStates = useAtomValue(environmentUpdateStatesAtom(environmentIds));
  const scheduledUpdates = useAtomValue(environmentScheduledUpdatesAtom(environmentIds));
  const states = environments.flatMap((environment, index) => {
    const state = updateStates[index];
    // The sidebar shows an update that waits for threads, with its actions.
    return state && scheduledUpdates[index] == null ? [{ environment, state }] : [];
  });
  const [dismissedNotices, setDismissedNotices] = useState<ReadonlySet<string | ServerUpdateState>>(
    () => new Set(),
  );
  const machines = states.flatMap(({ environment, state }) => {
    const mismatch = resolveServerConfigVersionMismatch(environment.serverConfig, m);
    const dismissKey = mismatch
      ? buildVersionMismatchDismissalKey(environment.environmentId, mismatch)
      : null;
    if (
      state.status === "idle"
        ? !mismatch ||
          (dismissKey !== null && dismissedNotices.has(dismissKey)) ||
          isVersionMismatchDismissed(dismissKey)
        : dismissedNotices.has(state) || isServerUpdateFailureDismissed(state)
    )
      return [];
    const selfUpdate = resolveServerSelfUpdateCapability(environment.serverConfig);
    const desktopAppUpdate = supportsDesktopAppUpdate(environment.serverConfig);
    const targetVersion = state.status === "idle" ? mismatch!.clientVersion : state.targetVersion;
    return [
      {
        environmentId: environment.environmentId,
        serverLabel: environment.label,
        selfUpdate,
        installation: environment.serverConfig?.environment.capabilities.serverInstallation,
        desktopAppUpdate,
        targetVersion,
        refusal: refusedUpdateReason(environment.serverConfig, targetVersion),
        connected: environment.connection.phase === "connected",
        remoteUpdate: selfUpdate !== null && (selfUpdate !== "desktop-managed" || desktopAppUpdate),
        state,
        dismissKey,
      },
    ];
  });
  if (machines.length === 0) return null;

  const running = machines.filter((machine) => machine.state.status === "running").length;
  const failed = machines.filter((machine) => machine.state.status === "failed").length;
  const manual = machines.filter((machine) => !machine.remoteUpdate).length;
  const targets = machines.filter(
    (machine) =>
      machine.connected &&
      machine.remoteUpdate &&
      machine.refusal === null &&
      machine.state.status !== "running",
  );
  const count = running || failed || machines.length;
  const status = running ? "running" : failed ? "failed" : "idle";
  const title = running
    ? gt`${plural(
        { count },
        {
          one: part`Updating ${{ count }} machine`,
          other: part`Updating ${{ count }} machines`,
        },
      )}`
    : failed
      ? gt`${plural(
          { count },
          {
            one: part`Could not update ${{ count }} machine`,
            other: part`Could not update ${{ count }} machines`,
          },
        )}`
      : gt`${plural(
          { count },
          {
            one: part`Update available for ${{ count }} machine`,
            other: part`Update available for ${{ count }} machines`,
          },
        )}`;
  return {
    id: `auto-balance-server-updates-${dismissedNotices.size}`,
    variant: failed ? "error" : "default",
    group: "environment",
    icon: <ComposerServerUpdateIcon status={status} />,
    title: (
      <Popover>
        <PopoverTrigger
          render={<InlineButton />}
          className="max-w-full"
          aria-label={gt`${{ title }}. View machines`}
        >
          <span className="min-w-0 truncate">{title}</span>
        </PopoverTrigger>
        <PopoverPopup side="top" align="start" width="md">
          <div className="space-y-3 text-xs">
            {machines.map((machine) => (
              <div key={machine.environmentId} className="space-y-1">
                <div className="font-medium">{machine.serverLabel}</div>
                {machine.state.status !== "idle" ? (
                  <ServerUpdateProgress state={machine.state} />
                ) : !machine.remoteUpdate ? (
                  <>
                    <div className="text-muted-foreground">
                      <T>Manual update required</T>
                    </div>
                    <ServerUpdateAction {...machine} />
                  </>
                ) : machine.refusal !== null ? (
                  <div className="text-muted-foreground">
                    <ServerUpdateErrorText message={machine.refusal} />
                  </div>
                ) : (
                  <div className="text-muted-foreground">
                    {machine.connected
                      ? gt`Ready to update to ${{ version: machine.targetVersion }}`
                      : gt`Reconnect this machine to update`}
                  </div>
                )}
              </div>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
    ),
    description:
      manual > 0
        ? gt`${plural(
            { manual },
            {
              one: part`${{ manual }} needs a manual update`,
              other: part`${{ manual }} need a manual update`,
            },
          )}`
        : undefined,
    actions:
      running === 0 && targets.length > 0 ? (
        <ServerUpdatesAction
          targets={targets}
          variant="ghost"
          label={
            failed > 0
              ? gt({ context: "verb, retries the server updates" })`Retry`
              : targets.length === machines.length
                ? gt`Update all`
                : gt`${plural(
                    { count: targets.length },
                    {
                      one: part`Update ${{ count: targets.length }} machine`,
                      other: part`Update ${{ count: targets.length }} machines`,
                    },
                  )}`
          }
        />
      ) : undefined,
    dismissLabel: gt`Dismiss update notice`,
    ...(running
      ? {}
      : {
          onDismiss: () => {
            const next = new Set(dismissedNotices);
            for (const { state, dismissKey } of machines) {
              dismissServerUpdateFailure(state);
              dismissVersionMismatch(dismissKey);
              if (dismissKey) next.add(dismissKey);
              if (state.status === "failed") next.add(state);
            }
            setDismissedNotices(next);
          },
        }),
  };
}
