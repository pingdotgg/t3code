import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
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
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type SandboxEnsureEvent,
  type SandboxEntry,
  type SandboxSleepThreadSnapshot,
} from "@t3tools/contracts/sandbox";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m } from "../i18n/messages.ts";
import {
  connectExpectedPairingUrl,
  environmentCatalog,
  environmentPresentations,
  environmentShell,
  isDeletedSandboxEnvironment,
  isDeletedSandboxEnvironmentAtom,
  sandboxNameScriptAtom,
} from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";

const SANDBOX_ENV_READY_TIMEOUT_MS = 30_000;
const SANDBOX_STATUS_WAIT_TIMEOUT_MS = 10_000;

const commands = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  controlPlane: async () => undefined,
});
const busyActionAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<"wake" | "sleep" | null>(null),
);
const wakingSandboxNameAtom = Atom.family((_id: EnvironmentId) => Atom.make<string | null>(null));
const statusInput = {};

export const sandboxWakingLabelAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null => {
    if (get(busyActionAtom(environmentId)) !== "wake") return null;
    const name = get(wakingSandboxNameAtom(environmentId));
    return name ? displaySandboxName(name, get(sandboxNameScriptAtom)) : null;
  }),
);

export type WakeSandboxForSendResult =
  | { readonly status: "already-awake" | "woken" | "not-wakeable" }
  | { readonly status: "failed"; readonly sandboxName: string; readonly message: string };

const inFlightWakes = new Map<
  EnvironmentId,
  { readonly sandboxName: string; readonly promise: Promise<void> }
>();

function environmentReadyAtom(environmentId: EnvironmentId) {
  return Atom.make(
    (get) =>
      get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
      get(environmentShell.statusAtom(environmentId)) === "live" &&
      Option.isSome(get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
      get(serverEnvironment.configValueAtom(environmentId)) !== null &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      ),
  );
}

export function isSandboxEnvironmentReady(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(environmentReadyAtom(environmentId));
}

function waitForAtom(atom: Atom.Atom<boolean>, timeoutMs: number): Promise<boolean> {
  if (appAtomRegistry.get(atom)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    const finish = (value: boolean) => {
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(value);
    };
    const timeout = setTimeout(() => finish(false), timeoutMs);
    unsubscribe = appAtomRegistry.subscribe(atom, (value) => {
      if (value) finish(true);
    });
    if (appAtomRegistry.get(atom)) finish(true);
  });
}

async function waitForSandboxEnvironmentReady(
  environmentId: EnvironmentId,
  sandboxName: string,
): Promise<void> {
  const readyOk = await waitForAtom(
    environmentReadyAtom(environmentId),
    SANDBOX_ENV_READY_TIMEOUT_MS,
  );
  if (!readyOk) {
    throw new Error(
      m(
        msg`Timed out waiting for ${{ sandbox: displaySandboxName(sandboxName, appAtomRegistry.get(sandboxNameScriptAtom)) }} to finish syncing.`,
      ),
    );
  }
}

function wakeFailureMessage(error: unknown): string {
  return errorDisplayMessage(error, m) ?? m(msg("Could not start or connect to the sandbox."));
}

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

export function isAsleepSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry
      .get(sandboxSleepInfoByEnvironmentIdAtom)
      .stateByEnvironmentId.get(environmentId) === "asleep"
  );
}

export const asleepSandboxIdsAtom = Atom.make((get): string => {
  const sleepStates = get(sandboxSleepInfoByEnvironmentIdAtom).stateByEnvironmentId;
  const ids: Array<EnvironmentId> = [];
  for (const [environmentId, state] of sleepStates) {
    if (state === "asleep") ids.push(environmentId);
  }
  ids.sort();
  return ids.join("\n");
}).pipe(Atom.withLabel("nitro:sandbox:asleep-ids"));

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
        waking: get(busyActionAtom(environmentId)) === "wake",
        canWake: canWakeDisconnectedSandbox(target.connection),
        canSleep: sandbox.status === "awake" && get(commands.sleep.permissionAtom(hostId)),
      };
    }
    return null;
  }),
);

type DisconnectedSandboxTarget = NonNullable<Atom.Type<ReturnType<typeof disconnectedSandboxAtom>>>;

