import { EnvironmentId, type DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as TokenStore from "../../src/authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  SshConnectionProfile,
  type ConnectionCatalogEntry,
} from "../../src/connection/catalog.ts";
import { BearerConnectionTarget, ConnectionBlockedError } from "../../src/connection/model.ts";
import { prepareBearerConnectionUpdate } from "../../src/connection/onboarding.ts";
import {
  PullRequestRoutingPermissions,
  type PullRequestRoutingPermission,
} from "../../src/connection/pullRequestRoutingPermissions.ts";
import type { FakeHost } from "../FakeHost.ts";
import { doStep, expectStep } from "./Actors.ts";
import type { ClientStoryState, HostRef, StoryStep } from "./Runner.ts";

const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: 22,
};

interface OnboardingStoryContext {
  readonly pairingTokenMintBaselines: Map<EnvironmentId, number>;
  readonly rememberedRelayGenerations: Map<
    string,
    { readonly generation: number; readonly learnedRouteId: string }
  >;
}

const storyOnboardingContexts = new WeakMap<ClientStoryState, OnboardingStoryContext>();

const getOnboardingContext = (state: ClientStoryState): OnboardingStoryContext => {
  let ctx = storyOnboardingContexts.get(state);
  if (ctx === undefined) {
    ctx = {
      pairingTokenMintBaselines: new Map(),
      rememberedRelayGenerations: new Map(),
    };
    storyOnboardingContexts.set(state, ctx);
  }
  return ctx;
};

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
  const entries = yield* SubscriptionRef.get(state.registry().entries);
  const entry = entries.get(ref.environmentId);
  if (entry === undefined) {
    throw new Error(`Environment '${ref.environmentId}' is not registered`);
  }
  return entry;
});

const pairingTokenMintCount = (state: ClientStoryState, ref: HostRef): number =>
  state.host(ref).httpRequests.filter((r) => r.pathname === "/api/auth/pairing-token").length;

