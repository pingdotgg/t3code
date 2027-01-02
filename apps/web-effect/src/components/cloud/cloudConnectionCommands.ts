import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import { orchestrationProtocolCompatibilityError } from "@t3tools/client-runtime/connection";
import { errorI18nMessage, type MarkedText } from "@t3tools/client-runtime/errors";
import { AuthAccessWriteScope, AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { isHostedStaticApp } from "../../cloud/hostedApp.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { storedJson } from "../../lib/storage.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import * as Environments from "../../services/Environments.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import { AgentsPeerLinksTag } from "../../domain/settings/AgentsModel.ts";
import { MarkedTextSchema, RelayAccountTag } from "./t3ConnectCommands.ts";

// What apps/web's CloudEnvironmentConnectRows reads from relay discovery and the connection
// catalog, and its "Add" (registering a T3 Connect route in the catalog).

const textOf = (error: unknown): MarkedText | null =>
  errorI18nMessage(error) ??
  (error instanceof Error && error.message.trim().length > 0 ? [error.message] : null);

/** One machine T3 Connect lists for the account, with what the rows draw for it. */
export const ConnectMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  availability: Schema.Literals(["checking", "online", "offline", "error"]),
  /** The relay's offline reason, for client-runtime's relayOfflineReasonMessage. */
  offlineReason: Schema.NullOr(Schema.Literal("tunnel_released")),
  /** Why this client cannot talk to the machine's server, when it cannot. */
  compatibilityError: Schema.NullOr(MarkedTextSchema),
  error: Schema.NullOr(MarkedTextSchema),
  machine: EnvironmentMachineKind,
  providerKind: Schema.String,
});
export type ConnectMachine = typeof ConnectMachine.Type;

export const ConnectDiscovery = Schema.Struct({
  machines: Schema.Array(ConnectMachine),
  listed: Schema.Boolean,
  refreshing: Schema.Boolean,
  offline: Schema.Boolean,
  error: Schema.NullOr(MarkedTextSchema),
});
export type ConnectDiscovery = typeof ConnectDiscovery.Type;

/** Subscribes `key` to relay discovery, each change as `toMessage(discovery)`. */
export const connectDiscoverySubscription = <M>(
  key: string,
  toMessage: (discovery: ConnectDiscovery) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
        connect.discovery.pipe(
          Stream.map((state): ConnectDiscovery => ({
            machines: [...state.environments.values()].map(
              ({ environment, availability, status, error }) => {
                const relayStatus = Option.getOrNull(status);
                const descriptor = relayStatus?.descriptor;
                const compatibility =
                  descriptor === undefined
                    ? null
                    : orchestrationProtocolCompatibilityError(descriptor);
                return {
                  environmentId: environment.environmentId,
                  label: environment.label,
                  availability,
                  offlineReason: relayStatus?.offlineReason ?? null,
                  compatibilityError: compatibility === null ? null : textOf(compatibility),
                  error: Option.match(error, { onNone: () => null, onSome: textOf }),
                  machine: resolveEnvironmentMachineKind(
                    descriptor === undefined ? null : { environment: descriptor },
                  ),
                  providerKind: environment.endpoint.providerKind,
                };
              },
            ),
            listed: state.listed,
            refreshing: state.refreshing,
            offline: state.offline,
            error: Option.match(state.error, { onNone: () => null, onSome: textOf }),
          })),
          Stream.map(toMessage),
        ),
      ),
    ),
  );

/** Saved environments that already have a T3 Connect route in the catalog. */
export const relayManagedSubscription = <M>(
  key: string,
  toMessage: (ids: ReadonlyArray<EnvironmentId>) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
        connect.relayManaged.pipe(Stream.map(toMessage)),
      ),
    ),
  );

/** Runs relay discovery once while subscribed, as apps/web's rows do on mount. */
export const refreshDiscoveryOnMount = (key: string) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
        Stream.fromEffect(connect.refreshDiscovery).pipe(Stream.drain),
      ),
    ),
  );

export const ConnectOutcome = Schema.Struct({
  error: Schema.NullOr(MarkedTextSchema),
  traceId: Schema.NullOr(Schema.String),
});
export type ConnectOutcome = typeof ConnectOutcome.Type;

/** Saves a T3 Connect route for a machine: a new environment, or a fallback route for one. */
export class ConnectRelayEnvironment extends Command.Service<ConnectRelayEnvironment>()(
  "t3-connect/ConnectRelayEnvironment",
  {
    args: { environmentId: EnvironmentId, label: Schema.String },
    success: ConnectOutcome,
    invalidates: () => [RelayAccountTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId, label }) =>
        connect.connectRelayEnvironment(environmentId, label).pipe(
          Effect.as<ConnectOutcome>({ error: null, traceId: null }),
          Effect.catchTags({
            CloudEnvironmentLinkError: (error) =>
              Effect.logError("[t3-connect] Could not connect environment", { error }).pipe(
                Effect.as<ConnectOutcome>({
                  error: error.i18nMessage,
                  traceId: error.traceId ?? null,
                }),
              ),
          }),
        );
    }),
  );
}

