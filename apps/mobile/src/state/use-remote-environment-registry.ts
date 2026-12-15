import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { getMessages, useMessages, msg, type Msg, type M } from "gt-react-native";
import { AsyncResult, Atom } from "effect/reactivity";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";

import { hasCloudPublicConfig } from "../features/cloud/publicConfig";

import { useConnectionController } from "../features/connection/useConnectionController";
import { useRetryEnvironment } from "../features/connection/useRetryEnvironment";
import { environmentPresentations } from "./presentation";
import { useWorkspaceConnectionState, useWorkspaceEnvironments } from "./workspace";
import type { SavedRemoteConnection } from "../lib/connection";
import { appAtomRegistry } from "./atom-registry";
import type { ConnectedEnvironmentSummary, EnvironmentRuntimeState } from "./remote-runtime-types";
import { environmentSession } from "./session";
import { environmentCatalog } from "../connection/catalog";
import {
  createRemoteEnvironmentProjectionAtoms,
  createSavedEnvironmentLabelsAtom,
} from "./remote-environment-projections";
import { serverEnvironment } from "./server";
import { phoneServerSettingsAtom, setPhoneServerSettings } from "./phone-server-settings";
import { relayEnvironmentDiscovery } from "./relay";
import { connectPairingUrl as connectPairingUrlCommand } from "../connection/onboarding";
import { openAccount as openAccountSheet } from "../features/layout/account-presentation";

// Loaded on demand: the phone server pulls in the expo runtime. Kept outside the hook because
// the React Compiler cannot compile an import() expression.
const loadPhoneServer = () => import("../features/phone/phone-server");

const RELAY_REMOVAL_ACCOUNT_NOTE: Record<Discovery.RelayEnvironmentRegistration, string | Msg> = {
  registered: msg`It stays on your ${{ connect: "T3 Connect" }} account and keeps its host space. Deregister it under ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }} to free it.`,
  unregistered: msg`It's no longer on your ${{ connect: "T3 Connect" }} account.`,
  unknown: msg`This doesn't change your ${{ connect: "T3 Connect" }} account. To deregister it there, use ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }}.`,
};

const connectionPairingUrlAtom = Atom.make("").pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:connection-pairing-url"),
);

type PendingConnectionError = string | { readonly resolve: (m: M) => string } | null;
const pendingConnectionErrorAtom = Atom.make<PendingConnectionError>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:pending-connection-error"),
);

export function setPendingConnectionError(message: PendingConnectionError): void {
  appAtomRegistry.set(pendingConnectionErrorAtom, message);
}

export interface PairingOutcome {
  readonly ok: boolean;
  /** Shown beside the pairing form; null when the failure got its own dialog. */
  readonly error: string | null;
}

/** Pairs with the environment behind a pairing link and saves it. */
export async function pairEnvironment(
  pairingUrl: string,
  expectedEnvironmentId?: EnvironmentId,
): Promise<PairingOutcome> {
  const m = await getMessages();
  const result = await runAtomCommand(
    appAtomRegistry,
    connectPairingUrlCommand,
    { pairingUrl, ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }) },
    { reportFailure: false },
  );
  if (AsyncResult.isSuccess(result)) {
    appAtomRegistry.set(connectionPairingUrlAtom, "");
    return { ok: true, error: null };
  }
  const error = Cause.squash(result.cause);
  const message = errorDisplayMessage(error, m) ?? m(msg("Failed to pair with the environment."));
  if (
    error !== null &&
    typeof error === "object" &&
    "reason" in error &&
    error.reason === "unsupported"
  ) {
    Dialog.alert(m(msg("Client not supported")), message);
    return { ok: false, error: null };
  }
  return { ok: false, error: message };
}

const remoteEnvironmentProjections = createRemoteEnvironmentProjectionAtoms({
  presentationAtom: environmentPresentations.presentationAtom,
  preparedConnectionAtom: environmentSession.preparedConnectionValueAtom,
  serverConfigAtom: serverEnvironment.configValueAtom,
});

export const environmentConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(remoteEnvironmentProjections.runtimeStateAtom(environmentId))?.connectionState ===
      "connected",
  ).pipe(Atom.withLabel(`mobile:environment-connected:${environmentId}`)),
);

const EMPTY_SAVED_CONNECTION_ATOM = Atom.make<SavedRemoteConnection | null>(null).pipe(
  Atom.withLabel("mobile:saved-connection:empty"),
);

