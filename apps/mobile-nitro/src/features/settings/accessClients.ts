import { useAtomValue } from "@effect/atom-react";
import {
  type AccessClientRow,
  type AccessEnvironment,
  buildAccessClientRows,
  createAccessEnvironmentsAtom,
  type DeviceRevocation,
  deviceRevocationFailure,
  revokeDevice,
} from "@t3tools/client-runtime/access-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { authEnvironment } from "../../state/auth.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, readEnvironmentScope } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";

export const CLIENT_ICONS: Record<AccessClientRow["deviceType"], string> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
});

/** Every environment's clients as one list. */
export function useAccessClients() {
  const m = useMessages();
  const environments = useAtomValue(accessEnvironmentsAtom);
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const nowMs = useNowMinuteMs();
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, m),
  };
}

export const refreshAccess = (environmentId: EnvironmentId) =>
  appAtomRegistry.refresh(authEnvironment.accessChanges({ environmentId, input: null }));

/** Revokes a device on `environments`, then offers to try again only where that failed. */
export async function runDeviceRevoke(
  revocation: DeviceRevocation,
  environments: ReadonlyArray<AccessEnvironment>,
  done: () => void,
): Promise<void> {
  const outcome = await revokeDevice(revocation, environments, {
    isConnected: (environmentId) =>
      appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.connection
        .phase === "connected",
    canWrite: (environmentId) => readEnvironmentScope(environmentId, AuthAccessWriteScope),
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
