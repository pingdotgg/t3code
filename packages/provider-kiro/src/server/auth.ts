import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type { ProviderCredentials } from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const AUTH_TIMEOUT_MS = 300_000;
const DEVICE_CODE_METHOD_ID = "kiro-device-code";
const API_KEY_METHOD_ID = "kiro-api-key";
const KIRO_API_KEY_FIELD = "KIRO_API_KEY";

const KIRO_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: DEVICE_CODE_METHOD_ID,
    name: "Kiro account (Device code)",
    description: "Sign in with RFC 8628 device authorization via kiro-cli login --use-device-flow.",
    type: "agent",
  },
  {
    id: API_KEY_METHOD_ID,
    name: "Kiro API key",
    description: "Authenticate using KIRO_API_KEY.",
    type: "credentials",
  },
];

const StoredKiroCredentials = Schema.fromJsonString(
  Schema.Struct({
    kiroApiKey: Schema.String,
  }),
);
type StoredKiroCredentials = typeof StoredKiroCredentials.Type;
const decodeStoredCredentials = Schema.decodeUnknownOption(StoredKiroCredentials);
const encodeStoredCredentials = Schema.encodeSync(StoredKiroCredentials);

export const loadStoredKiroCredentials = (
  credentials: ProviderCredentials,
): Effect.Effect<StoredKiroCredentials | null> =>
  credentials.get.pipe(
    Effect.map((raw) => {
      if (Option.isNone(raw)) return null;
      const decoded = decodeStoredCredentials(new TextDecoder().decode(raw.value));
      return Option.isSome(decoded) ? decoded.value : null;
    }),
    Effect.catchCause(() => Effect.succeed(null)),
  );

const isSetupError = Schema.is(ProviderSetupError);

interface AuthSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: ProviderAuthState;
}

interface AuthFlow {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly methodId: string;
  readonly interactionId: string;
  readonly expiresAtMillis: number;
  readonly stopSessions?: Effect.Effect<void, ProviderSetupError>;
  fiber?: Fiber.Fiber<void>;
}

export interface KiroAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly readProcessEnv: Effect.Effect<NodeJS.ProcessEnv>;
  readonly hasConfiguredApiKey?: Effect.Effect<boolean>;
  readonly credentials: ProviderCredentials;
  readonly credentialBinding?: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly onCredentialsChanged: (stored: StoredKiroCredentials | null) => Effect.Effect<void>;
  readonly onAuthenticated: Effect.Effect<void>;
  readonly onNativeAuthenticated?: Effect.Effect<void>;
  readonly onSignedOut: Effect.Effect<void>;
}

export interface KiroAuth {
  readonly controller: ProviderAuthController;
  readonly loadStoredCredentials: Effect.Effect<StoredKiroCredentials | null>;
}

function visibleSnapshot(snapshot: AuthSnapshot, ownerSessionId: string): ProviderAuthState {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === ownerSessionId) {
    return snapshot.state;
  }
  const busy =
    snapshot.state.phase === "starting" ||
    snapshot.state.phase === "waiting" ||
    snapshot.state.phase === "verifying";
  return {
    ...snapshot.state,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    ...(busy ? { message: "Sign-in is in progress in another client." } : {}),
  };
}

