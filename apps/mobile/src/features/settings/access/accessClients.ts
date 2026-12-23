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
import { getMessages, msg, useMessages } from "gt-react-native";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { useNowMinuteMs } from "../../../lib/clock";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { environmentPresentations } from "../../../state/presentation";
import { environmentSession, readEnvironmentScope } from "../../../state/session";

export const CLIENT_ICONS: Record<AccessClientRow["deviceType"], AppSymbolName> = {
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

const useAccessEnvironments = () => useAtomValue(accessEnvironmentsAtom);

/** Every environment's clients as one list. */
export function useAccessClients() {
  const messages = useMessages();
  const environments = useAccessEnvironments();
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const nowMs = useNowMinuteMs();
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, messages),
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
  const m = await getMessages();
  const failure = deviceRevocationFailure(outcome, revocation.name, m);
  if (failure === null) {
    done();
    return;
  }
  Dialog.alert(failure.title, failure.message, [
    { text: m(msg("Close")), style: "cancel" },
    {
      text: m(msg("Try again")),
      onPress: () =>
        void runDeviceRevoke(
          revocation,
          outcome.failed.map(({ environment }) => environment),
          done,
        ),
    },
  ]);
}
