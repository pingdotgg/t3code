import * as Query from "effect/ui/Query";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { environmentAccessLists } from "@t3tools/client-runtime/environment-access";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { applyAuthAccessStreamEvent } from "@t3tools/client-runtime/state/auth";
import { type AuthAccessSnapshot } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  AccessLists,
  AgentsAccessTag,
  AgentsEnvironmentTag,
} from "../../domain/settings/AgentsModel.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";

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
  /** What this client's own session may do there, null until the environment has said. */
  scopes: Schema.NullOr(Schema.Array(AuthEnvironmentScope)),
});
export type AccessMember = typeof AccessMember.Type;

const hostOf = (address: string | null) =>
  address === null ? (globalThis.location?.host ?? "") : (URL.parse(address)?.host ?? address);

/**
 * Who can reach each environment switched on, as apps/web's createAccessEnvironmentsAtom follows
 * them: each connected one's access stream live, offline ones say so, and one whose session can't
 * read access is "denied".
 */
export class GetAccessAcrossEnvironments extends Query.StreamService<GetAccessAcrossEnvironments>()(
  "settings-agents/GetAccessAcrossEnvironments",
  {
    /** `connected` keys the read on the machines connected now; the read finds them itself. */
    args: { connected: Schema.Array(EnvironmentId) },
    success: Schema.Array(AccessMember),
    // Invalidating reopens every environment's stream, which is how a failed one is tried again.
    tags: [AgentsAccessTag, AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        ServerConfig.ServerConfig | EnvironmentServices.EnvironmentServices
      >();
      const failed = (failure: string) =>
        ({
          machine: resolveEnvironmentMachineKind(null),
          read: "failed",
          failure,
          canWrite: false,
          canCreateLink: false,
          lists: null,
          approvalRequired: null,
          scopes: null,
        }) as const;
      const follow = (entry: Environments.EnvironmentEntry) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const grants = yield* Effect.result(environments.sessionGrants(entry.environmentId));
            const scopes =
              grants._tag === "Success" && grants.success.authenticated
                ? grants.success.scopes
                : [];
            const canRead = scopes.includes(AuthAccessReadScope);
            const canWrite = scopes.includes(AuthAccessWriteScope);
            const config = Option.getOrNull(
              yield* EnvironmentServices.inEnvironment(entry.environmentId)(
                Stream.runHead(
                  Stream.unwrap(Effect.map(ServerConfig.ServerConfig, (service) => service.config)),
                ),
              ).pipe(
                Effect.provideContext(context),
                Effect.orElseSucceed(() => Option.none()),
              ),
            );
            const member = (
              lists: AccessMember["lists"],
              failure: string | null,
            ): Omit<AccessMember, "environmentId" | "label" | "online"> => ({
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
              scopes:
                grants._tag === "Success"
                  ? AUTH_SCOPE_OPTIONS.flatMap(({ scope }) =>
                      sessionGrantsScope(grants.success, scope) ? [scope] : [],
                    )
                  : null,
            });
            if (!canRead) {
              return Stream.succeed(
                member(null, grants._tag === "Failure" ? grants.failure.message : null),
              );
            }
            return environments
              .rpc(entry.environmentId)
              .follow((client) => client[WS_METHODS.subscribeAuthAccess]({}))
              .pipe(
                Stream.mapAccum(
                  (): AuthAccessSnapshot | null => null,
                  (current, event) => {
                    const next =
                      event.type === "snapshot"
                        ? event.payload
                        : current === null
                          ? null
                          : applyAuthAccessStreamEvent(current, event);
                    return [next, next === null ? [] : [next]];
                  },
                ),
                Stream.map((snapshot) => member(environmentAccessLists(snapshot), null)),
                // Lost connections are retried within the stream, so a failure is final.
                Stream.catch((error) =>
                  Stream.succeed(
                    member(
                      null,
                      SettingsAgentsApi.settingsAgentsErrorText(
                        new SettingsAgentsApi.SettingsAgentsRequestError({
                          operation: "access",
                          cause: error,
                        }),
                      ),
                    ),
                  ),
                ),
              );
          }),
        ).pipe(Stream.catchCause((cause) => Stream.succeed(failed(Cause.pretty(cause)))));
      return () =>
        environments.entries.pipe(
          Stream.map((entries) => {
            const listed = entries.filter((entry) => entry.primary || entry.enabled !== false);
            // Two machines can share a name; the picker tells them apart by host the same way.
            return listed.map((entry) => ({
              entry,
              label: listed.some(
                (other) =>
                  other.environmentId !== entry.environmentId && other.label === entry.label,
              )
                ? `${entry.label} · ${hostOf(entry.address)}`
                : entry.label,
              online: entry.phase === "connected",
            }));
          }),
          // Only what changes a member reopens the streams.
          Stream.changesWith(
            (left, right) =>
              left.length === right.length &&
              left.every(
                (each, index) =>
                  each.entry.environmentId === right[index]!.entry.environmentId &&
                  each.label === right[index]!.label &&
                  each.online === right[index]!.online,
              ),
          ),
          Stream.switchMap((listed) =>
            listed.length === 0
              ? Stream.succeed<ReadonlyArray<AccessMember>>([])
              : Stream.zipLatestAll(
                  ...listed.map(({ entry, label, online }) => {
                    const base = { environmentId: entry.environmentId, label, online };
                    return (
                      online
                        ? follow(entry)
                        : Stream.succeed({ ...failed(""), read: "pending" as const, failure: null })
                    ).pipe(Stream.map((member): AccessMember => ({ ...base, ...member })));
                  }),
                ),
          ),
        );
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
