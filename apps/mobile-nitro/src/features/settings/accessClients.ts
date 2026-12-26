import { useAtomValue } from "@effect/atom-react";
import {
  type AccessClientRow,
  type AccessEnvironment,
  buildAccessClientRows,
  createAccessEnvironmentsAtom,
  type DeviceRevocation,
  deviceRevocationFailure,
  hasOpenAccessLinks,
  otherClientsRevocationCopy,
  otherClientsRevocationFailure,
  refreshAccessEnvironment,
  revokeDevice,
  revokeOnEnvironments,
  waitingDevicesNote,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { forgetEndedPairingLinks } from "@t3tools/client-runtime/created-pairing-links";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { authEnvironment } from "../../state/auth.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, readEnvironmentScope } from "../../state/server.ts";
import { alert, confirmAlert, showAlert } from "../../ui/uikit.ts";
import { reviewWaitingConnectDevice } from "../connection/ConnectDeviceApprovalCoordinator.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

export const CLIENT_ICONS: Record<AccessClientRow["deviceType"], string> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

const accessReads = {
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
};

export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  ...accessReads,
});

/** The clients of the environments the Settings filter shows, or of `everywhere`, as one list. */
export function useAccessClients(everywhere = false) {
  const m = useMessages();
  const { selectedIds } = useSettingsScopeFilter();
  const all = useAtomValue(accessEnvironmentsAtom);
  const environments =
    everywhere || selectedIds === null
      ? all
      : all.filter(({ environmentId }) => selectedIds.has(environmentId));
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const minuteMs = useNowMinuteMs();
  // Reads 0 while the page is covered or no link is counting down.
  const secondMs = useSecondClock(useIsFocused() && hasOpenAccessLinks(environments));
  const nowMs = secondMs || minuteMs;
  useForgetEndedPairingLinks(nowMs);
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, m),
  };
}

/** Drops the codes of links made here that were used, revoked or have expired. */
export function useForgetEndedPairingLinks(nowMs: number) {
  const environments = useAtomValue(accessEnvironmentsAtom);
  useEffect(() => {
    forgetEndedPairingLinks(appAtomRegistry, (environmentId) => {
      const readable = environments.some(
        (environment) =>
          environment.environmentId === environmentId && environment.read === "ready",
      );
      const event = readable
        ? AsyncResult.getOrElse(
            appAtomRegistry.get(authEnvironment.accessChanges({ environmentId, input: null })),
            () => null,
          )
        : null;
      return {
        snapshot: event?.type === "snapshot" ? event.payload : null,
        serverNowMs: toServerClock(environmentId, nowMs),
      };
    });
  }, [environments, nowMs]);
}

export const refreshAccess = (environmentId: EnvironmentId) =>
  refreshAccessEnvironment(appAtomRegistry, accessReads, environmentId);

const revokeChecks = {
  isConnected: (environmentId: EnvironmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.connection
      .phase === "connected",
  canWrite: (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthAccessWriteScope),
};

/** Revokes a device on `environments`, then offers to try again only where that failed. */
export async function runDeviceRevoke(
  revocation: DeviceRevocation,
  environments: ReadonlyArray<AccessEnvironment>,
  done: () => void,
): Promise<void> {
  const outcome = await revokeDevice(revocation, environments, {
    ...revokeChecks,
    revoke: (environmentId, proofKeyThumbprint) =>
      runAtomCommand(
        appAtomRegistry,
        authEnvironment.revokeConnectDevice,
        { environmentId, input: { proofKeyThumbprint } },
        { reportFailure: false },
      ),
  });
  const failure = deviceRevocationFailure(outcome, revocation.name, mNow);
  if (failure === null) {
    done();
    return;
  }
  const pressed = await showAlert(failure.title, failure.message, [
    { title: mNow(msg("Close")), style: "cancel" },
    { title: mNow(msg("Try again")), style: "default" },
  ]);
  if (pressed === 1) {
    await runDeviceRevoke(
      revocation,
      outcome.failed.map(({ environment }) => environment),
      done,
    );
  }
}

/** Asks, then signs every other client out of `environments`; what fails can be tried again. */
export async function confirmRevokeOthers(
  environments: ReadonlyArray<AccessEnvironment>,
  onBusy: (busy: boolean) => void,
): Promise<void> {
  const confirmed = await confirmAlert({
    ...otherClientsRevocationCopy(environments, mNow),
    confirmTitle: mNow(msg("Sign out")),
    destructive: true,
  });
  if (!confirmed) return;
  const run = async (targets: ReadonlyArray<AccessEnvironment>): Promise<void> => {
    onBusy(true);
    const outcome = await revokeOnEnvironments(targets, {
      ...revokeChecks,
      revoke: (environmentId) =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeOtherClients,
          { environmentId, input: null },
          { reportFailure: false },
        ),
    });
    onBusy(false);
    const failure = otherClientsRevocationFailure(outcome, mNow);
    if (failure === null) return;
    const pressed = await showAlert(failure.title, failure.message, [
      { title: mNow(msg("Close")), style: "cancel" },
      { title: mNow(msg("Try again")), style: "default" },
    ]);
    if (pressed === 1) await run(outcome.failed.map(({ environment }) => environment));
  };
  await run(environments);
}

/** Asks about a device that waits for approval, or says why it can't be answered here. */
export function reviewAccessRequest({ name, link, places }: AccessClientRow): void {
  const environment = places[0]?.environment;
  if (link === null || environment === undefined) return;
  const { environmentId, label } = environment;
  const note = waitingDevicesNote(environment);
  if (note !== null) {
    const code = link.connectDeviceRequest?.verificationCode ?? "";
    alert(name, [mNow(msg`Code ${{ code }}`), mNow(note)].join("\n\n"));
    return;
  }
  const event = AsyncResult.getOrElse(
    appAtomRegistry.get(authEnvironment.accessChanges({ environmentId, input: null })),
    () => null,
  );
  reviewWaitingConnectDevice({
    environmentId,
    environmentLabel: label,
    pairingLinks: event?.type === "snapshot" ? event.payload.pairingLinks : [],
    pairingLinkId: link.id,
  });
}
