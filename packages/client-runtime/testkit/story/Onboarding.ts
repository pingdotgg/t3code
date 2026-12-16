import { EnvironmentId, type DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as TokenStore from "../../src/authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  SshConnectionProfile,
  type ConnectionCatalogEntry,
} from "../../src/connection/catalog.ts";
import { makeEncryptedRelay } from "../../src/connection/encryptedRelay.ts";
import { BearerConnectionTarget, type ConnectionBlockedError } from "../../src/connection/model.ts";
import { prepareBearerConnectionUpdate } from "../../src/connection/onboarding.ts";
import { Client, doStep, expectStep } from "./Actors.ts";
import { createStoryStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: 22,
};

const onboardingStore = createStoryStore(() => ({
  rememberedRelayGenerations: new Map<
    string,
    { readonly generation: number; readonly learnedRouteId: string }
  >(),
}));

const allRoutes = (entry: ConnectionCatalogEntry) => [
  { target: entry.target, profile: entry.profile },
  ...(entry.alternateRoutes ?? []),
];

const findLearnedRouteId = (entry: ConnectionCatalogEntry): string => {
  const learned = allRoutes(entry).find(
    (r) =>
      Option.isSome(r.profile) &&
      r.profile.value._tag === "BearerConnectionProfile" &&
      r.profile.value.learned === true,
  );
  expect(learned).toBeDefined();
  if (learned === undefined || learned.target._tag !== "BearerConnectionTarget") {
    throw new Error(`No learned BearerConnectionTarget found for '${entry.target.environmentId}'`);
  }
  return learned.target.connectionId;
};

const requireEntry = Effect.fn("OnboardingStory.requireEntry")(function* (
  state: ClientStoryState,
  ref: HostRef,
) {
  const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(ref.environmentId);
  if (entry === undefined) throw new Error(`Environment '${ref.environmentId}' is not registered`);
  return entry;
});

const toEnvId = (id: EnvironmentId | string): EnvironmentId =>
  typeof id === "string" ? EnvironmentId.make(id) : id;

