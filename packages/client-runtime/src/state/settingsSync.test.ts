import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ServerSettingsError,
  WS_METHODS,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as SettingsSync from "./settingsSync.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envReadOnly = EnvironmentId.make("env-guest");

describe("SettingsSync client carrier", () => {
  it.effect(
    "pushes merged entries only to stale writable environments, skips read-only ones, and retries once",
    () =>
      Effect.gen(function* () {
        const entryA: SettingsSyncEntries = {
          threadGroupsEnabled: { value: true, stamp: { ms: 2000, counter: 0, envId: envA } },
          "item:defaultProjectScripts:lint": {
            value: {
              id: "lint",
              name: "Lint",
              command: "pnpm lint",
              icon: "play",
              runOnWorktreeCreate: true,
              previewUrl: "https://local.invalid",
            },
            stamp: { ms: 2000, counter: 1, envId: envA },
          },
          "item:mcpServers:deadbolt": {
            value: {
              enabled: true,
              transport: { type: "stdio", command: "deadbolt", args: [], env: [] },
            },
            stamp: { ms: 2001, counter: 0, envId: envA },
          },
        };
        const entryReadOnly: SettingsSyncEntries = {
          promptSuggestionsEnabled: {
            value: false,
            stamp: { ms: 9000, counter: 0, envId: envReadOnly },
          },
        };
        const pushes = new Map<EnvironmentId, ServerSettingsPatch[]>();
        let failFirstB = true;
        const bSucceeded = yield* Deferred.make<void>();

        const makeSupervisor = (environmentId: EnvironmentId) =>
          Effect.gen(function* () {
            const client = {
              [WS_METHODS.serverUpdateSettings]: ({
                patch,
              }: {
                readonly patch: ServerSettingsPatch;
              }) =>
                Effect.gen(function* () {
                  pushes.set(environmentId, [...(pushes.get(environmentId) ?? []), patch]);
                  if (environmentId === envB && failFirstB) {
                    failFirstB = false;
                    return yield* new ServerSettingsError({
                      settingsPath: "settings.json",
                      operation: "write-file",
                      cause: "transient",
                    });
                  }
                  if (environmentId === envB) yield* Deferred.succeed(bSucceeded, undefined);
                  return DEFAULT_SERVER_SETTINGS;
                }),
            } as unknown as RpcSession["client"];
            const session = yield* SubscriptionRef.make(Option.some({ client }));
            return EnvironmentSupervisor.of({
              target: { environmentId, label: environmentId },
              session,
            } as unknown as EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>([
          [envA, yield* makeSupervisor(envA)],
          [envB, yield* makeSupervisor(envB)],
          [envReadOnly, yield* makeSupervisor(envReadOnly)],
        ]);
        const liveSyncedSettings = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, SettingsSyncEntries>
        >(
          new Map([
            [envA, entryA],
            [envB, {}],
            [envReadOnly, entryReadOnly],
          ]),
        );

        const layer = SettingsSync.layer.pipe(
          Layer.provide(
            Layer.succeed(
              EnvironmentRegistry,
              EnvironmentRegistry.of({
                run: (id, effect) =>
                  Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(id)!),
              } as Pick<EnvironmentRegistry["Service"], "run"> as EnvironmentRegistry["Service"]),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              EnvironmentServers.EnvironmentServers,
              EnvironmentServers.EnvironmentServers.of({
                liveSyncedSettings,
              } as Pick<
                EnvironmentServers.EnvironmentServers["Service"],
                "liveSyncedSettings"
              > as EnvironmentServers.EnvironmentServers["Service"]),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              EnvironmentSessions.EnvironmentSessions,
              EnvironmentSessions.EnvironmentSessions.of({
                authorize: (id, _method, input) => {
                  if (id === envReadOnly) {
                    return Effect.fail(
                      new EnvironmentAuthorizationError({
                        message: "read-only",
                        requiredScope: AuthSettingsWriteScope,
                        requiredPermission: "settings.write",
                      }),
                    );
                  }
                  const patch = (input as { readonly patch?: ServerSettingsPatch } | undefined)
                    ?.patch;
                  if (id === envB && patch?.mcpServers !== undefined) {
                    return Effect.fail(
                      new EnvironmentAuthorizationError({
                        message: "providers:manage required",
                        requiredScope: AuthSettingsWriteScope,
                        requiredPermission: "providers.manage",
                      }),
                    );
                  }
                  return Effect.void;
                },
              } as Pick<
                EnvironmentSessions.EnvironmentSessions["Service"],
                "authorize"
              > as EnvironmentSessions.EnvironmentSessions["Service"]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(bSucceeded);
          expect(pushes.get(envA)).toBeUndefined();
          expect(pushes.get(envReadOnly)).toBeUndefined();
          expect(pushes.get(envB)).toHaveLength(2);
          expect(pushes.get(envB)?.[1]).toEqual({
            mergeSyncedSettings: {
              threadGroupsEnabled: entryA.threadGroupsEnabled,
              "item:defaultProjectScripts:lint": {
                value: {
                  id: "lint",
                  name: "Lint",
                  command: "pnpm lint",
                  icon: "play",
                  runOnWorktreeCreate: false,
                  runOnSettle: false,
                },
                stamp: { ms: 2000, counter: 1, envId: envA },
              },
            },
          });
        }).pipe(Effect.provide(layer));
      }),
  );
});