function wakeSandboxTarget(
  environmentId: EnvironmentId,
  target: DisconnectedSandboxTarget,
): Promise<void> {
  const existing = inFlightWakes.get(environmentId);
  if (existing) return existing.promise;
  const {
    hostId,
    sandbox: { name, profile },
  } = target;
  appAtomRegistry.set(busyActionAtom(environmentId), "wake");
  appAtomRegistry.set(wakingSandboxNameAtom(environmentId), name);
  let entry: { readonly sandboxName: string; readonly promise: Promise<void> } | undefined;
  const promise = (async () => {
    try {
      let readyEvent: SandboxEnsureEvent | null = null;
      let lastEvent: SandboxEnsureEvent | null = null;
      const result = await runAtomCommand(appAtomRegistry, commands.ensure, {
        environmentId: hostId,
        input: { mode: "existing", name, profile, preferServerSshBridge: true },
        onEvent: (event) => {
          lastEvent = event;
          if (event.stage === "ready" && event.connection) readyEvent = event;
        },
      });
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      const event = readyEvent ?? Option.getOrNull(result.value) ?? lastEvent;
      if (event?.stage !== "ready" || !event.connection) {
        throw new Error(
          event?.error || event?.message || m(msg("Could not start or connect to the sandbox.")),
        );
      }
      commands.invalidateStatus(appAtomRegistry, hostId, true);
      const catalogEntry = appAtomRegistry
        .get(environmentCatalog.catalogValueAtom)
        .entries.get(environmentId);
      if (catalogEntry) {
        if (event.connection.kind === "pairing") {
          const paired = await runAtomCommand(appAtomRegistry, connectExpectedPairingUrl, {
            pairingUrl: event.connection.pairingUrl,
            expectedEnvironmentId: environmentId,
          });
          if (paired._tag !== "Success") throw squashAtomCommandFailure(paired);
        } else {
          if (
            event.connection.kind === "relay" &&
            event.connection.environmentId !== environmentId
          ) {
            throw new Error(m(msg("Could not start or connect to the sandbox.")));
          }
          const reconnect = catalogEntry.enabled
            ? await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId)
            : await runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
                environmentId,
                enabled: true,
              });
          if (reconnect._tag !== "Success") throw squashAtomCommandFailure(reconnect);
        }
      }
      await waitForSandboxEnvironmentReady(environmentId, event.sandboxName ?? name);
    } finally {
      if (entry && inFlightWakes.get(environmentId) === entry) {
        inFlightWakes.delete(environmentId);
      }
      appAtomRegistry.set(busyActionAtom(environmentId), null);
      appAtomRegistry.set(wakingSandboxNameAtom(environmentId), null);
    }
  })();
  entry = { sandboxName: name, promise };
  inFlightWakes.set(environmentId, entry);
  return promise;
}

export async function runSandboxAction(
  environmentId: EnvironmentId,
  action: "wake" | "sleep",
  expected: DisconnectedSandboxTarget,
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
  if (action === "wake") {
    await wakeSandboxTarget(environmentId, target);
    return;
  }
  const {
    hostId,
    sandbox: { name, profile },
  } = target;
  appAtomRegistry.set(busyActionAtom(environmentId), "sleep");
  try {
    const result = await runAtomCommand(appAtomRegistry, commands.sleep, {
      environmentId: hostId,
      input: { name, profile },
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  } finally {
    appAtomRegistry.set(busyActionAtom(environmentId), null);
  }
}

async function refreshPendingHostSandboxStatuses(environmentId: EnvironmentId): Promise<void> {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const queries: Array<Promise<unknown>> = [];
  for (const [hostId, host] of presentations) {
    if (
      hostId === environmentId ||
      host.connection.phase !== "connected" ||
      isSandboxCatalogEntry(host.entry) ||
      !appAtomRegistry.get(commands.ensure.permissionAtom(hostId))
    ) {
      continue;
    }
    const statusAtom = commands.status({ environmentId: hostId, input: statusInput });
    const current = appAtomRegistry.get(statusAtom);
    if (AsyncResult.isInitial(current) || current.waiting) {
      queries.push(
        executeAtomQuery(appAtomRegistry, statusAtom, {
          reportFailure: false,
          reportDefect: false,
        }),
      );
    }
  }
  if (queries.length === 0) return;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(queries),
    new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, SANDBOX_STATUS_WAIT_TIMEOUT_MS);
    }),
  ]);
  if (timeoutId !== undefined) clearTimeout(timeoutId);
}

export async function wakeSandboxForSend(
  environmentId: EnvironmentId,
): Promise<WakeSandboxForSendResult> {
  const existing = inFlightWakes.get(environmentId);
  if (existing) {
    try {
      await existing.promise;
      return { status: "woken" };
    } catch (error) {
      return {
        status: "failed",
        sandboxName: existing.sandboxName,
        message: wakeFailureMessage(error),
      };
    }
  }
  if (isSandboxEnvironmentReady(environmentId)) return { status: "already-awake" };
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (
    !presentation ||
    presentation.entry.target._tag === "PrimaryConnectionTarget" ||
    isDeletedSandboxEnvironment(environmentId) ||
    !canWakeDisconnectedSandbox(presentation.connection)
  ) {
    return { status: "not-wakeable" };
  }

  let target = appAtomRegistry.get(disconnectedSandboxAtom(environmentId));
  if (!target) {
    await refreshPendingHostSandboxStatuses(environmentId);
    const joined = inFlightWakes.get(environmentId);
    if (joined) {
      try {
        await joined.promise;
        return { status: "woken" };
      } catch (error) {
        return {
          status: "failed",
          sandboxName: joined.sandboxName,
          message: wakeFailureMessage(error),
        };
      }
    }
    if (isSandboxEnvironmentReady(environmentId)) return { status: "already-awake" };
    target = appAtomRegistry.get(disconnectedSandboxAtom(environmentId));
  }
  if (!target || !target.canWake) return { status: "not-wakeable" };

  try {
    await wakeSandboxTarget(environmentId, target);
    return { status: "woken" };
  } catch (error) {
    return {
      status: "failed",
      sandboxName: target.sandbox.name,
      message: wakeFailureMessage(error),
    };
  }
}
