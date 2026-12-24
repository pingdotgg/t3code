import { canWakeDisconnectedSandbox } from "@t3tools/client-runtime/state/sandbox-logic";
import type { MenuAction } from "@react-native-menu/menu";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, sandboxNameScriptAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import {
  controlPlaneAccountAtom,
  controlPlaneSignedInAtom,
  isDeletedSandboxEnvironment,
  sandboxEnvironment,
} from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { environmentSession } from "../../state/session";
import {
  refreshHostSandboxStatus,
  resolveSandboxHostForEnvironment,
  sandboxNameForEnvironmentAtom,
  wakeableSandboxTargetAtom,
  wakeSandboxEnvironmentForUnsettle,
} from "./wakeSandboxEnvironment";

export type WakeSandboxForSendResult =
  | { readonly status: "already-awake" | "woken" | "not-wakeable" | "deferred" }
  | { readonly status: "failed"; readonly sandboxLabel: string; readonly message: string };

interface InFlightSandboxWake {
  readonly promise: Promise<WakeSandboxForSendResult>;
  alerted: boolean;
}

const wakingAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(false));
const inFlightSandboxWakes = new Map<EnvironmentId, InFlightSandboxWake>();

// A sleeping sandbox cannot grant thread permissions. Its host authorizes the wake.
export const threadSandboxAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return null;
    const name = get(sandboxNameForEnvironmentAtom(environmentId));
    if (!name) return null;
    const target = get(wakeableSandboxTargetAtom(environmentId));
    const connection = get(environmentPresentations.presentationAtom(environmentId))?.connection;
    const direct = isControlPlaneSandboxHost(target?.hostEnvironmentId);
    const signedOut = direct && !get(controlPlaneSignedInAtom);
    const canWake =
      canWakeDisconnectedSandbox(connection) &&
      target !== null &&
      !signedOut &&
      (direct || get(sandboxEnvironment.ensure.permissionAtom(target.hostEnvironmentId)));
    return {
      name,
      label: displaySandboxName(name, get(sandboxNameScriptAtom)),
      disconnected: connection?.phase !== "connected",
      canShowDetails: target !== null && !signedOut,
      canWake,
      waking: get(wakingAtom(environmentId)),
    };
  }).pipe(Atom.withEquality(Equal.equals)),
);

export function threadSandboxMenuActions(
  sandbox: Atom.Type<ReturnType<typeof threadSandboxAtom>>,
  resolve: MessageResolver,
): MenuAction[] {
  if (!sandbox) return [];
  const actions: MenuAction[] = [];
  if (sandbox.canWake || sandbox.waking) {
    actions.push({
      id: "wake-sandbox",
      title: sandbox.waking ? resolve(msg("Waking…")) : resolve(msg("Wake sandbox")),
      subtitle: resolve(msg("Reconnect this device")),
      image: sandbox.waking ? "hourglass" : "sun.max",
      attributes: { disabled: sandbox.waking },
    });
  }
  actions.push({
    id: "manage-sandbox",
    title: resolve(msg("Manage sandbox")),
    subtitle: sandbox.label,
    image: "shippingbox",
  });
  return actions;
}

async function alertWakeFailureOnce(
  inFlight: InFlightSandboxWake,
  sandboxLabel: string,
  message: string,
): Promise<void> {
  if (inFlight.alerted) return;
  inFlight.alerted = true;
  const m = await getMessages();
  Dialog.alert(m(msg`Could not wake ${{ sandbox: sandboxLabel }}`), message);
}

function startSandboxWake(environmentId: EnvironmentId, sandboxLabel: string): InFlightSandboxWake {
  const existing = inFlightSandboxWakes.get(environmentId);
  if (existing) return existing;
  appAtomRegistry.set(wakingAtom(environmentId), true);
  let entry: InFlightSandboxWake | undefined;
  const promise = (async (): Promise<WakeSandboxForSendResult> => {
    try {
      const result = await wakeSandboxEnvironmentForUnsettle(environmentId);
      if (result.status === "woken" || result.status === "already-awake") {
        return { status: result.status };
      }
      const m = await getMessages();
      return {
        status: "failed",
        sandboxLabel,
        message:
          result.status === "failed"
            ? result.message
            : m(msg("Could not start or connect to the sandbox.")),
      };
    } finally {
      appAtomRegistry.set(wakingAtom(environmentId), false);
      if (entry && inFlightSandboxWakes.get(environmentId) === entry) {
        inFlightSandboxWakes.delete(environmentId);
      }
    }
  })();
  entry = { alerted: false, promise };
  inFlightSandboxWakes.set(environmentId, entry);
  return entry;
}