const EMPTY_RUNTIME_STATE_ATOM = Atom.make<EnvironmentRuntimeState | null>(null).pipe(
  Atom.withLabel("mobile:environment-runtime-state:empty"),
);

export const savedEnvironmentLabelsAtom = createSavedEnvironmentLabelsAtom(
  environmentCatalog.catalogValueAtom,
);

export function useSavedEnvironmentLabels(): ReadonlyMap<EnvironmentId, string> {
  return useAtomValue(savedEnvironmentLabelsAtom);
}

export const savedConnectionsByIdAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return Object.fromEntries(
    [...catalog.entries.keys()].flatMap((environmentId) => {
      const connection = get(remoteEnvironmentProjections.savedConnectionAtom(environmentId));
      return connection === null ? [] : [[environmentId, connection]];
    }),
  ) as Record<EnvironmentId, SavedRemoteConnection>;
}).pipe(Atom.withLabel("mobile:saved-connections-by-id"));

export const savedRemoteConnectionAtom = remoteEnvironmentProjections.savedConnectionAtom;

export function useSavedRemoteConnections() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const savedConnectionsById = useAtomValue(savedConnectionsByIdAtom);

  return {
    isLoadingSavedConnection: !catalog.isReady,
    savedConnectionsById,
  };
}

export function useSavedRemoteConnection(
  environmentId: EnvironmentId | null,
): SavedRemoteConnection | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_SAVED_CONNECTION_ATOM
      : remoteEnvironmentProjections.savedConnectionAtom(environmentId),
  );
}

export function useRemoteEnvironmentRuntime(
  environmentId: EnvironmentId | null,
): EnvironmentRuntimeState | null {
  return useAtomValue(
    environmentId === null
      ? EMPTY_RUNTIME_STATE_ATOM
      : remoteEnvironmentProjections.runtimeStateAtom(environmentId),
  );
}

export function useRemoteConnectionStatus() {
  const state = useWorkspaceConnectionState();
  const connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary> =
    useWorkspaceEnvironments();
  const pending = useAtomValue(pendingConnectionErrorAtom);
  const m = useMessages();
  const pendingConnectionError = typeof pending === "string" ? pending : pending?.resolve(m);

  return {
    connectedEnvironments,
    connectionState: state.connectionState,
    connectionError: pendingConnectionError ?? state.connectionError,
  };
}

// Outside the hook: React Compiler can't lower dynamic imports or a throw inside try/catch.
async function confirmRemovePhone(environmentLabel: string, forget: () => void) {
  const m = await getMessages();
  // Removing only the connection would leave the server running on the phone with a wake
  // lock and nothing in the app pointing at it, so a failed stop keeps everything.
  // Forgetting the connection would leave no way to reach a shared server's tunnel.
  const forgetPhone = async () => {
    const sharing = await import("../features/phone/phone-sharing-commands");
    const stillSharing = await sharing.stopPhoneSharingBeforeForgetting();
    if (stillSharing === null) {
      forget();
      return;
    }
    Dialog.alert(
      m(msg("Couldn't confirm sharing is off")),
      m(
        msg`${{ reason: stillSharing }}\n\nRemove it anyway to finish this later: if this phone is connected again, T3 Code stops any sharing and signs out other devices then.`,
      ),
      [
        { text: m(msg("Keep")), style: "cancel" },
        { text: m(msg("Remove anyway")), style: "destructive", onPress: forget },
      ],
    );
  };
  const stopThenForget = async () => {
    // Auto-start would otherwise relaunch the server as soon as its connection drops.
    const previous = appAtomRegistry.get(phoneServerSettingsAtom);
    if (previous) setPhoneServerSettings({ ...previous, autoStart: false });
    try {
      const phoneServer = await loadPhoneServer();
      const sharing = await import("../features/phone/phone-sharing-commands");
      const stillSharing = await sharing.stopPhoneSharingBeforeForgetting();
      if (stillSharing !== null) throw new Error(stillSharing);
      await phoneServer.stopPhoneServerWhenSettled();
      forget();
    } catch (error) {
      Dialog.alert(
        m(msg("The server didn't stop")),
        m(
          msg`${{ reason: error instanceof Error ? error.message : m(msg("It didn't stop.")) }}\n\n${{ environment: environmentLabel }} is still saved. Remove it anyway, or stop the server from its notification first.`,
        ),
        [
          {
            text: m(msg("Keep")),
            style: "cancel",
            onPress: () => {
              if (previous) setPhoneServerSettings(previous);
            },
          },
          { text: m(msg("Remove anyway")), style: "destructive", onPress: forget },
        ],
      );
    }
  };
  Dialog.alert(
    m(msg("Remove this phone?")),
    m(
      msg`Forget ${{ environment: environmentLabel }} and its cached threads in the app. Ubuntu, your agents and your projects stay on the phone. You can reconnect from phone setup.`,
    ),
    [
      { text: m(msg("Cancel")), style: "cancel" },
      { text: m(msg("Remove only")), onPress: () => void forgetPhone() },
      {
        text: m(msg("Remove and stop server")),
        style: "destructive",
        onPress: () => void stopThenForget(),
      },
    ],
  );
}

