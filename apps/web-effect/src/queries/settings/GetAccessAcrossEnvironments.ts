import * as Query from "effect/ui/Query";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  type EnvironmentAccessLists,
  environmentAccessLists,
} from "@t3tools/client-runtime/environment-access";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthClientMetadata,
  AuthConnectDevice,
  AuthConnectDeviceRequest,
  AuthEnvironmentScope,
  ServerAuthSessionMethod,
} from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { AgentsAccessTag, AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";

const AccessPairingLink = Schema.Struct({
  id: Schema.String,
  scopes: Schema.Array(AuthEnvironmentScope),
  subject: Schema.String,
  label: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  connectDeviceRequest: Schema.optionalKey(AuthConnectDeviceRequest),
});

const AccessClientSession = Schema.Struct({
  sessionId: AuthSessionId,
  subject: Schema.String,
  scopes: Schema.Array(AuthEnvironmentScope),
  method: ServerAuthSessionMethod,
  client: AuthClientMetadata,
  issuedAt: Schema.String,
  expiresAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  connected: Schema.Boolean,
  current: Schema.Boolean,
  proofKeyThumbprint: Schema.optionalKey(Schema.String),
});

/** client-runtime's `EnvironmentAccessLists`, which keeps the keys and scopes the matrix needs. */
export const AccessLists = Schema.Struct({
  pairingLinks: Schema.Array(AccessPairingLink),
  connectDeviceRequests: Schema.Array(AccessPairingLink),
  clientSessions: Schema.Array(AccessClientSession),
  connectDevices: Schema.NullOr(Schema.Array(AuthConnectDevice)),
});
type ListsMatch<A extends EnvironmentAccessLists> = A;
export type AccessLists = ListsMatch<typeof AccessLists.Type>;

/** What client-runtime's `AccessEnvironment` is made of, read for one environment. */
export const AccessMember = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
  online: Schema.Boolean,
  read: Schema.Literals(["ready", "pending", "failed", "denied"]),
  /** Why the read failed, null unless it did. */
  failure: Schema.NullOr(Schema.String),
  canWrite: Schema.Boolean,
  canCreateLink: Schema.Boolean,
  lists: Schema.NullOr(AccessLists),
  /** The host's setting, null on older servers. */
  approvalRequired: Schema.NullOr(Schema.Boolean),
});
export type AccessMember = typeof AccessMember.Type;

const hostOf = (address: string | null) =>
  address === null ? (globalThis.location?.host ?? "") : (URL.parse(address)?.host ?? address);

/**
 * Who can reach each environment switched on, as apps/web's createAccessEnvironmentsAtom reads
 * them: offline ones say so, and one whose session can't read access is "denied".
 */
export class GetAccessAcrossEnvironments extends Query.Service<GetAccessAcrossEnvironments>()(
  "settings-agents/GetAccessAcrossEnvironments",
  {
    /** `connected` keys the read on the machines connected now; the read finds them itself. */
    args: { connected: Schema.Array(EnvironmentId) },
    success: Schema.Array(AccessMember),
    staleTime: "30 seconds",
    tags: [AgentsAccessTag, AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        | SettingsAgentsApi.SettingsAgentsApi
        | ServerConfig.ServerConfig
        | EnvironmentServices.EnvironmentServices
      >();
      const read = Effect.fn("GetAccessAcrossEnvironments.read")(function* (
        entry: Environments.EnvironmentEntry,
      ) {
        const grants = yield* Effect.result(environments.sessionGrants(entry.environmentId));
        const scopes =
          grants._tag === "Success" && grants.success.authenticated ? grants.success.scopes : [];
        const canRead = scopes.includes(AuthAccessReadScope);
        const canWrite = scopes.includes(AuthAccessWriteScope);
        return yield* EnvironmentServices.inEnvironment(entry.environmentId)(
          Effect.gen(function* () {
            const config = Option.getOrNull(
              yield* Stream.runHead(
                Stream.unwrap(Effect.map(ServerConfig.ServerConfig, (service) => service.config)),
              ).pipe(Effect.orElseSucceed(() => Option.none())),
            );
            const snapshot = canRead
              ? yield* Effect.result(
                  Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) => api.accessSnapshot),
                )
              : null;
            const lists =
              snapshot?._tag === "Success" && snapshot.success !== null
                ? environmentAccessLists(snapshot.success)
                : null;
            const failure =
              lists !== null
                ? null
                : grants._tag === "Failure"
                  ? grants.failure.message
                  : snapshot?._tag === "Failure"
                    ? SettingsAgentsApi.settingsAgentsErrorText(snapshot.failure)
                    : null;
            return {
              machine: resolveEnvironmentMachineKind(config),
              read:
                lists !== null
                  ? "ready"
                  : failure !== null
                    ? "failed"
                    : grants._tag === "Success" && !canRead
                      ? "denied"
                      : "pending",
              failure,
              canWrite,
              canCreateLink:
                canWrite &&
                managedCapabilityDenial(config?.managedPolicy, "remoteClients") === undefined,
              lists,
              approvalRequired: config?.settings.requireConnectDeviceApproval ?? null,
            } as const;
          }),
        );
      });
      return () =>
        Effect.gen(function* () {
          const entries = Option.getOrElse(yield* Stream.runHead(environments.entries), () => []);
          const listed = entries.filter((entry) => entry.primary || entry.enabled !== false);
          // Two machines can share a name; the picker tells them apart by host the same way.
          const labelOf = (entry: Environments.EnvironmentEntry) =>
            listed.some(
              (other) => other.environmentId !== entry.environmentId && other.label === entry.label,
            )
              ? `${entry.label} · ${hostOf(entry.address)}`
              : entry.label;
          return yield* Effect.forEach(
            listed,
            (entry) => {
              const base = {
                environmentId: entry.environmentId,
                label: labelOf(entry),
                online: entry.phase === "connected",
              };
              return entry.phase !== "connected"
                ? Effect.succeed<AccessMember>({
                    ...base,
                    machine: resolveEnvironmentMachineKind(null),
                    read: "pending",
                    failure: null,
                    canWrite: false,
                    canCreateLink: false,
                    lists: null,
                    approvalRequired: null,
                  })
                : read(entry).pipe(
                    Effect.map((member): AccessMember => ({ ...base, ...member })),
                    Effect.catchCause((cause) =>
                      Effect.succeed<AccessMember>({
                        ...base,
                        machine: resolveEnvironmentMachineKind(null),
                        read: "failed" as const,
                        failure: String(cause),
                        canWrite: false,
                        canCreateLink: false,
                        lists: null,
                        approvalRequired: null,
                      }),
                    ),
                  );
            },
            { concurrency: "unbounded" },
          );
        }).pipe(Effect.provideContext(context));
    }),
  );
}

/** This browser's DPoP device key, null while unknown or without one. */
export class GetDeviceKey extends Query.Service<GetDeviceKey>()("settings-agents/GetDeviceKey", {
  success: Schema.NullOr(Schema.String),
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return () => environments.deviceKey;
    }),
  );
}