export async function wakeThreadSandbox(environmentId: EnvironmentId) {
  const sandbox = appAtomRegistry.get(threadSandboxAtom(environmentId));
  if (sandbox?.waking) return true;
  if (!sandbox?.canWake) return false;
  const inFlight = startSandboxWake(environmentId, sandbox.label);
  const result = await inFlight.promise;
  if (result.status === "failed") {
    await alertWakeFailureOnce(inFlight, result.sandboxLabel, result.message);
  }
  return result.status === "woken" || result.status === "already-awake";
}

export async function wakeSandboxForSend(
  environmentId: EnvironmentId,
  options?: { readonly alertOnFailure?: boolean },
): Promise<WakeSandboxForSendResult> {
  const existing = inFlightSandboxWakes.get(environmentId);
  if (existing) {
    const result = await existing.promise;
    if (result.status === "failed" && options?.alertOnFailure) {
      await alertWakeFailureOnce(existing, result.sandboxLabel, result.message);
    }
    return result;
  }

  if (isDeletedSandboxEnvironment(environmentId)) {
    return { status: "not-wakeable" };
  }
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (!entry || entry.target._tag === "PrimaryConnectionTarget") {
    return { status: "not-wakeable" };
  }
  const connection = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  )?.connection;
  if (connection?.phase === "connected") return { status: "already-awake" };
  if (connection?.phase === "offline") return { status: "deferred" };
  if (!canWakeDisconnectedSandbox(connection)) return { status: "not-wakeable" };

  let preferences = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) {
    preferences = await executeAtomQuery(appAtomRegistry, mobilePreferencesAtom, {
      reportFailure: false,
      reportDefect: false,
    });
  }
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : {};
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const { host } = resolveSandboxHostForEnvironment(environmentId, saved, presentations);
  if (host === null) return { status: "deferred" };

  if (isControlPlaneSandboxHost(host.environmentId)) {
    if (AsyncResult.isInitial(appAtomRegistry.get(controlPlaneAccountAtom))) {
      await executeAtomQuery(appAtomRegistry, controlPlaneAccountAtom, {
        reportFailure: false,
        reportDefect: false,
      });
    }
    if (!appAtomRegistry.get(controlPlaneSignedInAtom)) return { status: "not-wakeable" };
  } else {
    const hostSession = appAtomRegistry.get(
      environmentSession.sessionStateAtom(host.environmentId),
    );
    if (AsyncResult.isAsyncResult(hostSession) && AsyncResult.isInitial(hostSession)) {
      return { status: "deferred" };
    }
    if (!appAtomRegistry.get(sandboxEnvironment.ensure.permissionAtom(host.environmentId))) {
      return { status: "not-wakeable" };
    }
  }

  let sandbox = appAtomRegistry.get(threadSandboxAtom(environmentId));
  if (sandbox === null) {
    await refreshHostSandboxStatus(host.environmentId, false);
    sandbox = appAtomRegistry.get(threadSandboxAtom(environmentId));
  }

  const joined = inFlightSandboxWakes.get(environmentId);
  if (joined) {
    const result = await joined.promise;
    if (result.status === "failed" && options?.alertOnFailure) {
      await alertWakeFailureOnce(joined, result.sandboxLabel, result.message);
    }
    return result;
  }
  const latestConnection = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  )?.connection;
  if (latestConnection?.phase === "connected") return { status: "already-awake" };
  if (latestConnection?.phase === "offline") return { status: "deferred" };
  if (!sandbox?.canWake) return { status: "not-wakeable" };

  const inFlight = startSandboxWake(environmentId, sandbox.label);
  const result = await inFlight.promise;
  if (result.status === "failed" && options?.alertOnFailure) {
    await alertWakeFailureOnce(inFlight, result.sandboxLabel, result.message);
  }
  return result;
}