export const Onboarding = {
  expectPairBlocked(
    ref: HostRef,
    options: {
      readonly host?: string;
      readonly pairingCode: string;
      readonly expectedEnvironmentId?: EnvironmentId;
      readonly reason: ConnectionBlockedError["reason"];
      readonly traceId?: string;
      readonly expectZeroTokenExchanges?: boolean;
      readonly expectNoServerUpdateRequired?: boolean;
    },
  ): StoryStep {
    return expectStep(`pairing ${ref.environmentId} blocked (${options.reason})`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          state.onboarding().registerPairing({
            host: options.host ?? ref.options.httpBaseUrl,
            pairingCode: options.pairingCode,
            ...(options.expectedEnvironmentId === undefined
              ? {}
              : { expectedEnvironmentId: options.expectedEnvironmentId }),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const fail = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        expect(fail?._tag).toBe("Fail");
        if (fail?._tag === "Fail") {
          expect(fail.error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: options.reason,
            ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
          });
          if (options.expectNoServerUpdateRequired === true) {
            expect(fail.error).not.toHaveProperty("serverUpdateRequired");
          }
        }
        if (options.expectZeroTokenExchanges === true) {
          expect(
            state.host(ref).httpRequests.filter((r) => r.pathname === "/oauth/token"),
          ).toHaveLength(0);
        }
      }),
    );
  },

  expectPairFailed(
    ref: HostRef,
    options: {
      readonly host?: string;
      readonly pairingCode: string;
      readonly expectZeroTokenExchanges?: boolean;
    },
  ): StoryStep {
    return expectStep(`pairing ${ref.environmentId} fails`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          state.onboarding().registerPairing({
            host: options.host ?? ref.options.httpBaseUrl,
            pairingCode: options.pairingCode,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (options.expectZeroTokenExchanges === true) {
          expect(
            state.host(ref).httpRequests.filter((r) => r.pathname === "/oauth/token"),
          ).toHaveLength(0);
        }
      }),
    );
  },

  pinNoise(ref: HostRef): StoryStep {
    return doStep(`pin Noise key for ${ref.environmentId}`, (state) => {
      state.pinNoise(ref);
    });
  },

  expectNoiseEnrollStorageFailurePreservesEnabled(ref: HostRef): StoryStep {
    return expectStep(`Noise enroll storage failure keeps ${ref.environmentId} enabled`, (state) =>
      Effect.gen(function* () {
        const registry = state.registry();
        const before = (yield* SubscriptionRef.get(registry.entries)).get(ref.environmentId);
        expect(before?.enabled).toBe(true);
        const failure = new Error("Storage is full");
        const noise = makeEncryptedRelay({
          enabled: () => true,
          loadPeer: Effect.die("Enrollment does not use a transport"),
          storage: Effect.succeed({
            getItem: () => Effect.succeed(null),
            setItem: () => Effect.fail(failure),
          }),
        });
        const actual = yield* noise
          .enroll({
            pin: { environmentId: ref.environmentId, key: new Uint8Array(32) },
            replacePin: false,
          })
          .pipe(Effect.provide(state.runtimeContext()), Effect.flip);
        expect(actual).toBe(failure);
        expect((yield* SubscriptionRef.get(registry.entries)).get(ref.environmentId)).toEqual(
          before,
        );
      }),
    );
  },

  expectConcurrentPairingRaceBlocked(attacker: HostRef, existingHost: HostRef): StoryStep {
    return expectStep(
      `concurrent pairing race on ${attacker.environmentId} blocked when ${existingHost.environmentId} saved mid-exchange`,
      (state) =>
        Effect.gen(function* () {
          const attackerHost = state.host(attacker);
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          attackerHost.setHttpHandler("/oauth/token", ({ headers }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              return Response.json({
                access_token: "race-access-token",
                issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                token_type: headers.get("dpop") !== null ? "DPoP" : "Bearer",
                expires_in: 3_600,
                scope: "orchestration:read orchestration:operate",
              });
            }),
          );
          const pairing = yield* state
            .onboarding()
            .registerPairing({ host: attackerHost.httpBaseUrl, pairingCode: "race-token" })
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(started);
          yield* Client.registerBearer(existingHost).run(state);
          yield* Client.setEnabled(existingHost, false).run(state);
          const before = yield* SubscriptionRef.get(state.registry().entries);
          yield* Deferred.succeed(release, undefined);
          attackerHost.setHttpHandler("/oauth/token", undefined);

          const outcome = yield* Fiber.join(pairing);
          expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "ConnectionBlockedError", reason: "configuration" },
          });
          expect(yield* SubscriptionRef.get(state.registry().entries)).toEqual(before);
        }),
    );
  },

  expectTokenExchangeRequest(
    ref: HostRef,
    expected: {
      readonly subjectToken: string;
      readonly omitScope?: boolean;
      readonly clientLabel?: string;
      readonly clientDeviceType?: string;
      readonly clientOs?: string;
    },
  ): StoryStep {
    return expectStep(`verify /oauth/token request on ${ref.environmentId}`, (state) => {
      const tokenReq = state.host(ref).httpRequests.find((r) => r.pathname === "/oauth/token");
      expect(tokenReq).toBeDefined();
      const form = new URLSearchParams(tokenReq?.body ?? "");
      expect(form.get("subject_token")).toBe(expected.subjectToken);
      if (expected.omitScope === true) expect(form.has("scope")).toBe(false);
      if (expected.clientLabel !== undefined)
        expect(form.get("client_label")).toBe(expected.clientLabel);
      if (expected.clientDeviceType !== undefined) {
        expect(form.get("client_device_type")).toBe(expected.clientDeviceType);
      }
      if (expected.clientOs !== undefined) expect(form.get("client_os")).toBe(expected.clientOs);
    });
  },

  expectBearerUrlUpdate(
    ref: HostRef,
    options: {
      readonly connectionId?: string;
      readonly httpBaseUrl: string;
      readonly expectedHttpBaseUrl: string;
      readonly expectedWsBaseUrl: string;
    },
  ): StoryStep {
    return expectStep(`prepareBearerConnectionUpdate normalizes ${options.httpBaseUrl}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const connectionId =
          options.connectionId ?? `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
        const cred = state.storage.credentials.get(connectionId);
        if (cred === undefined) throw new Error(`No credential found for '${connectionId}'`);
        const updated = yield* prepareBearerConnectionUpdate({
          input: { environmentId: ref.environmentId, httpBaseUrl: options.httpBaseUrl },
          entry: Option.some(entry),
          credential: Option.some(cred),
        });
        expect(updated.profile).toMatchObject({
          httpBaseUrl: options.expectedHttpBaseUrl,
          wsBaseUrl: options.expectedWsBaseUrl,
        });
        expect(updated.target.environmentId).toBe(ref.environmentId);
      }),
    );
  },

  pairDirectly(
    ref: HostRef,
    options?: {
      readonly expectFailure?: boolean;
      readonly expectRevokedPairingLinks?: ReadonlyArray<string>;
      readonly expectZeroPairingMints?: boolean;
    },
  ): StoryStep {
    return doStep(
      `pairDirectly ${options?.expectFailure ? "fails " : ""}on ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const routeId = findLearnedRouteId(yield* requireEntry(state, ref));
          const call = state
            .onboarding()
            .pairDirectly({ environmentId: ref.environmentId, routeId });
          if (options?.expectFailure === true) {
            expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
            if (options.expectRevokedPairingLinks !== undefined) {
              expect(state.host(ref).revokedPairingLinks).toEqual(
                options.expectRevokedPairingLinks,
              );
            }
            if (options.expectZeroPairingMints === true) {
              expect(
                state
                  .host(ref)
                  .httpRequests.filter((r) => r.pathname === "/api/auth/pairing-token"),
              ).toHaveLength(0);
            }
            return;
          }
          yield* call;
        }),
    );
  },

  rememberRelayGeneration(ref: HostRef, as: string): StoryStep {
    return doStep(`remember relayGeneration '${as}' for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const learnedRouteId = findLearnedRouteId(yield* requireEntry(state, ref));
        const generation = yield* state.registry().relayGeneration;
        onboardingStore
          .get(state)
          .rememberedRelayGenerations.set(as, { generation, learnedRouteId });
      }),
    );
  },

  expectStaleDirectPairingRejected(
    ref: HostRef,
    options: {
      readonly rememberedKey: string;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
    },
  ): StoryStep {
    return expectStep(
      `stale directPairing registration rejected for ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const saved = onboardingStore
            .get(state)
            .rememberedRelayGenerations.get(options.rememberedKey);
          if (saved === undefined)
            throw new Error(`No remembered relay generation '${options.rememberedKey}'`);
          const label = state.host(ref).descriptor.label;
          const connectionId = "bearer:stale-direct";
          const registered = yield* state.registry().register(
            new BearerConnectionRegistration({
              target: new BearerConnectionTarget({
                environmentId: ref.environmentId,
                label,
                connectionId,
              }),
              profile: new BearerConnectionProfile({
                connectionId,
                environmentId: ref.environmentId,
                label,
                httpBaseUrl: options.httpBaseUrl,
                wsBaseUrl: options.wsBaseUrl,
                pairedOver: "t3-connect",
              }),
              credential: new BearerConnectionCredential({ token: "stale-tok" }),
            }),
            { directPairing: { generation: saved.generation, routeId: saved.learnedRouteId } },
          );
          expect(registered).toBe(false);
        }),
    );
  },

  configureSsh(
    ref: HostRef,
    options: {
      readonly provision?: {
        readonly environmentId?: EnvironmentId | string;
        readonly label: string;
        readonly bearerToken: string;
        readonly wsBaseUrl?: string;
        readonly pairingToken?: string | null;
        readonly tunnelClaim?: string;
      };
      readonly prepare?: {
        readonly firstAttemptDelay?: Duration.Input;
        readonly firstAttemptBearerToken?: string;
        readonly renameHostnameAtAttempt?: { readonly attempt: number; readonly hostname: string };
      };
    },
  ): StoryStep {
    return doStep(`configure SSH handlers for ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      if (options.provision !== undefined) {
        const prov = options.provision;
        const environmentId =
          prov.environmentId === undefined ? ref.environmentId : toEnvId(prov.environmentId);
        state.platform.ssh.setProvisionHandler((target) =>
          Effect.succeed({
            environmentId,
            label: prov.label,
            bearerToken: prov.bearerToken,
            bootstrap: {
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: prov.wsBaseUrl ?? host.wsBaseUrl,
              pairingToken: prov.pairingToken ?? null,
              target,
              ...(prov.tunnelClaim === undefined ? {} : { tunnelClaim: prov.tunnelClaim }),
            },
            finishTunnelClaim: (retain) =>
              Effect.sync(() => void state.platform.ssh.tunnelClaims.push(retain)),
          }),
        );
      }
      if (options.prepare !== undefined) {
        const prep = options.prepare;
        let attempt = 0;
        state.platform.ssh.setPrepareHandler((input) =>
          Effect.gen(function* () {
            attempt += 1;
            if (attempt === 1 && prep.firstAttemptDelay !== undefined)
              yield* Effect.sleep(prep.firstAttemptDelay);
            const bearerToken =
              attempt === 1 && prep.firstAttemptBearerToken !== undefined
                ? prep.firstAttemptBearerToken
                : (input.bearerToken ?? prep.firstAttemptBearerToken ?? "ssh-token-2");
            const target =
              prep.renameHostnameAtAttempt !== undefined &&
              attempt >= prep.renameHostnameAtAttempt.attempt
                ? { ...SSH_TARGET, hostname: prep.renameHostnameAtAttempt.hostname }
                : SSH_TARGET;
            return {
              bearerToken,
              bootstrap: {
                httpBaseUrl: host.httpBaseUrl,
                wsBaseUrl: host.wsBaseUrl,
                pairingToken: null,
                target,
              },
            };
          }),
        );
      }
    });
  },

  registerSsh(options?: {
    readonly alias?: string;
    readonly expectedEnvironmentId?: EnvironmentId;
    readonly expectFailure?: boolean;
  }): StoryStep {
    return doStep(
      options?.expectFailure ? "registerSsh fails" : "register SSH environment",
      (state) =>
        Effect.gen(function* () {
          const target =
            options?.alias === undefined ? SSH_TARGET : { ...SSH_TARGET, alias: options.alias };
          const call = state.onboarding().registerSsh({
            target,
            ...(options?.expectedEnvironmentId === undefined
              ? {}
              : { expectedEnvironmentId: options.expectedEnvironmentId }),
          });
          if (options?.expectFailure === true)
            expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
          else yield* call;
        }),
    );
  },

  prepareRoute(ref: HostRef, options?: { readonly expectFailure?: boolean }): StoryStep {
    return doStep(`resolver.prepare ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const call = state.resolver().prepare(yield* requireEntry(state, ref));
        if (options?.expectFailure === true)
          expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
        else yield* call;
      }),
    );
  },

  seedStaleDpopToken(ref: HostRef): StoryStep {
    return doStep(`seed stale DPoP token for ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      state.storage.dpopTokens.set(
        ref.environmentId,
        new TokenStore.RemoteDpopAccessToken({
          environmentId: ref.environmentId,
          accountId: "account-1",
          label: host.descriptor.label,
          endpoint: {
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: host.wsBaseUrl,
            providerKind: "cloudflare_tunnel",
          },
          accessToken: "stale-dpop",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint-1",
        }),
      );
    });
  },

  expectRoutes(
    ref: HostRef,
    expected: {
      readonly pairedOverConnect?: boolean;
      readonly includes?: ReadonlyArray<ConnectionCatalogEntry["target"]["_tag"]>;
      readonly excludes?: ReadonlyArray<ConnectionCatalogEntry["target"]["_tag"]>;
      readonly serverUpdateRequiredCleared?: boolean;
    },
  ): StoryStep {
    return expectStep(`verify onboarding routes for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        if (expected.serverUpdateRequiredCleared === true) {
          expect(entry.serverUpdateRequired).toBeUndefined();
        }
        if (expected.pairedOverConnect === true) {
          const paired = allRoutes(entry).find(
            (r) =>
              Option.isSome(r.profile) &&
              r.profile.value._tag === "BearerConnectionProfile" &&
              r.profile.value.pairedOver === "t3-connect",
          );
          expect(paired).toBeDefined();
          if (
            paired !== undefined &&
            Option.isSome(paired.profile) &&
            paired.profile.value._tag === "BearerConnectionProfile"
          ) {
            expect(paired.profile.value.learned).toBeUndefined();
          }
        }
        const tags = allRoutes(entry).map((r) => r.target._tag);
        for (const tag of expected.includes ?? []) expect(tags).toContain(tag);
        for (const tag of expected.excludes ?? []) expect(tags).not.toContain(tag);
      }),
    );
  },

  expectStorage(
    ref: HostRef,
    expected: {
      readonly routeCount?: number;
      readonly credential?: {
        readonly connectionId?: string;
        readonly tag: "DpopConnectionCredential" | "BearerConnectionCredential";
      };
      readonly someCredentialTag?: "DpopConnectionCredential" | "BearerConnectionCredential";
      readonly storedBearerToken?: string;
      readonly sshProfileHostname?: string;
      readonly removedCleanly?: { readonly expectedSshDisconnects?: number };
    },
  ): StoryStep {
    return expectStep(`verify onboarding storage for ${ref.environmentId}`, (state) => {
      if (expected.routeCount !== undefined) {
        if (expected.routeCount === 0)
          expect(state.storage.targetsByEnv.has(ref.environmentId)).toBe(false);
        else
          expect(state.storage.targetsByEnv.get(ref.environmentId) ?? []).toHaveLength(
            expected.routeCount,
          );
      }
      if (expected.credential !== undefined) {
        const connectionId =
          expected.credential.connectionId ??
          `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
        expect(state.storage.credentials.get(connectionId)?._tag).toBe(expected.credential.tag);
      }
      if (expected.someCredentialTag !== undefined) {
        expect(
          Array.from(state.storage.credentials.values()).some(
            (c) => c._tag === expected.someCredentialTag,
          ),
        ).toBe(true);
      }
      if (expected.storedBearerToken !== undefined) {
        const storedCred = Array.from(state.storage.credentials.values())[0];
        expect(storedCred?._tag === "BearerConnectionCredential" && storedCred.token).toBe(
          expected.storedBearerToken,
        );
      }
      if (expected.sshProfileHostname !== undefined) {
        const profile = Array.from(state.storage.profiles.values()).find(
          (p): p is SshConnectionProfile => p._tag === "SshConnectionProfile",
        );
        expect(profile?.target.hostname).toBe(expected.sshProfileHostname);
      }
      if (expected.removedCleanly !== undefined) {
        expect(state.storage.profiles.size).toBe(0);
        expect(state.storage.credentials.size).toBe(0);
        expect(state.storage.dpopTokens.has(ref.environmentId)).toBe(false);
        if (expected.removedCleanly.expectedSshDisconnects !== undefined) {
          expect(state.platform.ssh.disconnectCalls).toHaveLength(
            expected.removedCleanly.expectedSshDisconnects,
          );
        }
      }
    });
  },

  expectSsh(expected: {
    readonly tunnelClaims?: ReadonlyArray<boolean>;
    readonly prepareOffer?: readonly [attemptIndex: number, expectedBearerToken: string];
  }): StoryStep {
    return expectStep("verify SSH platform calls", (state) => {
      if (expected.tunnelClaims !== undefined)
        expect(state.platform.ssh.tunnelClaims).toEqual(expected.tunnelClaims);
      if (expected.prepareOffer !== undefined) {
        const [attemptIndex, expectedToken] = expected.prepareOffer;
        expect(state.platform.ssh.prepareCalls[attemptIndex]?.bearerToken).toBe(expectedToken);
      }
    });
  },
};
