import {
  runAtomCommand,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { createSandboxEnvironmentAtoms } from "@t3tools/client-runtime/state/sandbox";
import {
  canWakeDisconnectedSandbox,
  extractSandboxNameFromCatalogEntry,
  isSandboxCatalogEntry,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m } from "../i18n/messages.ts";
import {
  connectExpectedPairingUrl,
  environmentCatalog,
  environmentPresentations,
  isDeletedSandboxEnvironmentAtom,
} from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";

const commands = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  controlPlane: async () => undefined,
});
const busyAtom = Atom.family((_id: EnvironmentId) => Atom.make(false));
const statusInput = {};

export const disconnectedSandboxAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const target = get(environmentPresentations.presentationAtom(environmentId));
    if (
      !target ||
      target.entry.target._tag === "PrimaryConnectionTarget" ||
      target.connection.phase === "connected" ||
      get(isDeletedSandboxEnvironmentAtom(environmentId))
    )
      return null;
    const savedName = extractSandboxNameFromCatalogEntry(target.entry);
    for (const [hostId, host] of get(environmentPresentations.presentationsAtom)) {
      if (
        hostId === environmentId ||
        host.connection.phase !== "connected" ||
        isSandboxCatalogEntry(host.entry) ||
        !get(commands.ensure.permissionAtom(hostId))
      )
        continue;
      const status = selectEnvironmentQueryData(
        get(commands.status({ environmentId: hostId, input: statusInput })),
      );
      if (!status?.available || status.error !== null) continue;
      const sandbox =
        status.sandboxes.find((box) => box.s3EnvironmentId === environmentId) ??
        status.sandboxes.find((box) => !box.s3EnvironmentId && box.name === savedName);
      if (!sandbox) continue;
      return {
        hostId,
        sandbox,
        busy: get(busyAtom(environmentId)),
        canWake: canWakeDisconnectedSandbox(target.connection),
        canSleep: sandbox.status === "awake" && get(commands.sleep.permissionAtom(hostId)),
      };
    }
    return null;
  }),
);

export async function runSandboxAction(
  environmentId: EnvironmentId,
  action: "wake" | "sleep",
  expected: NonNullable<Atom.Type<ReturnType<typeof disconnectedSandboxAtom>>>,
) {
  const target = appAtomRegistry.get(disconnectedSandboxAtom(environmentId));
  if (
    !target ||
    target.busy ||
    target.hostId !== expected.hostId ||
    target.sandbox.name !== expected.sandbox.name ||
    target.sandbox.profile !== expected.sandbox.profile ||
    !(action === "wake" ? target.canWake : target.canSleep)
  )
    return;
  const {
    hostId,
    sandbox: { name, profile },
  } = target;
  appAtomRegistry.set(busyAtom(environmentId), true);
  try {
    if (action === "sleep") {
      const result = await runAtomCommand(appAtomRegistry, commands.sleep, {
        environmentId: hostId,
        input: { name, profile },
      });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      return;
    }
    const result = await runAtomCommand(appAtomRegistry, commands.ensure, {
      environmentId: hostId,
      input: { mode: "existing", name, profile, preferServerSshBridge: true },
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
    const event = Option.getOrNull(result.value);
    if (event?.stage !== "ready" || !event.connection)
      throw new Error(
        event?.error || event?.message || m(msg("Could not start or connect to the sandbox.")),
      );
    commands.invalidateStatus(appAtomRegistry, hostId, true);
    const entry = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(environmentId);
    if (!entry) return;
    if (event.connection.kind === "pairing") {
      const paired = await runAtomCommand(appAtomRegistry, connectExpectedPairingUrl, {
        pairingUrl: event.connection.pairingUrl,
        expectedEnvironmentId: environmentId,
      });
      if (paired._tag !== "Success") throw squashAtomCommandFailure(paired);
      return;
    }
    if (event.connection.kind === "relay" && event.connection.environmentId !== environmentId) {
      throw new Error(m(msg("Could not start or connect to the sandbox.")));
    }
    const reconnect = entry.enabled
      ? await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId)
      : await runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
          environmentId,
          enabled: true,
        });
    if (reconnect._tag !== "Success") throw squashAtomCommandFailure(reconnect);
  } finally {
    appAtomRegistry.set(busyAtom(environmentId), false);
  }
}
