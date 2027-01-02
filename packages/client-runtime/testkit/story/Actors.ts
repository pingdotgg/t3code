import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { expect } from "@effect/vitest";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
  RelayConnectionRegistration,
  type ConnectionRegistration,
  type PlatformConnectionRegistration,
} from "../../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type NetworkStatus,
  type SupervisorConnectionState,
} from "../../src/connection/model.ts";
import type * as ConnectionWakeups from "../../src/connection/wakeups.ts";
import type { FakeHost, FakeHostOptions } from "../FakeHost.ts";
import {
  ClientStoryStepError,
  dropSocketsSafe,
  reconnectHost,
  type ClientStoryState,
  type HostRef,
  type StoryStep,
} from "./Runner.ts";

const isStoryStepError = Schema.is(ClientStoryStepError);

const wrapStepEffect = <E, R extends Scope.Scope = never>(
  effect: Effect.Effect<void, E, R>,
): Effect.Effect<void, ClientStoryStepError, Scope.Scope> =>
  effect.pipe(
    Effect.mapError((cause) =>
      isStoryStepError(cause)
        ? cause
        : new ClientStoryStepError({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
    ),
  );

export const doStep = <E = never, R extends Scope.Scope = never>(
  label: string,
  fn: (state: ClientStoryState) => Effect.Effect<void, E, R> | void,
): StoryStep => ({
  label,
  run: (state) => {
    const result = fn(state);
    return Effect.isEffect(result) ? wrapStepEffect(result) : Effect.void;
  },
});

export const expectStep = <E = never, R extends Scope.Scope = never>(
  label: string,
  fn: (state: ClientStoryState) => Effect.Effect<void, E, R> | void,
): StoryStep => ({
  label: `expect: ${label}`,
  run: (state) => {
    const result = fn(state);
    return Effect.isEffect(result) ? wrapStepEffect(result) : Effect.void;
  },
});

export const Host = {
  define(environmentId: string, options: Omit<FakeHostOptions, "environmentId">): HostRef {
    const id = EnvironmentId.make(environmentId);
    return {
      _tag: "HostRef",
      environmentId: id,
      options: { ...options, environmentId: id },
    };
  },

  add(ref: HostRef): StoryStep {
    return doStep(`add host ${ref.environmentId}`, (state) =>
      state.registerHost(ref).pipe(Effect.asVoid),
    );
  },

  configure(ref: HostRef, label: string, fn: (host: FakeHost) => void): StoryStep {
    return doStep(`host ${ref.environmentId}: ${label}`, (state) => {
      fn(state.host(ref));
    });
  },

  pushConfig(ref: HostRef, event: ServerConfigStreamEvent, label?: string): StoryStep {
    return doStep(`host ${ref.environmentId} pushes ${label ?? event.type}`, (state) => {
      state.host(ref).pushServerConfig(event);
    });
  },

  dropSockets(
    ref: HostRef,
    options?: { readonly origin?: string; readonly code?: number; readonly reason?: string },
  ): StoryStep {
    return doStep(
      `host ${ref.environmentId} drops sockets${options?.origin ? ` on ${options.origin}` : ""}`,
      (state) => dropSocketsSafe(state.host(ref), options),
    );
  },

  setSilent(ref: HostRef, silent: boolean, origin?: string): StoryStep {
    return doStep(
      `host ${ref.environmentId} ${silent ? "goes silent" : "recovers"}${origin ? ` on ${origin}` : ""}`,
      (state) => {
        const behavior = state.host(ref).endpointBehavior(origin);
        behavior.httpSilent = silent;
        behavior.socketSilent = silent;
      },
    );
  },

  setSocketSilent(ref: HostRef, silent: boolean, origin?: string): StoryStep {
    return doStep(
      `host ${ref.environmentId} socket ${silent ? "stalls silently" : "resumes"}${origin ? ` on ${origin}` : ""}`,
      (state) => {
        state.host(ref).endpointBehavior(origin).socketSilent = silent;
      },
    );
  },

  setHttpSilent(ref: HostRef, silent: boolean, origin?: string): StoryStep {
    return doStep(
      `host ${ref.environmentId} HTTP ${silent ? "stalls silently" : "resumes"}${origin ? ` on ${origin}` : ""}`,
      (state) => {
        state.host(ref).endpointBehavior(origin).httpSilent = silent;
      },
    );
  },

  setDescriptorDelay(ref: HostRef, delay: Duration.Input): StoryStep {
    return doStep(`host ${ref.environmentId} descriptor delay -> ${String(delay)}`, (state) => {
      const host = state.host(ref);
      host.setHttpHandler("/.well-known/t3/environment", () =>
        Effect.sleep(delay).pipe(Effect.map(() => Response.json(host.descriptor))),
      );
    });
  },

  setProbeBehavior(
    ref: HostRef,
    behavior:
      | { readonly mode: "ok"; readonly delay?: Duration.Input }
      | { readonly mode: "silent" }
      | { readonly mode: "fail"; readonly message?: string },
  ): StoryStep {
    return doStep(`host ${ref.environmentId} probe -> ${behavior.mode}`, (state) => {
      state.host(ref).setProbeBehavior(behavior);
    });
  },
};

export const Relay = {
  linkHost(
    ref: HostRef,
    options?: {
      readonly httpBaseUrl?: string;
      readonly wsBaseUrl?: string;
      readonly status?: "online" | "offline";
      readonly checkedAt?: string;
      readonly descriptor?: ExecutionEnvironmentDescriptor;
    },
  ): StoryStep {
    return doStep(`relay links ${ref.environmentId}`, (state) => {
      state.relay.linkHost(state.host(ref), options);
    });
  },

  setStatus(
    ref: HostRef,
    update: {
      readonly status?: "online" | "offline";
      readonly checkedAt?: string;
      readonly descriptor?: ExecutionEnvironmentDescriptor;
    },
  ): StoryStep {
    return doStep(`relay status ${ref.environmentId} -> ${update.status ?? "updated"}`, (state) => {
      const record = state.relay.environments.get(ref.environmentId);
      if (record === undefined) {
        throw new Error(`Relay has no linked host '${ref.environmentId}'`);
      }
      if (update.status !== undefined) record.status = update.status;
      if (update.checkedAt !== undefined) record.checkedAt = update.checkedAt;
      if (update.descriptor !== undefined) record.descriptor = update.descriptor;
    });
  },

  signIn(accountId: string, clerkToken?: string): StoryStep {
    return doStep(`cloud sign in as ${accountId}`, (state) => {
      state.platform.signInCloud(accountId, clerkToken);
    });
  },

  signOut(): StoryStep {
    return doStep("cloud sign out", (state) =>
      Effect.gen(function* () {
        state.platform.signOutCloud();
        yield* state.registry().removeRelayEnvironments();
      }),
    );
  },

  refreshDiscovery(): StoryStep {
    return doStep("refresh relay discovery", (state) => state.discovery().refresh);
  },
};

export const Network = {
  setStatus(status: NetworkStatus): StoryStep {
    return doStep(`network -> ${status}`, (state) => state.platform.setNetworkStatus(status));
  },

  crashConnectivityStream(): StoryStep {
    return doStep("crash connectivity stream", (state) => state.platform.crashConnectivityStream());
  },

  wakeup(wakeup: ConnectionWakeups.ConnectionWakeup): StoryStep {
    return doStep(`wakeup: ${wakeup}`, (state) => state.platform.emitWakeup(wakeup));
  },
};

export const Client = {
  setPlatformPrimary(ref: HostRef, options?: { readonly bearerToken?: string }): StoryStep {
    return doStep(`platform publishes primary ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        if (options?.bearerToken !== undefined) {
          state.platform.setPrimaryBearerToken(options.bearerToken);
        }
        const registration: PlatformConnectionRegistration = new PrimaryConnectionRegistration({
          target: new PrimaryConnectionTarget({
            environmentId: host.environmentId,
            label: host.descriptor.label,
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: host.wsBaseUrl,
          }),
        });
        yield* state.platform.setPlatformRegistrations([registration]);
      }),
    );
  },

  register(label: string, registration: ConnectionRegistration): StoryStep {
    return doStep(`register ${label}`, (state) => state.registry().register(registration));
  },

  registerBearer(
    ref: HostRef,
    options?: {
      readonly connectionId?: string;
      readonly httpBaseUrl?: string;
      readonly wsBaseUrl?: string;
      readonly bearerToken?: string;
      readonly label?: string;
    },
  ): StoryStep {
    return doStep(`register bearer ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        const httpBaseUrl = options?.httpBaseUrl ?? host.httpBaseUrl;
        const wsBaseUrl =
          options?.wsBaseUrl ??
          `${new URL(httpBaseUrl).protocol === "https:" ? "wss:" : "ws:"}//${new URL(httpBaseUrl).host}`;
        const connectionId =
          options?.connectionId ?? `bearer:${host.environmentId}:${new URL(httpBaseUrl).origin}`;
        const label = options?.label ?? host.descriptor.label;
        yield* state.registry().register(
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({
              environmentId: host.environmentId,
              label,
              connectionId,
            }),
            profile: new BearerConnectionProfile({
              connectionId,
              environmentId: host.environmentId,
              label,
              httpBaseUrl,
              wsBaseUrl,
            }),
            credential: new BearerConnectionCredential({
              token: options?.bearerToken ?? "bearer-token-1",
            }),
          }),
        );
      }),
    );
  },

  registerRelay(ref: HostRef, options?: { readonly label?: string }): StoryStep {
    return doStep(`register relay ${ref.environmentId}`, (state) =>
      state.registry().register(
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({
            environmentId: ref.environmentId,
            label: options?.label ?? state.host(ref).descriptor.label,
          }),
        }),
      ),
    );
  },

  pair(
    ref: HostRef,
    options?: {
      readonly host?: string;
      readonly pairingUrl?: string;
      readonly pairingCode?: string;
      readonly expectedEnvironmentId?: EnvironmentId;
    },
  ): StoryStep {
    return doStep(`pair with ${ref.environmentId}`, (state) =>
      state
        .onboarding()
        .registerPairing({
          ...(options?.pairingUrl !== undefined
            ? { pairingUrl: options.pairingUrl }
            : {
                host: options?.host ?? state.host(ref).httpBaseUrl,
                pairingCode: options?.pairingCode ?? "pairing-code-1",
              }),
          ...(options?.expectedEnvironmentId === undefined
            ? {}
            : { expectedEnvironmentId: options.expectedEnvironmentId }),
        })
        .pipe(Effect.asVoid),
    );
  },

  setEnabled(ref: HostRef, enabled: boolean): StoryStep {
    return doStep(`${enabled ? "enable" : "disable"} ${ref.environmentId}`, (state) =>
      state.registry().setEnabled(ref.environmentId, enabled),
    );
  },

  remove(ref: HostRef): StoryStep {
    return doStep(`remove ${ref.environmentId}`, (state) =>
      state.registry().remove(ref.environmentId),
    );
  },

  retryNow(ref: HostRef): StoryStep {
    return doStep(`retryNow ${ref.environmentId}`, (state) =>
      state.registry().retryNow(ref.environmentId),
    );
  },

  reconnect(
    ref: HostRef,
    options?: { readonly minGeneration?: number; readonly code?: number },
  ): StoryStep {
    return doStep(`reconnect ${ref.environmentId}`, (state) => reconnectHost(state, ref, options));
  },

  restart(): StoryStep {
    return doStep("restart client runtime against persisted storage", (state) => state.restart());
  },

  awaitConnected(ref: HostRef, options?: { readonly minGeneration?: number }): StoryStep {
    return doStep(
      `await ${ref.environmentId} connected${options?.minGeneration ? ` (gen >= ${options.minGeneration})` : ""}`,
      (state) =>
        state
          .awaitState(
            ref.environmentId,
            (s) =>
              s.phase === "connected" &&
              (options?.minGeneration === undefined || s.generation >= options.minGeneration),
            "connected",
          )
          .pipe(Effect.asVoid),
    );
  },

  awaitPhase(
    ref: HostRef,
    phase: SupervisorConnectionState["phase"],
    predicate?: (state: SupervisorConnectionState) => boolean,
  ): StoryStep {
    return doStep(`await ${ref.environmentId} phase=${phase}`, (state) =>
      state
        .awaitState(
          ref.environmentId,
          (s) => s.phase === phase && (predicate === undefined || predicate(s)),
          phase,
        )
        .pipe(Effect.asVoid),
    );
  },

  expectConnected(ref: HostRef, options?: { readonly generation?: number }): StoryStep {
    return expectStep(`${ref.environmentId} is connected`, (state) =>
      Effect.gen(function* () {
        const current = yield* state.currentState(ref.environmentId);
        expect(current?.phase).toBe("connected");
        if (options?.generation !== undefined) {
          expect(current?.generation).toBe(options.generation);
        }
      }),
    );
  },

  expectPhase(ref: HostRef, phase: SupervisorConnectionState["phase"]): StoryStep {
    return expectStep(`${ref.environmentId} phase is ${phase}`, (state) =>
      Effect.gen(function* () {
        const current = yield* state.currentState(ref.environmentId);
        expect(current?.phase).toBe(phase);
      }),
    );
  },
};
