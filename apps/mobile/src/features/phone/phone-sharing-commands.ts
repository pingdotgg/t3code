import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  deregisterManagedRelayEnvironment,
  managedRelaySessionAtom,
} from "@t3tools/client-runtime/relay";
import { request, runStream, subscribe } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentCommand,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type EnvironmentSharingMode, WS_METHODS } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/forkMessages";
import type { SavedRemoteConnection } from "../../lib/connection";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  phoneServerSettingsAtom,
  phoneSharingRecordAtom,
  savePhoneSharingRecord,
} from "../../state/phone-server-settings";
import { mobilePreferencesAtom } from "../../state/preferences";
import { savedRemoteConnectionAtom } from "../../state/use-remote-environment-registry";
import { workspaceConnections } from "../../state/workspace";
import { linkEnvironmentToCloudWithPreference } from "../cloud/linkEnvironment";
import {
  failWith,
  MODE_CHANGE_UNFINISHED,
  PhoneSharingError,
  readSharing,
  setServerSharingMode,
  stopServerSharing,
  waitForReachability,
} from "./phone-sharing";
import { createPhoneSharingController } from "./phone-sharing-controller";
import { phoneServerPort } from "./phone-setup";

const PAIRING_LINKS_TIMEOUT = Duration.seconds(10);
const SAVE_TIMEOUT = Duration.seconds(10);
// A deadline per step keeps one stalled call from holding up every later stop, sign-out included.
const RELAY_CLIENT_TIMEOUT = Duration.minutes(5);
const LINK_TIMEOUT = Duration.seconds(60);
const DEREGISTER_TIMEOUT = Duration.seconds(30);

const pairingLinkIds = Effect.fn("PhoneSharing.pairingLinkIds")(function* (
  environmentId: EnvironmentId,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const first = yield* registry
    .runStream(environmentId, subscribe(WS_METHODS.subscribeAuthAccess, {}))
    .pipe(
      Stream.filter((event) => event.type === "snapshot"),
      Stream.runHead,
      Effect.timeout(PAIRING_LINKS_TIMEOUT),
    );
  return Option.match(first, {
    onNone: () => [],
    onSome: (event) =>
      event.type === "snapshot" ? event.payload.pairingLinks.map((link) => link.id) : [],
  });
});

/** cloudflared runs the tunnel; the phone's Ubuntu starts without it. */
const ensureRelayClient = createRuntimeCommand(connectionAtomRuntime, {
  label: "phone-server:ensure-relay-client",
  execute: Effect.fn("PhoneSharing.ensureRelayClient")(function* (
    connection: SavedRemoteConnection,
  ) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const status = yield* registry
      .run(connection.environmentId, request(WS_METHODS.cloudGetRelayClientStatus, {}))
      .pipe(Effect.mapError(failWith(m(msg("Couldn't check for the T3 Connect relay client.")))));
    if (status.status === "available") return;
    if (status.status === "unsupported") {
      return yield* new PhoneSharingError({
        message: m(
          msg`T3 Connect has no relay client for ${{ platform: status.platform }}-${{ arch: status.arch }}.`,
        ),
      });
    }
    const installed = yield* registry
      .runStream(connection.environmentId, runStream(WS_METHODS.cloudInstallRelayClient, {}))
      .pipe(
        Stream.runLast,
        Effect.mapError(failWith(m(msg("Couldn't install the T3 Connect relay client.")))),
      );
    if (
      Option.isNone(installed) ||
      installed.value.type !== "complete" ||
      installed.value.status.status !== "available"
    ) {
      return yield* new PhoneSharingError({
        message: m(msg("The T3 Connect relay client didn't install.")),
      });
    }
  }, Effect.timeout(RELAY_CLIENT_TIMEOUT)),
});

const linkServer = createEnvironmentCommand(connectionAtomRuntime, {
  label: "phone-server:link",
  execute: (input: { readonly clerkToken: string; readonly liveActivitiesEnabled: boolean }) =>
    linkEnvironmentToCloudWithPreference(input).pipe(Effect.timeout(LINK_TIMEOUT)),
});

const stopOnServer = createRuntimeCommand(connectionAtomRuntime, {
  label: "phone-server:stop-sharing",
  execute: (connection: SavedRemoteConnection) =>
    stopServerSharing(connection, pairingLinkIds(connection.environmentId)),
});

const setModeOnServer = createRuntimeCommand(connectionAtomRuntime, {
  label: "phone-server:set-sharing-mode",
  execute: (input: {
    readonly connection: SavedRemoteConnection;
    readonly mode: EnvironmentSharingMode;
  }) => setServerSharingMode(input.connection, input.mode),
});

const deregisterPhone = createRuntimeCommand(connectionAtomRuntime, {
  label: "phone-server:deregister",
  execute: (
    input: { readonly accountId: string; readonly environmentId: EnvironmentId },
    registry,
  ) =>
    deregisterManagedRelayEnvironment(registry, input).pipe(
      // Deregistering is the goal, and an account with no such listing has reached it.
      Effect.catchIf(
        (error) => error._tag === "ManagedRelayRequestFailedError" && error.status === 404,
        () => Effect.void,
      ),
      Effect.timeout(DEREGISTER_TIMEOUT),
    ),
});

