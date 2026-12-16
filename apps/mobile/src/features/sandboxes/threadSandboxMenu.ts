import { canWakeDisconnectedSandbox } from "@t3tools/client-runtime/state/sandbox-logic";
import type { MenuAction } from "@react-native-menu/menu";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import type { EnvironmentId } from "@t3tools/contracts";
import { equals } from "effect/Equal";
import { Atom } from "effect/reactivity";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { sandboxNameScriptAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { controlPlaneSignedInAtom, sandboxEnvironment } from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import {
  sandboxNameForEnvironmentAtom,
  wakeableSandboxTargetAtom,
  wakeSandboxEnvironmentForUnsettle,
} from "./wakeSandboxEnvironment";

const wakingAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(false));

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
  }).pipe(Atom.withEquality(equals)),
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

export async function wakeThreadSandbox(environmentId: EnvironmentId) {
  const sandbox = appAtomRegistry.get(threadSandboxAtom(environmentId));
  if (sandbox?.waking) return true;
  if (!sandbox?.canWake) return false;
  appAtomRegistry.set(wakingAtom(environmentId), true);
  try {
    const result = await wakeSandboxEnvironmentForUnsettle(environmentId);
    if (result.status === "failed" || result.status === "not-wakeable") {
      const m = await getMessages();
      Dialog.alert(
        m(msg`Could not wake ${{ sandbox: sandbox.label }}`),
        result.status === "failed"
          ? result.message
          : m(msg("Could not start or connect to the sandbox.")),
      );
    }
    return result.status === "woken" || result.status === "already-awake";
  } finally {
    appAtomRegistry.set(wakingAtom(environmentId), false);
  }
}
