import * as Dialog from "../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import {
  relayLinkedAtLabel,
  relayRemovalCopy,
  removalOptions,
} from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { getMessages, useMessages, msg, type M } from "gt-react-native";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import {
  deregisterManagedRelayEnvironmentCommand,
  refreshManagedRelayEnvironments,
} from "../features/cloud/managedRelayState";

import { useFormattingLocale } from "../i18n/formattingLocale";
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
import { relayEnvironmentDiscovery } from "./relay";
import { connectPairingUrl as connectPairingUrlCommand } from "../connection/onboarding";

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

export function useRemoteConnections() {
  const m = useMessages();
  const locale = useFormattingLocale();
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
    const name = environment.environmentLabel;
    const cancel = { text: m(msg("Cancel")), style: "cancel" } as const;
    const showFailure = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) =>
      Dialog.alert(title, errorDisplayMessage(squashAtomCommandFailure(result), m) ?? undefined);
    const entry = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(environmentId);
    const discovery = appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom);
    const options = entry === undefined ? undefined : removalOptions(entry, discovery);
    // Bound to what the user saw, so a refresh while the alert is open cannot retarget it.
    const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
    const linkedAt = discovery.environments.get(environmentId)?.environment.linkedAt;
    const confirmRemoveHere = () =>
      Dialog.alert(
        m(msg("Remove from this device?")),
        m(
          msg`Forget ${{ name: environment.environmentLabel }} and its cached threads on this device. Switch it off instead to keep it saved.`,
        ),
        [
          cancel,
          {
            text: m(msg("Remove")),
            style: "destructive",
            onPress: async () => {
              // The registry refuses it if a T3 Connect route was saved meanwhile.
              const result = await controller.removeEnvironment(environmentId);
              if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
                showFailure(m(msg("An error occurred.")), result);
              }
            },
          },
        ],
      );
    if (options?.account === true && accountId !== undefined && linkedAt !== undefined) {
      const removeFromAccount = {
        text: m(msg`Remove from ${{ connect: "T3 Connect" }}`),
        style: "destructive",
        onPress: async () => {
          const result = await runAtomCommand(
            appAtomRegistry,
            deregisterManagedRelayEnvironmentCommand,
            { accountId, environmentId, linkedAt },
            { reportFailure: false },
          );
          if (isAtomCommandInterrupted(result)) return;
          // A failed request may still have removed it, so both lists reload either way.
          void runAtomCommand(
            appAtomRegistry,
            relayEnvironmentDiscovery.refreshAfterMutation,
            undefined,
          );
          refreshManagedRelayEnvironments();
          if (AsyncResult.isFailure(result)) {
            showFailure(
              m(msg`Could not remove ${{ name }} from ${{ connect: "T3 Connect" }}`),
              result,
            );
          } else if (!result.value) {
            Dialog.alert(
              m(msg("This list was out of date")),
              m(msg`${{ name }} was already removed or linked again.`),
            );
          }
        },
      } as const;
      const removeHere = { text: m(msg("Remove from this device")), onPress: confirmRemoveHere };
      Dialog.alert(
        m(relayRemovalCopy.title(name)),
        `${relayLinkedAtLabel(linkedAt, m, locale)}\n\n${m(relayRemovalCopy.warning)}`,
        options.device ? [cancel, removeHere, removeFromAccount] : [cancel, removeFromAccount],
      );
      return;
    }
    if (options?.device === false) {
      Dialog.alert(m(relayRemovalCopy.unavailableTitle(name)), m(relayRemovalCopy.unavailable));
      return;
    }
    confirmRemoveHere();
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
