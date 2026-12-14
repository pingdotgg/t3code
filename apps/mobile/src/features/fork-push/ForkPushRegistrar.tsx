import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useEffectEvent, useMemo, useSyncExternalStore } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { forkPushEnvironment } from "./forkPushState";
import { supportsForkPush } from "./nativeOwnership";
import {
  getForkPushRegistrationState,
  stalePushHosts,
  subscribeForkPushRegistrationState,
  syncForkPushHosts,
} from "./registrar";

/** Registers this phone with a connected environment that holds the fork's FCM key. */
export function ForkPushRegistrar() {
  const connectedKey = useWorkspaceEnvironments()
    .filter((environment) => environment.connectionState === "connected")
    .map((environment) => environment.environmentId)
    .sort()
    .join("\n");
  const hostsAtom = useMemo(() => {
    const connected =
      connectedKey === "" ? [] : connectedKey.split("\n").map((id) => EnvironmentId.make(id));
    return Atom.make((get) =>
      connected.flatMap((environmentId) => {
        const status = AsyncResult.getOrElse(
          get(forkPushEnvironment.status({ environmentId, input: {} })),
          () => null,
        );
        return status?.role === "host" ? [{ environmentId, devices: status.devices }] : [];
      }),
    );
  }, [connectedKey]);
  const hosts = useAtomValue(hostsAtom);
  const hostsKey = hosts.map((host) => host.environmentId).join("\n");
  const registration = useSyncExternalStore(
    subscribeForkPushRegistrationState,
    getForkPushRegistrationState,
    getForkPushRegistrationState,
  );
  const unregister = useAtomCommand(forkPushEnvironment.unregister, { reportFailure: false });
  const staleKey = stalePushHosts(registration, hosts).join("\n");
  const deviceId = "deviceId" in registration ? registration.deviceId : null;
  const removeStale = useEffectEvent((id: string, key: string) => {
    for (const host of key.split("\n")) {
      void unregister({ environmentId: EnvironmentId.make(host), input: { deviceId: id } });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a former host can only remove this phone once it reconnects after failover
  useEffect(() => {
    if (deviceId && staleKey) removeStale(deviceId, staleKey);
  }, [deviceId, staleKey]);
  const register = useAtomCommand(forkPushEnvironment.register, { reportFailure: false });
  const sync = useEffectEvent((key: string) => {
    if (!supportsForkPush()) return;
    syncForkPushHosts(
      key === "" ? [] : key.split("\n").map((environmentId) => EnvironmentId.make(environmentId)),
      async (environmentId, input) => {
        const result = await register({ environmentId, input });
        return result._tag === "Success"
          ? { ok: true }
          : { ok: false, error: String(squashAtomCommandFailure(result)) };
      },
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registration with the push host follows which connected environments are hosts
  useEffect(() => {
    sync(hostsKey);
  }, [hostsKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an unmounted registrar leaves no registration running
  useEffect(() => () => sync(""), []);
  return null;
}