export function useRemoteConnections() {
  const m = useMessages();
  const controller = useConnectionController();
  const connectionPairingUrl = useAtomValue(connectionPairingUrlAtom);
  const { connectedEnvironments, connectionError, connectionState } = useRemoteConnectionStatus();

  const onChangeConnectionPairingUrl = (pairingUrl: string) => {
    appAtomRegistry.set(connectionPairingUrlAtom, pairingUrl);
  };

  const onConnectPress = (pairingUrl?: string, expectedEnvironmentId?: EnvironmentId) =>
    pairEnvironment(pairingUrl ?? connectionPairingUrl, expectedEnvironmentId);

  const onReconnectEnvironment = useRetryEnvironment();
  const onSetEnvironmentEnabled = (environmentId: EnvironmentId, enabled: boolean) =>
    controller.setEnvironmentEnabled(environmentId, enabled);
  const onSetEnvironmentPinned = (environmentId: EnvironmentId, pinned: boolean) =>
    controller.setEnvironmentPinned(environmentId, pinned);
  const onUpdateEnvironment = (
    environmentId: EnvironmentId,
    updates: { readonly displayUrl: string },
  ) => controller.updateEnvironment(environmentId, updates);

  const onRemoveEnvironmentPress = (environmentId: EnvironmentId) => {
    const environment = connectedEnvironments.find(
      (candidate) => candidate.environmentId === environmentId,
    );
    if (!environment) {
      return;
    }
    const remove = {
      text: m(msg("Remove")),
      style: "destructive",
      onPress: () => {
        void controller.removeEnvironment(environmentId);
      },
    } as const;
    // First: a shared phone also has a relay route, and that mustn't skip stopping its share.
    if (appAtomRegistry.get(phoneServerSettingsAtom)?.environmentId === environmentId) {
      void confirmRemovePhone(environment.environmentLabel, () => {
        setPhoneServerSettings(null);
        void controller.removeEnvironment(environmentId);
      });
      return;
    }
    if (environment.isRelayManaged) {
      const registration = Discovery.relayEnvironmentRegistration(
        appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom),
        environmentId,
      );
      const openAccount = {
        text: m(msg`Open ${{ account: "T3 Account" }}`),
        onPress: openAccountSheet,
      };
      const cancel = { text: m(msg("Cancel")), style: "cancel" } as const;
      Dialog.alert(
        m(msg("Remove from this device?")),
        `${m(
          msg`Forget ${{ name: environment.environmentLabel }} and its cached threads on this device.`,
        )}\n\n${m(RELAY_REMOVAL_ACCOUNT_NOTE[registration])}`,
        registration === "unregistered" || !hasCloudPublicConfig()
          ? [cancel, remove]
          : [cancel, openAccount, remove],
      );
      return;
    }
    Dialog.alert(
      m(msg("Remove from this device?")),
      m(
        msg`Forget ${{ name: environment.environmentLabel }} and its cached threads on this device. Switch it off instead to keep it saved.`,
      ),
      [{ text: m(msg("Cancel")), style: "cancel" }, remove],
    );
  };

  return {
    connectionPairingUrl,
    connectionState,
    connectionError,
    connectedEnvironments,
    connectedEnvironmentCount: connectedEnvironments.length,
    onChangeConnectionPairingUrl,
    onConnectPress,
    onReconnectEnvironment,
    onSetEnvironmentEnabled,
    onSetEnvironmentPinned,
    onUpdateEnvironment,
    onRemoveEnvironmentPress,
  };
}