export const readPhoneSharing = createRuntimeCommand(connectionAtomRuntime, {
  label: "phone-server:read-sharing",
  execute: readSharing,
});

export const checkPhoneReachability = createRuntimeCommand(connectionAtomRuntime, {
  label: "phone-server:check-reachability",
  execute: waitForReachability,
});

const failureText = (
  result: AsyncResult.AsyncResult<unknown, unknown>,
  fallback: string,
): string | null => {
  if (AsyncResult.isSuccess(result)) return null;
  if (!AsyncResult.isFailure(result)) return fallback;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
};

const controller = createPhoneSharingController({
  // No deadline: deciding before the record loads would read a saved share as no share at all.
  hydrated: () =>
    Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, mobilePreferencesAtom, {
        suspendOnWaiting: true,
      }).pipe(Effect.asVoid),
    ),
  loadRecord: () => appAtomRegistry.get(phoneSharingRecordAtom),
  saveRecord: (record) =>
    Effect.runPromise(
      savePhoneSharingRecord(record).pipe(Effect.timeout(SAVE_TIMEOUT), Effect.asVoid),
    ),
  // Preferences that fail to load read as empty, so a connection can identify the phone too.
  phoneEnvironmentId: () =>
    appAtomRegistry.get(phoneServerSettingsAtom)?.environmentId ??
    appAtomRegistry
      .get(workspaceConnections.environmentsAtom)
      .find((environment) => phoneServerPort(environment.displayUrl) !== null)?.environmentId ??
    null,
  connectionFor: (environmentId) => appAtomRegistry.get(savedRemoteConnectionAtom(environmentId)),
  signedInAccount: () => appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null,
  readSharing: async (connection) => {
    const result = await runAtomCommand(appAtomRegistry, readPhoneSharing, connection, {
      reportFailure: false,
    });
    return AsyncResult.isSuccess(result) ? result.value : null;
  },
  ensureRelayClient: async (connection) =>
    failureText(
      await runAtomCommand(appAtomRegistry, ensureRelayClient, connection, {
        reportFailure: false,
      }),
      m(msg("Couldn't set up the T3 Connect relay client.")),
    ),
  // Fixed text, whatever went wrong: what matters is that old sign-ins may have survived.
  setSharingMode: async (connection, mode) =>
    AsyncResult.isSuccess(
      await runAtomCommand(
        appAtomRegistry,
        setModeOnServer,
        { connection, mode },
        { reportFailure: false },
      ),
    )
      ? null
      : m(MODE_CHANGE_UNFINISHED),
  stopOnServer: async (connection) =>
    failureText(
      await runAtomCommand(appAtomRegistry, stopOnServer, connection, { reportFailure: false }),
      m(msg("Couldn't stop sharing this phone.")),
    ),
  deregister: async (accountId, environmentId) =>
    failureText(
      await runAtomCommand(
        appAtomRegistry,
        deregisterPhone,
        { accountId, environmentId },
        { reportFailure: false },
      ),
      m(msg("Couldn't remove this phone from T3 Connect.")),
    ),
});

/**
 * Links the phone's server to the signed-in T3 Connect account with a managed tunnel. The
 * server keeps listening on loopback; cloudflared reaches it there and connects out.
 */
export const sharePhone = (input: {
  readonly connection: SavedRemoteConnection;
  readonly accountId: string;
  readonly clerkToken: string;
  readonly liveActivitiesEnabled: boolean;
  readonly mode: EnvironmentSharingMode;
}) =>
  controller.share(input.connection, input.accountId, input.mode, async () =>
    failureText(
      await runAtomCommand(
        appAtomRegistry,
        linkServer,
        {
          environmentId: input.connection.environmentId,
          input: {
            clerkToken: input.clerkToken,
            liveActivitiesEnabled: input.liveActivitiesEnabled,
          },
        },
        { reportFailure: false },
      ),
      m(msg("Couldn't share this phone.")),
    ),
  );

export const changePhoneSharingMode = (
  connection: SavedRemoteConnection,
  mode: EnvironmentSharingMode,
) => controller.changeMode(connection, mode);
export const stopPhoneSharing = () => controller.stop();
export const reconcilePhoneSharing = () => controller.reconcile();
export const releasePhoneSharing = () => controller.release();
export const stopPhoneSharingBeforeForgetting = () => controller.stopBeforeForgetting();

/**
 * Signing out or switching accounts ends sharing, as the phone would otherwise stay open to an
 * account this app no longer uses. The listing stays until that account signs in here again:
 * deregistering needs its sign-in, and Clerk's profile view has already ended it by now.
 */
export const stopPhoneSharingAfterSignOut = () => controller.stop();
