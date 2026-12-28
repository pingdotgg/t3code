import { canSwitchToCodexCli } from "@t3tools/client-runtime/codex-cli-switch";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import {
  getLocalStorageItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
} from "../hooks/useLocalStorage";
import type { MessageResolver } from "../i18n/messages";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { CODEX_CLI_SWITCH } from "./settings/codexCliSwitchCopy";
import { toastManager } from "./ui/toast";

const DISMISSED_KEY = "t3code:codex-cli-switch-toast-dismissed";
const DEFAULT_CODEX = defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));

/** ChatGPT connections that can move to the Codex CLI, on every environment. */
const switchableConnectionsAtom = Atom.make((get) =>
  get(environmentSummaries.environmentIdsAtom).flatMap((environmentId) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return [];
    const canManage = sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthProvidersManageScope,
    );
    return config.providers
      .filter((provider) => canSwitchToCodexCli(provider, config))
      .map(({ instanceId }) => ({ environmentId, instanceId, canManage }));
  }),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-codex-cli-switchable-connections"));

/** The connection to switch next, starting with the default Codex. */
function nextConnection() {
  const manageable = appAtomRegistry
    .get(switchableConnectionsAtom)
    .filter(({ canManage }) => canManage);
  return manageable.find(({ instanceId }) => instanceId === DEFAULT_CODEX) ?? manageable[0];
}

function readDismissed(): boolean {
  try {
    return getLocalStorageItem(DISMISSED_KEY, Schema.Boolean) === true;
  } catch {
    return false;
  }
}

/**
 * Asks once on this device, until dismissed, to move a ChatGPT connection to the Codex CLI. One
 * toast covers every connection. It goes away by itself once none is left to switch.
 */
export function startCodexCliSwitchToast(router: AppRouter, m: MessageResolver): () => void {
  let toastId: string | null = null;
  // Holds the dismissal when storage can't save it.
  let dismissed = false;

  const withdraw = () => {
    if (toastId === null) return;
    const id = toastId;
    toastId = null;
    toastManager.close(id);
  };
  const onClose = () => {
    // Withdrawn, not dismissed.
    if (toastId === null) return;
    toastId = null;
    dismissed = true;
    try {
      setLocalStorageItem(DISMISSED_KEY, true, Schema.Boolean);
    } catch {}
  };
  const dismiss = () => {
    if (toastId !== null) toastManager.close(toastId);
  };

  const sync = () => {
    const connections = appAtomRegistry.get(switchableConnectionsAtom);
    if (dismissed || connections.length === 0 || readDismissed()) return withdraw();
    // Permissions are unknown while an environment reconnects, so they never close the toast.
    if (toastId !== null || nextConnection() === undefined) return;
    toastId = toastManager.add({
      type: "warning",
      title: m(CODEX_CLI_SWITCH.title),
      description: m(CODEX_CLI_SWITCH.body),
      timeout: 0,
      onClose,
      actionProps: {
        children: m(CODEX_CLI_SWITCH.action),
        onClick: () => {
          // Another connection may have been switched since the toast opened.
          const next = nextConnection();
          dismiss();
          void router.navigate({
            to: "/settings/providers",
            search: next ? { environmentId: next.environmentId, instanceId: next.instanceId } : {},
          });
        },
      },
      data: {
        actionLayout: "stacked-end",
        secondaryActionProps: { children: m(msg("Dismiss")), onClick: dismiss },
        secondaryActionVariant: "ghost",
      },
    });
  };

  const unsubscribes = [
    appAtomRegistry.subscribe(switchableConnectionsAtom, sync),
    subscribeLocalStorageKey(DISMISSED_KEY, sync),
  ];
  sync();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
    withdraw();
  };
}
