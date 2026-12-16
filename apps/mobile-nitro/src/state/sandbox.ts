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
  resolveSandboxSleepState,
  type SandboxSleepState,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId, SandboxEntry, SandboxSleepThreadSnapshot } from "@t3tools/contracts";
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
const busyActionAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<"wake" | "sleep" | null>(null),
);
const statusInput = {};

export interface NitroSandboxSleepInfo {
  readonly stateByEnvironmentId: ReadonlyMap<EnvironmentId, SandboxSleepState>;
  readonly threadsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >;
}

export const sandboxSleepInfoByEnvironmentIdAtom = Atom.make((get): NitroSandboxSleepInfo => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const stateByEnvironmentId = new Map<EnvironmentId, SandboxSleepState>();
  const threadsByEnvironmentId = new Map<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >();
  const hostStatuses: Array<ReadonlyArray<SandboxEntry>> = [];
  for (const [hostId, host] of presentations) {
    if (
      host.connection.phase !== "connected" ||
      isSandboxCatalogEntry(host.entry) ||
      !get(commands.ensure.permissionAtom(hostId))
    ) {
      continue;
    }
    const status = selectEnvironmentQueryData(
      get(commands.status({ environmentId: hostId, input: statusInput })),
    );
    if (status?.available && status.error === null) {
      hostStatuses.push(status.sandboxes);
    }
  }
  for (const [environmentId, target] of presentations) {
    if (target.entry.target._tag === "PrimaryConnectionTarget") continue;
    const savedName = extractSandboxNameFromCatalogEntry(target.entry);
    let matched: SandboxEntry | undefined;
    for (const sandboxes of hostStatuses) {
      matched =
        sandboxes.find((box) => box.s3EnvironmentId === environmentId) ??
        (savedName
          ? sandboxes.find((box) => !box.s3EnvironmentId && box.name === savedName)
          : undefined);
      if (matched) break;
    }
    const isSandbox = matched !== undefined || isSandboxCatalogEntry(target.entry);
    if (!isSandbox) continue;
    const sleepState = resolveSandboxSleepState({
      sandboxStatus: matched?.status ?? null,
      connectionPhase: target.connection.phase,
      connectionError: target.connection.error,
      isWaking: get(busyActionAtom(environmentId)) === "wake",
      isDeleted: get(isDeletedSandboxEnvironmentAtom(environmentId)),
    });
    if (sleepState !== null) {
      stateByEnvironmentId.set(environmentId, sleepState);
      if (sleepState === "asleep" && matched?.sleepThreads && matched.sleepThreads.length > 0) {
        threadsByEnvironmentId.set(
          environmentId,
          new Map(matched.sleepThreads.map((t) => [t.threadId, t])),
        );
      }
    }
  }
  return { stateByEnvironmentId, threadsByEnvironmentId };
}).pipe(Atom.withLabel("nitro:sandbox-sleep-info-by-environment"));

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
        busy: get(busyActionAtom(environmentId)) !== null,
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
  appAtomRegistry.set(busyActionAtom(environmentId), action);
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
    appAtomRegistry.set(busyActionAtom(environmentId), null);
  }
}