/** Extracts the RFC 8628 verification URL and user code from `kiro-cli login --use-device-flow`. */
function parseKiroDeviceFlowOutput(
  output: string,
): { readonly url: string; readonly userCode: string } | null {
  const urlMatch = output.match(/https:\/\/[^\s"'<>)]+/iu);
  if (!urlMatch) return null;
  const codeMatch =
    output.match(/(?:code|enter(?:\s+the)?\s+code)\s*[:=]\s*([A-Z0-9]{4}-[A-Z0-9]{4,})/iu) ??
    output.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/u);
  if (!codeMatch?.[1]) return null;
  return { url: urlMatch[0], userCode: codeMatch[1] };
}

function isAlreadySignedOutOutput(output: string): boolean {
  return /\b(?:not\s+(?:currently\s+)?(?:logged|signed)\s+in|not\s+authenticated|unauthenticated|no\s+(?:active\s+)?(?:session|account|login|credentials?)|already\s+(?:logged|signed)\s+out)\b/iu.test(
    output,
  );
}

export const makeKiroAuth = Effect.fn("makeKiroAuth")(function* (options: KiroAuthOptions) {
  const scope = yield* Scope.Scope;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lock = yield* Semaphore.make(1);
  const closed = yield* Deferred.make<void>();

  const baseState: ProviderAuthState = {
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    methods: KIRO_AUTH_METHODS,
    interaction: null,
    credentialOwner: "provider",
  };

  const snapshot = yield* SubscriptionRef.make<AuthSnapshot>({
    ownerSessionId: null,
    state: baseState,
  });

  let activeFlow: AuthFlow | undefined;
  let operation: "idle" | "auth" | "logout" | "closed" = "idle";

  const setupError = (op: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation: op, detail });

  const publish = (ownerSessionId: string | null, state: ProviderAuthState) =>
    SubscriptionRef.set(snapshot, { ownerSessionId, state });

  const loadStoredCredentials = loadStoredKiroCredentials(options.credentials);
  const hasConfiguredApiKey = options.hasConfiguredApiKey ?? Effect.succeed(false);

  const makeApiKeyWaitingState = (
    flow: AuthFlow,
    message = "Enter your Kiro API key.",
  ): ProviderAuthState => ({
    ...baseState,
    phase: "waiting",
    flowId: flow.id,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(flow.expiresAtMillis)),
    credentialOwner: "t3",
    message,
    interaction: {
      type: "credentials",
      id: flow.interactionId,
      fields: [
        {
          name: KIRO_API_KEY_FIELD,
          label: "Kiro API key (KIRO_API_KEY)",
          secret: true,
        },
      ],
    },
  });

  const stripKiroApiKey = Effect.fnUntraced(function* (source: NodeJS.ProcessEnv) {
    const platform = yield* HostProcess.Platform;
    const next: NodeJS.ProcessEnv = { ...source };
    if (platform === "win32") {
      for (const key of Object.keys(next)) {
        if (key.toUpperCase() === KIRO_API_KEY_FIELD) delete next[key];
      }
    } else {
      delete next[KIRO_API_KEY_FIELD];
    }
    return next;
  });

  const runDeviceCodeLogin = Effect.fn("KiroAuth.runDeviceCodeLogin")(function* (
    flow: AuthFlow,
    stopSessions: Effect.Effect<void, ProviderSetupError>,
  ) {
    yield* stopSessions;
    const command = options.binaryPath || "kiro-cli";
    const baseEnv = yield* stripKiroApiKey(yield* options.readProcessEnv);
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      NO_COLOR: "1",
    };
    const resolved = yield* resolveSpawnCommand(command, ["login", "--use-device-flow"], { env });

    const { exitCode, announced } = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            env,
            shell: resolved.shell,
            forceKillAfter: "2 seconds",
          }),
        );

        let announced = false;
        let buffer = "";
        const handleChunk = Effect.fnUntraced(function* (chunk: string) {
          if (announced) return;
          buffer += chunk;
          if (buffer.length > 16_384) buffer = buffer.slice(-8_192);
          const parsed = parseKiroDeviceFlowOutput(buffer);
          if (!parsed) return;
          announced = true;
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (activeFlow !== flow) return;
              const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(flow.expiresAtMillis));
              yield* publish(flow.ownerSessionId, {
                ...baseState,
                phase: "waiting",
                flowId: flow.id,
                authorizationUrl: parsed.url,
                expiresAt,
                message: "Open the verification link and enter the device code to sign in to Kiro.",
                interaction: {
                  type: "deviceCode",
                  id: flow.interactionId,
                  url: parsed.url,
                  userCode: parsed.userCode,
                },
              });
            }),
          );
        });

        const observe = (stream: Stream.Stream<Uint8Array, unknown>) =>
          stream.pipe(Stream.decodeText(), Stream.runForEach(handleChunk), Effect.ignore);

        const [, , code] = yield* Effect.all(
          [observe(child.stdout), observe(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
        return { exitCode: code, announced };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: AUTH_TIMEOUT_MS,
        orElse: () =>
          Effect.fail(
            setupError("start", "Kiro device-code sign-in timed out. Start sign-in again."),
          ),
      }),
    );

    if (exitCode !== 0 || !announced) {
      return yield* setupError(
        "start",
        exitCode === 0 && !announced
          ? "Kiro did not issue a device code. Sign out of Kiro first and try again."
          : "Kiro device-code sign-in did not complete. Check `kiro-cli` and try again.",
      );
    }

    const stillActive = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return false;
        yield* publish(flow.ownerSessionId, {
          ...baseState,
          phase: "verifying",
          flowId: flow.id,
          message: "Verifying Kiro sign-in.",
        });
        return true;
      }),
    );
    if (!stillActive) return;
    yield* options.credentials.remove.pipe(
      Effect.mapError(() =>
        setupError(
          "start",
          "Could not clear saved Kiro API key credentials after sign-in. Try again.",
        ),
      ),
    );
    yield* options.onCredentialsChanged(null);
    yield* options.onNativeAuthenticated ?? options.onAuthenticated;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (activeFlow !== flow) return;
        activeFlow = undefined;
        operation = "idle";
        yield* publish(flow.ownerSessionId, {
          ...baseState,
          phase: "succeeded",
          message: "Signed in to Kiro.",
        });
      }),
    );
  });

  const start: ProviderAuthController["start"] = Effect.fn("KiroAuth.start")(function* (
    ownerSessionId,
    stopSessions = Effect.void,
    methodId,
  ) {
    const { expiredFiber, state } = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (operation === "closed") {
          return yield* setupError(
            "start",
            "This Kiro instance was reconfigured. Try signing in again.",
          );
        }
        const selectedMethod =
          methodId === API_KEY_METHOD_ID ? API_KEY_METHOD_ID : DEVICE_CODE_METHOD_ID;
        if (selectedMethod === DEVICE_CODE_METHOD_ID && (yield* hasConfiguredApiKey)) {
          return yield* setupError(
            "start",
            "Remove KIRO_API_KEY from this provider's environment before signing in with a Kiro account.",
          );
        }
        const now = yield* Clock.currentTimeMillis;
        let expiredFiber: Fiber.Fiber<void> | undefined;
        if (operation === "auth" && activeFlow !== undefined && now >= activeFlow.expiresAtMillis) {
          expiredFiber = activeFlow.fiber;
          activeFlow = undefined;
          operation = "idle";
        }
        if (operation !== "idle") {
          return yield* setupError(
            "start",
            "Kiro sign-in or sign-out is already in progress. Finish or cancel it first.",
          );
        }
        const flowId = yield* random.uuidV4();
        const interactionId = yield* random.uuidV4();
        const expiresAtMillis = now + AUTH_TIMEOUT_MS;
        const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMillis));

        if (selectedMethod === API_KEY_METHOD_ID) {
          const flow: AuthFlow = {
            id: flowId,
            ownerSessionId,
            methodId: API_KEY_METHOD_ID,
            interactionId,
            expiresAtMillis,
            stopSessions,
          };
          activeFlow = flow;
          operation = "auth";
          const nextState = makeApiKeyWaitingState(flow);
          yield* publish(ownerSessionId, nextState);
          const timeoutWork = Effect.sleep(AUTH_TIMEOUT_MS).pipe(
            Effect.andThen(
              lock.withPermits(1)(
                Effect.gen(function* () {
                  if (activeFlow !== flow) return;
                  activeFlow = undefined;
                  operation = "idle";
                  yield* publish(flow.ownerSessionId, {
                    ...baseState,
                    phase: "failed",
                    credentialOwner: "t3",
                    message: "Kiro API key sign-in timed out. Start sign-in again.",
                  });
                }),
              ),
            ),
            Effect.ignoreCause,
          );
          flow.fiber = yield* Effect.forkIn(Effect.interruptible(timeoutWork), scope);
          return { expiredFiber, state: nextState };
        }

        const flow: AuthFlow = {
          id: flowId,
          ownerSessionId,
          methodId: DEVICE_CODE_METHOD_ID,
          interactionId,
          expiresAtMillis,
        };
        activeFlow = flow;
        operation = "auth";
        const startingState: ProviderAuthState = {
          ...baseState,
          phase: "starting",
          flowId,
          expiresAt,
          message: "Starting Kiro device-code sign-in.",
        };
        yield* publish(ownerSessionId, startingState);

        const work = runDeviceCodeLogin(flow, stopSessions).pipe(
          Effect.onExit((exit) => {
            if (!Exit.isFailure(exit) || activeFlow !== flow) return Effect.void;
            return lock.withPermits(1)(
              Effect.gen(function* () {
                if (activeFlow !== flow) return;
                activeFlow = undefined;
                operation = "idle";
                const error = Cause.findErrorOption(exit.cause);
                const cancelled = Cause.hasInterruptsOnly(exit.cause);
                yield* publish(flow.ownerSessionId, {
                  ...baseState,
                  phase: cancelled ? "cancelled" : "failed",
                  message: cancelled
                    ? "Kiro sign-in was cancelled."
                    : Option.isSome(error) && isSetupError(error.value)
                      ? error.value.detail
                      : "Kiro sign-in failed. Start sign-in again.",
                });
              }),
            );
          }),
          Effect.ignoreCause,
        );
        flow.fiber = yield* Effect.forkIn(Effect.interruptible(work), scope);
        return { expiredFiber, state: startingState };
      }),
    );
    if (expiredFiber) {
      yield* Fiber.interrupt(expiredFiber);
    }
    return state;
  });

  const respond: NonNullable<ProviderAuthController["respond"]> = Effect.fn("KiroAuth.respond")(
    function* (ownerSessionId, input) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const result = yield* lock.withPermits(1)(
            Effect.gen(function* () {
              const flow = activeFlow;
              if (!flow || flow.id !== input.flowId || flow.ownerSessionId !== ownerSessionId) {
                return yield* setupError(
                  "respond",
                  "This Kiro sign-in flow is no longer active. Start sign-in again.",
                );
              }
              const now = yield* Clock.currentTimeMillis;
              if (now >= flow.expiresAtMillis) {
                const expiredFiber = flow.fiber;
                activeFlow = undefined;
                operation = "idle";
                yield* publish(ownerSessionId, {
                  ...baseState,
                  phase: "failed",
                  credentialOwner: "t3",
                  message: "Kiro API key sign-in timed out. Start sign-in again.",
                });
                return { _tag: "expired" as const, fiber: expiredFiber };
              }
              if (input.interactionId !== flow.interactionId) {
                return yield* setupError(
                  "respond",
                  "This sign-in prompt is no longer current. Start sign-in again.",
                );
              }
              if (input.response.type !== "credentials") {
                return yield* setupError(
                  "respond",
                  "Unexpected response for this Kiro sign-in step.",
                );
              }
              const apiKey = input.response.values[KIRO_API_KEY_FIELD]?.trim() ?? "";
              if (!apiKey) {
                return yield* setupError("respond", "Provide a non-empty KIRO_API_KEY.");
              }
              const stored: StoredKiroCredentials = { kiroApiKey: apiKey };
              yield* publish(ownerSessionId, {
                ...baseState,
                phase: "verifying",
                flowId: flow.id,
                credentialOwner: "t3",
                message: "Saving Kiro API key and verifying account.",
              });
              if (flow.stopSessions !== undefined) {
                yield* restore(flow.stopSessions).pipe(
                  Effect.tapError((error) =>
                    publish(ownerSessionId, makeApiKeyWaitingState(flow, error.detail)),
                  ),
                  Effect.onInterrupt(() => publish(ownerSessionId, makeApiKeyWaitingState(flow))),
                );
              }
              yield* restore(
                options.credentials.set(new TextEncoder().encode(encodeStoredCredentials(stored))),
              ).pipe(
                Effect.mapError(() =>
                  setupError("respond", "Could not save Kiro credentials securely."),
                ),
                Effect.tapError(() =>
                  publish(
                    ownerSessionId,
                    makeApiKeyWaitingState(
                      flow,
                      "Could not save Kiro credentials securely. Try again.",
                    ),
                  ),
                ),
                Effect.onInterrupt(() => publish(ownerSessionId, makeApiKeyWaitingState(flow))),
              );
              yield* options.onCredentialsChanged(stored);
              const completedFiber = flow.fiber;
              activeFlow = undefined;
              operation = "idle";
              return { _tag: "saved" as const, fiber: completedFiber, flowId: flow.id };
            }),
          );
          if (result._tag === "expired") {
            if (result.fiber) {
              yield* restore(Fiber.interrupt(result.fiber));
            }
            return yield* setupError(
              "respond",
              "This Kiro sign-in flow expired. Start sign-in again.",
            );
          }
          const doneState: ProviderAuthState = {
            ...baseState,
            phase: "succeeded",
            credentialOwner: "t3",
            message: "Kiro API key saved.",
          };
          yield* Effect.gen(function* () {
            if (result.fiber) {
              yield* restore(Fiber.interrupt(result.fiber));
            }
            yield* restore(options.onAuthenticated);
          }).pipe(
            Effect.ensuring(
              lock.withPermits(1)(
                Effect.gen(function* () {
                  const current = yield* SubscriptionRef.get(snapshot);
                  if (
                    operation === "idle" &&
                    current.state.phase === "verifying" &&
                    current.state.flowId === result.flowId
                  ) {
                    yield* publish(ownerSessionId, doneState);
                  }
                }),
              ),
            ),
          );
          return doneState;
        }),
      );
    },
  );

  const complete: ProviderAuthController["complete"] = Effect.fn("KiroAuth.complete")(function* () {
    return yield* setupError(
      "complete",
      "Kiro uses device-code authorization or an API key; no browser callback is required.",
    );
  });

  const cancel: ProviderAuthController["cancel"] = Effect.fn("KiroAuth.cancel")(
    function* (ownerSessionId, flowId) {
      const { fiber, cancelledState } = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const flow = activeFlow;
          if (!flow || flow.id !== flowId || flow.ownerSessionId !== ownerSessionId) {
            return yield* setupError("cancel", "This Kiro sign-in flow is no longer active.");
          }
          const fiber = flow.fiber;
          activeFlow = undefined;
          operation = "idle";
          const cancelledState: ProviderAuthState = {
            ...baseState,
            phase: "cancelled",
            message: "Kiro sign-in was cancelled.",
          };
          yield* publish(ownerSessionId, cancelledState);
          return { fiber, cancelledState };
        }),
      );
      if (fiber) {
        yield* Fiber.interrupt(fiber);
      }
      return cancelledState;
    },
  );

  const logout: ProviderAuthController["logout"] = Effect.fn("KiroAuth.logout")(
    function* (stopSessions) {
      const interruptedFiber = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          if (operation === "closed") {
            return yield* setupError("logout", "This Kiro instance was reconfigured. Try again.");
          }
          if (yield* hasConfiguredApiKey) {
            return yield* setupError(
              "logout",
              "Kiro is authenticated via KIRO_API_KEY in the environment. Remove KIRO_API_KEY to sign out.",
            );
          }
          if (operation === "logout") {
            return yield* setupError("logout", "Kiro sign-out is already in progress.");
          }
          const retiredFlow = activeFlow;
          const fiber = retiredFlow?.fiber;
          activeFlow = undefined;
          operation = "logout";
          if (retiredFlow !== undefined) {
            yield* publish(retiredFlow.ownerSessionId, {
              ...baseState,
              phase: "cancelled",
              message: "Kiro sign-in was cancelled.",
            });
          } else if ((yield* SubscriptionRef.get(snapshot)).state.phase === "verifying") {
            yield* publish(null, {
              ...baseState,
              phase: "idle",
              message: null,
            });
          }
          return fiber;
        }),
      );
      return yield* Effect.gen(function* () {
        if (interruptedFiber) {
          yield* Fiber.interrupt(interruptedFiber);
        }
        yield* stopSessions;
        yield* options.credentials.remove.pipe(
          Effect.mapError(() =>
            setupError("logout", "Could not remove saved Kiro credentials. Try again."),
          ),
        );
        yield* options.onCredentialsChanged(null);
        const command = options.binaryPath || "kiro-cli";
        const logoutEnv = yield* stripKiroApiKey(yield* options.readProcessEnv);
        const logoutResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const resolved = yield* resolveSpawnCommand(command, ["logout"], {
              env: logoutEnv,
            });
            const child = yield* spawner.spawn(
              ChildProcess.make(resolved.command, resolved.args, {
                env: logoutEnv,
                shell: resolved.shell,
                forceKillAfter: "2 seconds",
              }),
            );
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                collectUint8StreamText({ stream: child.stdout, maxBytes: 16 * 1024 }),
                collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
                child.exitCode,
              ],
              { concurrency: "unbounded" },
            );
            return { exitCode, output: `${stdout.text}\n${stderr.text}` };
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(setupError("logout", "Kiro sign-out timed out. Try signing out again.")),
          }),
          Effect.mapError((cause) =>
            isSetupError(cause)
              ? cause
              : setupError(
                  "logout",
                  "Could not run `kiro-cli logout`. Check `kiro-cli` and try again.",
                ),
          ),
        );
        if (logoutResult.exitCode !== 0 && !isAlreadySignedOutOutput(logoutResult.output)) {
          return yield* setupError(
            "logout",
            "Could not sign out of Kiro. Check `kiro-cli` and try again.",
          );
        }
        yield* options.onSignedOut;
        const nextState: ProviderAuthState = {
          ...baseState,
          phase: "idle",
          message: "Signed out of Kiro.",
        };
        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (operation === "logout") {
              yield* publish(null, nextState);
            }
          }),
        );
        return nextState;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (operation === "logout") {
              operation = "idle";
            }
          }),
        ),
      );
    },
  );

  const invalidate = lock.withPermits(1)(
    Effect.gen(function* () {
      if (operation !== "idle") return;
      yield* publish(null, {
        ...baseState,
        message: "This provider's shared sign-in changed.",
      });
    }),
  );

  const subscribe: ProviderAuthController["subscribe"] = (ownerSessionId) =>
    SubscriptionRef.changes(snapshot).pipe(
      Stream.interruptWhen(Deferred.await(closed)),
      Stream.map((current) => visibleSnapshot(current, ownerSessionId)),
    );

  yield* Scope.addFinalizer(
    scope,
    Effect.gen(function* () {
      const fiber = activeFlow?.fiber;
      activeFlow = undefined;
      operation = "closed";
      if (fiber) {
        yield* Fiber.interrupt(fiber);
      }
      yield* Deferred.succeed(closed, undefined).pipe(Effect.ignore);
    }),
  );

  return {
    loadStoredCredentials,
    controller: {
      credentialBinding: options.credentialBinding ?? options.credentials.binding,
      isChangingCredentials: Effect.sync(() => operation !== "idle"),
      invalidate,
      start,
      respond,
      complete,
      cancel,
      logout,
      subscribe,
    },
  } satisfies KiroAuth;
});