export const Onboarding = {
  SSH_TARGET,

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
      if (expected.omitScope === true) {
        expect(form.has("scope")).toBe(false);
      }
      if (expected.clientLabel !== undefined) {
        expect(form.get("client_label")).toBe(expected.clientLabel);
      }
      if (expected.clientDeviceType !== undefined) {
        expect(form.get("client_device_type")).toBe(expected.clientDeviceType);
      }
      if (expected.clientOs !== undefined) {
        expect(form.get("client_os")).toBe(expected.clientOs);
      }
    });
  },

  expectCredential(
    ref: HostRef,
    expected: {
      readonly connectionId?: string;
      readonly tag: "DpopConnectionCredential" | "BearerConnectionCredential";
    },
  ): StoryStep {
    return expectStep(`stored ${expected.tag} for ${ref.environmentId}`, (state) => {
      const connectionId =
        expected.connectionId ?? `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;
      expect(state.storage.credentials.get(connectionId)?._tag).toBe(expected.tag);
    });
  },

  expectSomeCredentialTag(
    tag: "DpopConnectionCredential" | "BearerConnectionCredential",
  ): StoryStep {
    return expectStep(`storage contains a ${tag}`, (state) => {
      const creds = Array.from(state.storage.credentials.values());
      expect(creds.some((c) => c._tag === tag)).toBe(true);
    });
  },

  expectPairBlocked(
    ref: HostRef,
    options: {
      readonly host?: string;
      readonly pairingCode: string;
      readonly expectedEnvironmentId?: EnvironmentId;
      readonly reason: ConnectionBlockedError["reason"];
      readonly traceId?: string;
      readonly expectZeroTokenExchanges?: boolean;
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
        if (Exit.isFailure(exit)) {
          const reason = exit.cause.reasons[0];
          expect(reason?._tag).toBe("Fail");
          if (reason?._tag === "Fail") {
            expect(reason.error._tag).toBe("ConnectionBlockedError");
            if (reason.error._tag === "ConnectionBlockedError") {
              expect(reason.error.reason).toBe(options.reason);
              if (options.traceId !== undefined) {
                expect(reason.error.traceId).toBe(options.traceId);
              }
            }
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

  impersonate(ref: HostRef, environmentId: EnvironmentId | string): StoryStep {
    return doStep(`host ${ref.environmentId} impersonates ${environmentId}`, (state) => {
      const host = state.host(ref);
      host.descriptor = {
        ...host.descriptor,
        environmentId:
          typeof environmentId === "string" ? EnvironmentId.make(environmentId) : environmentId,
      };
    });
  },

  impersonateOrigin(
    ref: HostRef,
    origin: string,
    environmentId: EnvironmentId | string,
  ): StoryStep {
    return doStep(`origin ${origin} impersonates ${environmentId}`, (state) => {
      const host = state.host(ref);
      host.endpointBehavior(origin).descriptorOverride = {
        ...host.descriptor,
        environmentId:
          typeof environmentId === "string" ? EnvironmentId.make(environmentId) : environmentId,
      };
    });
  },

  restoreOriginIdentity(ref: HostRef, origin: string): StoryStep {
    return doStep(`restore origin ${origin} identity`, (state) => {
      state.host(ref).endpointBehavior(origin).descriptorOverride = null;
    });
  },

  setTokenExchangeBehavior(
    ref: HostRef,
    behavior: Parameters<FakeHost["setTokenExchangeBehavior"]>[0],
  ): StoryStep {
    return doStep(`configure /oauth/token behavior on ${ref.environmentId}`, (state) => {
      state.host(ref).setTokenExchangeBehavior(behavior);
    });
  },

  expectRouteCount(ref: HostRef, count: number): StoryStep {
    return expectStep(`${ref.environmentId} has ${count} persisted route(s)`, (state) => {
      if (count === 0) {
        expect(state.storage.targetsByEnv.has(ref.environmentId)).toBe(false);
      } else {
        expect(state.storage.targetsByEnv.get(ref.environmentId) ?? []).toHaveLength(count);
      }
    });
  },

  expectDisabled(ref: HostRef, disabled: boolean): StoryStep {
    return expectStep(`${ref.environmentId} disabled=${String(disabled)}`, (state) => {
      expect(state.storage.disabledEnvs.has(ref.environmentId)).toBe(disabled);
    });
  },

  markUnsupported(
    ref: HostRef,
    options: { readonly detail: string; readonly serverUpdateRequired?: boolean },
  ): StoryStep {
    return doStep(`mark ${ref.environmentId} unsupported`, (state) =>
      state.registry().setCompatibility(
        ref.environmentId,
        new ConnectionBlockedError({
          reason: "unsupported",
          detail: options.detail,
          ...(options.serverUpdateRequired === undefined
            ? {}
            : { serverUpdateRequired: options.serverUpdateRequired }),
        }),
      ),
    );
  },

  expectEntry(
    ref: HostRef,
    expected: {
      readonly enabled?: boolean;
      readonly targetTag?: ConnectionCatalogEntry["target"]["_tag"];
      readonly noAlternateRoutes?: boolean;
      readonly unsupportedReasonCleared?: boolean;
      readonly serverUpdateRequiredCleared?: boolean;
    },
  ): StoryStep {
    return expectStep(`verify registry entry for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        if (expected.enabled !== undefined) {
          expect(entry.enabled).toBe(expected.enabled);
        }
        if (expected.targetTag !== undefined) {
          expect(entry.target._tag).toBe(expected.targetTag);
        }
        if (expected.noAlternateRoutes === true) {
          expect(entry.alternateRoutes).toBeUndefined();
        }
        if (expected.unsupportedReasonCleared === true) {
          expect(entry.unsupportedReason).toBeUndefined();
        }
        if (expected.serverUpdateRequiredCleared === true) {
          expect(entry.serverUpdateRequired).toBeUndefined();
        }
      }),
    );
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
        if (cred === undefined) {
          throw new Error(`No credential found for '${connectionId}'`);
        }
        const updated = yield* prepareBearerConnectionUpdate({
          input: {
            environmentId: ref.environmentId,
            httpBaseUrl: options.httpBaseUrl,
          },
          entry: Option.some(entry),
          credential: Option.some(cred),
        });
        expect(updated.profile.httpBaseUrl).toBe(options.expectedHttpBaseUrl);
        expect(updated.profile.wsBaseUrl).toBe(options.expectedWsBaseUrl);
        expect(updated.target.environmentId).toBe(ref.environmentId);
      }),
    );
  },

  advertiseDirectEndpoint(
    ref: HostRef,
    httpBaseUrl: string,
    kind: "lan" | "tailnet" = "lan",
  ): StoryStep {
    return doStep(`host ${ref.environmentId} advertises direct endpoint ${httpBaseUrl}`, (state) =>
      Effect.gen(function* () {
        state.host(ref).pushServerConfig({
          version: 1,
          type: "discoveryUpdated",
          payload: { directEndpoints: [{ httpBaseUrl, kind }] },
        });
        for (let i = 0; i < 12; i += 1) {
          yield* Effect.yieldNow;
        }
      }),
    );
  },

  pairDirectly(ref: HostRef): StoryStep {
    return doStep(`pairDirectly on learned route for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const routeId = findLearnedRouteId(entry);
        yield* state.onboarding().pairDirectly({
          environmentId: ref.environmentId,
          routeId,
        });
      }),
    );
  },

  expectPairDirectlyFails(
    ref: HostRef,
    options?: { readonly expectRevokedPairingLinks?: ReadonlyArray<string> },
  ): StoryStep {
    return expectStep(`pairDirectly fails on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const routeId = findLearnedRouteId(entry);
        const exit = yield* Effect.exit(
          state.onboarding().pairDirectly({
            environmentId: ref.environmentId,
            routeId,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (options?.expectRevokedPairingLinks !== undefined) {
          expect(state.host(ref).revokedPairingLinks).toEqual(options.expectRevokedPairingLinks);
        }
      }),
    );
  },

  expectPairedOverConnect(ref: HostRef): StoryStep {
    return expectStep(`${ref.environmentId} has route pairedOver=t3-connect`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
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
      }),
    );
  },

  rememberPairingTokenMints(ref: HostRef): StoryStep {
    return doStep(`remember pairing-token mint count for ${ref.environmentId}`, (state) => {
      getOnboardingContext(state).pairingTokenMintBaselines.set(
        ref.environmentId,
        pairingTokenMintCount(state, ref),
      );
    });
  },

  expectPairingTokenMintsDelta(ref: HostRef, delta: number): StoryStep {
    return expectStep(`${ref.environmentId} minted ${delta} pairing token(s)`, (state) => {
      const baseline =
        getOnboardingContext(state).pairingTokenMintBaselines.get(ref.environmentId) ?? 0;
      expect(pairingTokenMintCount(state, ref) - baseline).toBe(delta);
    });
  },

  setSessionKeyPairingCapability(
    ref: HostRef,
    enabled: boolean,
    options?: { readonly reconnectAndAwaitPrepared?: boolean },
  ): StoryStep {
    return doStep(
      `set capabilities.sessionKeyPairing=${String(enabled)} on ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const host = state.host(ref);
          host.descriptor = {
            ...host.descriptor,
            capabilities: {
              ...host.descriptor.capabilities,
              sessionKeyPairing: enabled,
            },
          };
          if (options?.reconnectAndAwaitPrepared !== true) return;
          const socketsBeforeDrop = host.sockets.length;
          host.dropSockets();
          for (let i = 0; i < 6; i += 1) {
            yield* Effect.yieldNow;
            yield* TestClock.adjust("1 second");
            const prep = yield* state.currentPrepared(ref.environmentId);
            if (
              host.sockets.length > socketsBeforeDrop &&
              prep?.descriptor?.capabilities.sessionKeyPairing === enabled
            ) {
              break;
            }
          }
          expect(
            (yield* state.currentPrepared(ref.environmentId))?.descriptor?.capabilities
              .sessionKeyPairing,
          ).toBe(enabled);
        }),
    );
  },

  rememberRelayGeneration(ref: HostRef, as: string): StoryStep {
    return doStep(`remember relayGeneration '${as}' for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const learnedRouteId = findLearnedRouteId(entry);
        const generation = yield* state.registry().relayGeneration;
        getOnboardingContext(state).rememberedRelayGenerations.set(as, {
          generation,
          learnedRouteId,
        });
      }),
    );
  },

  removeRelayEnvironments(): StoryStep {
    return doStep("remove relay environments on sign-out", (state) =>
      state.registry().removeRelayEnvironments(),
    );
  },

  expectAbsent(ref: HostRef): StoryStep {
    return expectStep(`${ref.environmentId} is absent from registry`, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        expect(entries.has(ref.environmentId)).toBe(false);
      }),
    );
  },

  expectRouteTags(
    ref: HostRef,
    expected: {
      readonly includes?: ReadonlyArray<ConnectionCatalogEntry["target"]["_tag"]>;
      readonly excludes?: ReadonlyArray<ConnectionCatalogEntry["target"]["_tag"]>;
    },
  ): StoryStep {
    return expectStep(`verify route tags on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const tags = allRoutes(entry).map((r) => r.target._tag);
        for (const tag of expected.includes ?? []) {
          expect(tags).toContain(tag);
        }
        for (const tag of expected.excludes ?? []) {
          expect(tags).not.toContain(tag);
        }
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
          const saved = getOnboardingContext(state).rememberedRelayGenerations.get(
            options.rememberedKey,
          );
          if (saved === undefined) {
            throw new Error(`No remembered relay generation '${options.rememberedKey}'`);
          }
          const registered = yield* state.registry().register(
            new BearerConnectionRegistration({
              target: new BearerConnectionTarget({
                environmentId: ref.environmentId,
                label: state.host(ref).descriptor.label,
                connectionId: "bearer:stale-direct",
              }),
              profile: new BearerConnectionProfile({
                connectionId: "bearer:stale-direct",
                environmentId: ref.environmentId,
                label: state.host(ref).descriptor.label,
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

  configureSshProvision(
    ref: HostRef,
    options: {
      readonly environmentId?: EnvironmentId | string;
      readonly label: string;
      readonly bearerToken: string;
      readonly wsBaseUrl?: string;
      readonly pairingToken?: string | null;
      readonly tunnelClaim?: string;
    },
  ): StoryStep {
    return doStep(`configure SSH provision for ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      const envId =
        options.environmentId === undefined
          ? ref.environmentId
          : typeof options.environmentId === "string"
            ? EnvironmentId.make(options.environmentId)
            : options.environmentId;
      state.platform.ssh.setProvisionHandler((target) =>
        Effect.succeed({
          environmentId: envId,
          label: options.label,
          bearerToken: options.bearerToken,
          bootstrap: {
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: options.wsBaseUrl ?? host.wsBaseUrl,
            pairingToken: options.pairingToken ?? null,
            target,
            ...(options.tunnelClaim === undefined ? {} : { tunnelClaim: options.tunnelClaim }),
          },
          finishTunnelClaim: (retain) =>
            Effect.sync(() => {
              state.platform.ssh.tunnelClaims.push(retain);
            }),
        }),
      );
    });
  },

  configureSshPrepare(
    ref: HostRef,
    options: {
      readonly firstAttemptDelay?: Duration.Input;
      readonly firstAttemptBearerToken?: string;
      readonly renameHostnameAtAttempt?: { readonly attempt: number; readonly hostname: string };
    },
  ): StoryStep {
    return doStep(`configure SSH prepare for ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      let prepareAttempt = 0;
      state.platform.ssh.setPrepareHandler((input) =>
        Effect.gen(function* () {
          prepareAttempt += 1;
          if (prepareAttempt === 1 && options.firstAttemptDelay !== undefined) {
            yield* Effect.sleep(options.firstAttemptDelay);
          }
          const nextToken =
            prepareAttempt === 1 && options.firstAttemptBearerToken !== undefined
              ? options.firstAttemptBearerToken
              : (input.bearerToken ?? options.firstAttemptBearerToken ?? "ssh-token-2");
          const nextTarget =
            options.renameHostnameAtAttempt !== undefined &&
            prepareAttempt >= options.renameHostnameAtAttempt.attempt
              ? { ...SSH_TARGET, hostname: options.renameHostnameAtAttempt.hostname }
              : SSH_TARGET;
          return {
            bearerToken: nextToken,
            bootstrap: {
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
              pairingToken: null,
              target: nextTarget,
            },
          };
        }),
      );
    });
  },

  registerSsh(options?: {
    readonly target?: DesktopSshEnvironmentTarget;
    readonly alias?: string;
    readonly expectedEnvironmentId?: EnvironmentId;
  }): StoryStep {
    return doStep("register SSH environment", (state) => {
      const baseTarget = options?.target ?? SSH_TARGET;
      const target =
        options?.alias === undefined ? baseTarget : { ...baseTarget, alias: options.alias };
      return state
        .onboarding()
        .registerSsh({
          target,
          ...(options?.expectedEnvironmentId === undefined
            ? {}
            : { expectedEnvironmentId: options.expectedEnvironmentId }),
        })
        .pipe(Effect.asVoid);
    });
  },

  expectRegisterSshFails(options?: {
    readonly target?: DesktopSshEnvironmentTarget;
    readonly alias?: string;
    readonly expectedEnvironmentId?: EnvironmentId;
  }): StoryStep {
    return expectStep("registerSsh fails", (state) =>
      Effect.gen(function* () {
        const baseTarget = options?.target ?? SSH_TARGET;
        const target =
          options?.alias === undefined ? baseTarget : { ...baseTarget, alias: options.alias };
        const exit = yield* Effect.exit(
          state.onboarding().registerSsh({
            target,
            ...(options?.expectedEnvironmentId === undefined
              ? {}
              : { expectedEnvironmentId: options.expectedEnvironmentId }),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    );
  },

  resetSshTunnelClaims(): StoryStep {
    return doStep("reset recorded SSH tunnel claims", (state) => {
      state.platform.ssh.tunnelClaims.length = 0;
    });
  },

  expectSshTunnelClaims(expected: ReadonlyArray<boolean>): StoryStep {
    return expectStep(`SSH tunnel claims equal [${expected.join(", ")}]`, (state) => {
      expect(state.platform.ssh.tunnelClaims).toEqual(expected);
    });
  },

  expectSshPrepareOffer(attemptIndex: number, expectedBearerToken: string): StoryStep {
    return expectStep(
      `SSH prepare call #${attemptIndex} offered ${expectedBearerToken}`,
      (state) => {
        expect(state.platform.ssh.prepareCalls[attemptIndex]?.bearerToken).toBe(
          expectedBearerToken,
        );
      },
    );
  },

  expectStoredBearerToken(expectedToken: string): StoryStep {
    return expectStep(`stored bearer credential equals ${expectedToken}`, (state) => {
      const storedCred = Array.from(state.storage.credentials.values())[0];
      expect(storedCred?._tag === "BearerConnectionCredential" && storedCred.token).toBe(
        expectedToken,
      );
    });
  },

  setPrRoutingPermission(ref: HostRef, permission: PullRequestRoutingPermission): StoryStep {
    return doStep(`set PR routing permission on ${ref.environmentId} -> ${permission}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const prPerms = yield* PullRequestRoutingPermissions.pipe(
          Effect.provide(state.runtimeContext()),
        );
        yield* prPerms.set(entry, permission);
      }),
    );
  },

  expectPrRoutingPermission(ref: HostRef, expected: PullRequestRoutingPermission): StoryStep {
    return expectStep(`PR routing permission on ${ref.environmentId} is ${expected}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const prPerms = yield* PullRequestRoutingPermissions.pipe(
          Effect.provide(state.runtimeContext()),
        );
        expect(yield* prPerms.get(entry)).toBe(expected);
      }),
    );
  },

  failPrPermissionWrites(detail: string): StoryStep {
    return doStep(`fail PR permission writes (${detail})`, (state) => {
      state.storage.beforePrPermissionWrite = () =>
        Effect.fail(new ConnectionBlockedError({ reason: "configuration", detail }));
    });
  },

  allowPrPermissionWrites(): StoryStep {
    return doStep("allow PR permission writes", (state) => {
      state.storage.beforePrPermissionWrite = undefined;
    });
  },

  prepareRoute(ref: HostRef): StoryStep {
    return doStep(`resolver.prepare ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        yield* state.resolver().prepare(entry);
      }),
    );
  },

  expectPrepareRouteFails(ref: HostRef): StoryStep {
    return expectStep(`resolver.prepare fails for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, ref);
        const exit = yield* Effect.exit(state.resolver().prepare(entry));
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    );
  },

  expectSshProfileHostname(expectedHostname: string): StoryStep {
    return expectStep(`SSH profile hostname is ${expectedHostname}`, (state) => {
      const profile = Array.from(state.storage.profiles.values()).find(
        (p): p is SshConnectionProfile => p._tag === "SshConnectionProfile",
      );
      expect(profile?.target.hostname).toBe(expectedHostname);
    });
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

  expectRemovedCleanly(
    ref: HostRef,
    options?: { readonly expectedSshDisconnects?: number },
  ): StoryStep {
    return expectStep(`${ref.environmentId} cleaned up on removal`, (state) => {
      expect(state.storage.profiles.size).toBe(0);
      expect(state.storage.credentials.size).toBe(0);
      expect(state.storage.dpopTokens.has(ref.environmentId)).toBe(false);
      if (options?.expectedSshDisconnects !== undefined) {
        expect(state.platform.ssh.disconnectCalls).toHaveLength(options.expectedSshDisconnects);
      }
    });
  },
};