// Sign-out clears environments, so the wizard opt-out persists separately (apps/web's key).
export const connectOnboardingOptOut = storedJson(
  "t3code:connect-onboarding-opt-out:v1",
  Schema.Struct({ optOutAccounts: Schema.Array(Schema.String) }),
);

/** "Don't show this again": adds the account to the stored opt-out list. */
export const OptOutOfConnectOnboarding = Command.make(
  "t3-connect/OptOutOfConnectOnboarding",
  { args: { accountId: Schema.String } },
  Effect.fn("OptOutOfConnectOnboarding")(function* ({ accountId }) {
    const stored = Option.match(yield* connectOnboardingOptOut.get, {
      onNone: (): ReadonlyArray<string> => [],
      onSome: (state) => state.optOutAccounts,
    });
    if (!stored.includes(accountId)) {
      yield* connectOnboardingOptOut.set({ optOutAccounts: [...stored, accountId] });
    }
    return Component.noop;
  }),
);

/** What the T3 Connect setup wizard needs to open for a fresh sign-in. */
export const ConnectOnboardingPrepared = Schema.Struct({
  /** Opted out for this account, or the empty hosted home adds its computers instead. */
  skip: Schema.Boolean,
  primaryId: Schema.NullOr(EnvironmentId),
  /** Read, write and configure relay, and no policy that turns Connect off. */
  canManageRelay: Schema.Boolean,
  /** Whether this session may require approval for new devices (`access:write`). */
  canRequireApproval: Schema.Boolean,
  approvalRequired: Schema.Boolean,
  linkState: Schema.NullOr(EnvironmentCloudLinkStateResult),
  linkError: Schema.NullOr(MarkedTextSchema),
});
export type ConnectOnboardingPrepared = typeof ConnectOnboardingPrepared.Type;

export class PrepareConnectOnboarding extends Command.Service<PrepareConnectOnboarding>()(
  "t3-connect/PrepareConnectOnboarding",
  { args: { accountId: Schema.String }, success: ConnectOnboardingPrepared },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const environments = yield* Environments.Environments;
      const serverConfig = yield* ServerConfig.ServerConfig;
      return ({ accountId }) =>
        Effect.gen(function* () {
          const optedOut = Option.match(yield* connectOnboardingOptOut.get, {
            onNone: () => false,
            onSome: (state) => state.optOutAccounts.includes(accountId),
          });
          // The empty hosted home already adds account computers after sign-in.
          const homeScreenAddsComputers =
            isHostedStaticApp() &&
            Option.match(yield* Stream.runHead(environments.entries), {
              onNone: () => false,
              onSome: (entries) => entries.length === 0,
            });
          const skip = optedOut || homeScreenAddsComputers;
          const primaryId = skip
            ? null
            : Option.getOrNull(
                yield* environments.primaryId.pipe(Effect.timeoutOption("5 seconds")),
              );
          if (primaryId === null) {
            return {
              skip,
              primaryId,
              canManageRelay: false,
              canRequireApproval: false,
              approvalRequired: false,
              linkState: null,
              linkError: null,
            };
          }
          const access = yield* connect.access(primaryId);
          const grants = yield* environments
            .sessionGrants(primaryId)
            .pipe(Effect.orElseSucceed(() => ({ authenticated: false, scopes: [] as const })));
          const config = Option.getOrNull(
            yield* serverConfig.config.pipe(
              Stream.runHead,
              Effect.timeoutOption("5 seconds"),
              Effect.map(Option.flatten),
            ),
          );
          // A policy that turns Connect off leaves nothing to publish; reaching other devices still works.
          const connectAllowed =
            managedCapabilityDenial(access.managedPolicy ?? undefined, "connect") === undefined;
          const canManageRelay =
            access.canReadRelay &&
            access.canWriteRelay &&
            access.canConfigureRelay &&
            connectAllowed;
          const link = canManageRelay
            ? yield* connect.linkState(primaryId).pipe(Effect.result)
            : null;
          return {
            skip,
            primaryId,
            canManageRelay,
            canRequireApproval: grants.scopes.some((scope) => scope === AuthAccessWriteScope),
            approvalRequired: config?.settings.requireConnectDeviceApproval === true,
            linkState: link?._tag === "Success" ? link.success : null,
            linkError: link?._tag === "Failure" ? link.failure.i18nMessage : null,
          };
        });
    }),
  );
}

/** One machine the link dialog offers (client-runtime's LinkableMachine without `linked`). */
export const LinkMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
  connected: Schema.Boolean,
  /** Found on the user's T3 Connect account rather than saved in this client. */
  connectOnly: Schema.Boolean,
  urls: Schema.Array(Schema.String),
});
export type LinkMachine = typeof LinkMachine.Type;

/** The machines the link dialog offers, read once as it opens. */
export class LoadLinkMachines extends Command.Service<LoadLinkMachines>()(
  "t3-connect/LoadLinkMachines",
  { success: Schema.Array(LinkMachine) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return () =>
        connect.linkableMachines.pipe(
          Effect.map((machines) =>
            machines.map(({ environmentId, label, machine, connected, connectOnly, urls }) => ({
              environmentId,
              label,
              machine,
              connected,
              connectOnly,
              urls: [...urls],
            })),
          ),
        );
    }),
  );
}

/** Whether this client may mint a link code on the picked machine itself. */
export class CheckLinkMint extends Command.Service<CheckLinkMint>()("t3-connect/CheckLinkMint", {
  args: { environmentId: EnvironmentId },
  success: Schema.Struct({ environmentId: EnvironmentId, mintable: Schema.Boolean }),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      return ({ environmentId }) =>
        connect
          .canMintPeerPairingCode(environmentId)
          .pipe(Effect.map((mintable) => ({ environmentId, mintable })));
    }),
  );
}

const isPeerLinkError = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "_tag" in cause && cause._tag === "PeerLinkError";

export const LinkMachineOutcome = Schema.Struct({
  /** Null when linked; otherwise what failed (the toast's description, marked text). */
  error: Schema.NullOr(MarkedTextSchema),
  /** Minting failed, so the dialog asks for a pasted code instead. */
  mintFailed: Schema.Boolean,
  /**
   * The linking server's own advice (a `PeerLinkError`), such as how to turn linking on at the
   * peer: shown whole, since the part a user acts on can come last.
   */
  fullDescription: Schema.optionalKey(Schema.Boolean),
});
export type LinkMachineOutcome = typeof LinkMachineOutcome.Type;

/**
 * apps/web's LinkEnvironmentDialog submit: mints the code on the picked machine when this client
 * may, then links the primary environment to it.
 */
export class LinkToMachine extends Command.Service<LinkToMachine>()("t3-connect/LinkToMachine", {
  args: {
    urls: Schema.Array(Schema.String),
    pairingCode: Schema.String,
    access: AuthMcpClientAccess,
    /** The picked machine, when the address is one of this app's own for it. */
    expected: Schema.NullOr(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
    /** Mint the code on `expected` instead of using `pairingCode`. */
    mint: Schema.Boolean,
    /** The environment the link is made on; this page's own when absent. */
    source: Schema.optionalKey(EnvironmentId),
  },
  success: LinkMachineOutcome,
  invalidates: () => [AgentsPeerLinksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      const services = yield* EnvironmentServices.EnvironmentServices;
      return ({ urls, pairingCode, access, expected, mint, source }) =>
        Effect.gen(function* () {
          const [url, ...alternateUrls] = urls;
          if (url === undefined) return { error: null, mintFailed: false };
          const code =
            mint && expected !== null
              ? yield* connect
                  .mintPeerPairingCode(expected.environmentId, access)
                  .pipe(Effect.result)
              : null;
          if (code !== null && code._tag === "Failure") {
            return { error: code.failure.i18nMessage, mintFailed: true };
          }
          const linkOn = (input: Parameters<typeof api.linkPeer>[0]) =>
            source === undefined
              ? api.linkPeer(input)
              : EnvironmentServices.inEnvironment(source)(
                  Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (routed) =>
                    routed.linkPeer(input),
                  ),
                ).pipe(
                  // The primary runs on this page's own service; another on its routed copy.
                  Effect.provideService(SettingsAgentsApi.SettingsAgentsApi, api),
                  Effect.provideService(EnvironmentServices.EnvironmentServices, services),
                );
          return yield* linkOn({
            url,
            ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
            ...(expected === null
              ? {}
              : { expectedEnvironmentId: expected.environmentId, expectedLabel: expected.label }),
            pairingCode: code === null ? pairingCode.trim() : code.success,
            access,
          }).pipe(
            Effect.as<LinkMachineOutcome>({ error: null, mintFailed: false }),
            Effect.catch((error) =>
              Effect.succeed<LinkMachineOutcome>({
                error: [failureReason(error.cause)],
                mintFailed: false,
                ...(isPeerLinkError(error.cause) ? { fullDescription: true } : {}),
              }),
            ),
          );
        });
    }),
  );
}
