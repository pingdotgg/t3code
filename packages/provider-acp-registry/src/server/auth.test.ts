import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { AcpRegistrySettings } from "../settings.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as AcpSchema from "effect-acp/compat";
import { AcpRequestError, AcpTransportError } from "effect-acp/errors";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { makeAcpRegistryAuth } from "./auth.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const instanceId = ProviderInstanceId.make("acp-auth-test");
const browserMethod = { id: "browser", name: "Browser", type: "agent" as const };
const terminalMethod = {
  id: "terminal",
  name: "Terminal",
  type: "terminal" as const,
  args: ["login"],
  env: { LOGIN: "yes", OVERRIDE: "method" },
};
const resolved: AcpRegistrySupport.ResolvedAcpRegistryAgent = {
  agent: {
    id: "test-agent",
    name: "Test",
    version: "1.0.0",
    description: "Test",
    distribution: {},
  },
  distribution: "binary",
  spawn: {
    command: "/managed/agent",
    args: ["--acp"],
    env: { OVERRIDE: "spawn", AGENT_HOME: "/custom/home" },
  },
};
const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
  inspect: () =>
    Effect.succeed({
      status: "ready",
      agentId: "test-agent",
      version: "1.0.0",
      distribution: "binary",
    }),
  resolve: () => Effect.succeed(resolved),
  search: () => Effect.die("unused"),
  prepare: () => Effect.die("unused"),
  refreshIndex: () => Effect.succeed(false),
  invalidateIndex: () => Effect.void,
  uninstallManagedBinary: () => Effect.die("unused"),
};

const makeHarness = (
  method: AcpSchema.AuthMethod,
  failVerification: boolean | "transient" | "timeout" | "first read times out" = false,
  settings = decodeSettings({ agentId: "test-agent" }),
  providerInstanceId = instanceId,
  authenticateError?: AcpRequestError,
  recoverySessionId?: string,
  canList: boolean | "denied" | "stalled" | "closed" = true,
) =>
  Effect.gen(function* () {
    const verify = yield* Deferred.make<void>();
    const changed: boolean[] = [];
    const reads = new Map<string, "readable" | "denied" | "missing">();
    const closed: number[] = [];
    const activeAtOpen: number[] = [];
    const authenticated: string[] = [];
    const started: number[] = [];
    let runtimes = 0;
    let version = "1.0.0";
    let terminalSpawn: PtyAdapter.PtySpawnInput | undefined;
    let data: ((data: string) => void) | undefined;
    let exit: ((event: PtyAdapter.PtyExitEvent) => void) | undefined;
    let killed = false;
    let closedBeforeTerminal = false;
    const written: Array<string | Buffer> = [];
    const sizes: number[][] = [];
    const controller = yield* makeAcpRegistryAuth({
      instanceId: providerInstanceId,
      settings,
      cwd: "/workspace",
      environment: { PATH: "/tools", OVERRIDE: "base" },
      recoverySessionIds: Effect.succeed(
        recoverySessionId
          ? canList === "closed"
            ? [recoverySessionId]
            : ["deleted", recoverySessionId, "restricted", "other"]
          : [],
      ),
      sessionDirectory: (id) => `/worktrees/${id}`,
      beginVerification: (id) =>
        Effect.succeed((value) =>
          Effect.sync(() => {
            reads.set(id, value);
            return value === "readable";
          }),
        ),
      onChanged: (value) =>
        Effect.sync(() => {
          changed.push(value);
        }),
      makeRuntime: () =>
        Effect.gen(function* () {
          activeAtOpen.push(runtimes - closed.length);
          const id = ++runtimes;
          let retired = false;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed.push(id);
            }),
          );
          const initialized: AcpSchema.InitializeResponse = {
            protocolVersion: 2,
            agentCapabilities: recoverySessionId
              ? {
                  loadSession: method !== terminalMethod || terminalSpawn !== undefined,
                  sessionCapabilities: canList ? { list: {} } : {},
                }
              : method === browserMethod && !failVerification
                ? { sessionCapabilities: { list: {} } }
                : {},
            authMethods: [{ ...method, name: `${method.name} ${version}` }],
          };
          let elicitation:
            | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleElicitation"]>[0]
            | undefined;
          return {
            initialize: () => Effect.succeed(initialized),
            verifyReadAccess: (nativeId, cwd) =>
              cwd === `/worktrees/${nativeId}` &&
              (nativeId === recoverySessionId || nativeId === "other")
                ? Deferred.await(verify).pipe(
                    Effect.andThen((): Effect.Effect<void, AcpTransportError | AcpRequestError> => {
                      if (
                        retired ||
                        failVerification === "timeout" ||
                        (failVerification === "first read times out" &&
                          nativeId === recoverySessionId)
                      ) {
                        retired = true;
                        return Effect.fail(
                          new AcpTransportError({ detail: "Read timed out", cause: undefined }),
                        );
                      }
                      return failVerification && failVerification !== "first read times out"
                        ? Effect.fail(
                            new AcpRequestError({
                              method: "session/load",
                              code: failVerification === "transient" ? -32603 : -32000,
                              errorMessage: "https://private.example/?token=test",
                              data: { details: "private diagnostic" },
                            }),
                          )
                        : Effect.void;
                    }),
                  )
                : Effect.fail(
                    new AcpRequestError({
                      method: failVerification === "transient" ? "initialize" : "session/load",
                      code: nativeId === "restricted" ? -32000 : -32002,
                      errorMessage: nativeId === "restricted" ? "Read denied" : "Missing session",
                    }),
                  ),
            listSessions: () => {
              if (canList === "closed") {
                retired = true;
                return Effect.fail(
                  new AcpTransportError({ detail: "Listing connection closed", cause: undefined }),
                );
              }
              return retired || canList === "denied"
                ? Effect.fail(
                    new AcpRequestError({
                      method: "session/list",
                      code: -32000,
                      errorMessage: "Listing unavailable",
                    }),
                  )
                : canList === "stalled"
                  ? Effect.never
                  : Deferred.await(verify).pipe(Effect.as({ sessions: [] }));
            },
            handleElicitation: (handler) =>
              Effect.sync(() => {
                elicitation = handler;
              }),
            authenticate: (methodId) =>
              Effect.gen(function* () {
                authenticated.push(methodId);
                if (authenticateError !== undefined) {
                  return yield* authenticateError;
                }
                if (elicitation)
                  yield* elicitation(
                    {
                      mode: "url",
                      url: "https://example.com/login",
                      elicitationId: "consent",
                      requestId: "login",
                      message: "Sign in",
                    },
                    { requestId: "login", method: "elicitation/create" },
                  );
              }),
            start: () =>
              Effect.gen(function* () {
                started.push(id);
                yield* Deferred.await(verify);
                if (failVerification || recoverySessionId)
                  return yield* new AcpRequestError({
                    method: "session/new",
                    code: -32000,
                    errorMessage: "Authentication required: https://private.example/?token=test",
                  });
                return {
                  sessionId: "verified",
                  initializeResult: initialized,
                  sessionSetupResult: { sessionId: "verified" },
                  modelConfigId: undefined,
                };
              }),
            logout: Effect.succeed({}),
          };
        }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalog,
        inspect: () =>
          Effect.sync(() => ({
            status: "ready" as const,
            agentId: "test-agent",
            version,
            distribution: "binary" as const,
          })),
      }),
      Effect.provideService(PtyAdapter.PtyAdapter, {
        spawn: (input) =>
          Effect.sync(() => {
            terminalSpawn = input;
            closedBeforeTerminal = closed.includes(runtimes);
            return {
              pid: 123,
              write: (input) => {
                written.push(input);
              },
              resize: (cols, rows) => {
                sizes.push([cols, rows]);
              },
              kill: () => {
                killed = true;
              },
              onData: (callback) => {
                data = callback;
                return () => {
                  data = undefined;
                };
              },
              onExit: (callback) => {
                exit = callback;
                return () => {
                  exit = undefined;
                };
              },
            };
          }),
      }),
    );
    const state = (predicate: (state: ProviderAuthState) => boolean) =>
      controller
        .subscribe("owner")
        .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
    const phase = (phase: ProviderAuthState["phase"]) => state((value) => value.phase === phase);
    yield* state((value) => (value.methods?.length ?? 0) > 0);
    return {
      controller,
      verify,
      changed,
      reads,
      closed,
      activeAtOpen,
      authenticated,
      started,
      phase,
      state,
      terminalSpawn: () => terminalSpawn,
      closedBeforeTerminal: () => closedBeforeTerminal,
      data: (value: string) => data?.(value),
      exit: (exitCode: number) => exit?.({ exitCode, signal: null }),
      killed: () => killed,
      written,
      sizes,
      runtimes: () => runtimes,
      setVersion: (value: string) => {
        version = value;
      },
    };
  }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

it.effect("keeps local credentials separate from a matching registry agent ID", () =>
  Effect.gen(function* () {
    const registry = yield* makeHarness(browserMethod);
    const local = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ source: "local", commandPath: "/different/agent" }),
      ProviderInstanceId.make("test-agent"),
    );
    assert.deepEqual(registry.controller.credentialBinding, {
      owner: "provider",
      key: "acp:test-agent",
    });
    assert.deepEqual(local.controller.credentialBinding, {
      owner: "provider",
      key: "acp:local:test-agent",
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["list", "load", "load after listing timeout"] as const)(
  "discovers methods without signing in, then verifies browser sign-in with session/%s",
  (method) =>
    Effect.gen(function* () {
      const h = yield* makeHarness(
        browserMethod,
        false,
        undefined,
        instanceId,
        undefined,
        method === "list" ? undefined : "original",
        method === "load after listing timeout" ? "stalled" : true,
      );
      assert.deepEqual(h.authenticated, []);
      assert.deepEqual(h.started, []);
      assert.deepEqual(h.closed, [1]);
      const verified: string[] = [];
      const flow = yield* h.controller.start(
        "owner",
        Effect.void,
        "browser",
        undefined,
        undefined,
        (id) =>
          Effect.sync(() => {
            verified.push(id);
          }),
      );
      const waiting = yield* h.phase("waiting");
      assert.deepEqual(waiting.interaction, {
        type: "browser",
        id: "consent",
        url: "https://example.com/login",
        requiresConsent: true,
      });
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      });
      yield* h.phase("verifying");
      assert.deepEqual(h.changed, []);
      yield* Deferred.succeed(h.verify, undefined);
      if (method === "load after listing timeout") yield* TestClock.adjust("30 seconds");
      yield* h.phase("succeeded");
      assert.deepEqual(h.authenticated, ["browser"]);
      assert.deepEqual(verified, method === "list" ? [] : ["original", "other"]);
      assert.deepEqual(h.started, []);
      assert.deepEqual(h.changed, [true]);
      assert.deepEqual(h.closed, [1, 2]);
      yield* h.controller.logout(Effect.void);
      assert.deepEqual(h.changed, [true, false]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "runs terminal auth directly with the resolved environment and reconnects to verify",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(terminalMethod);
      const flow = yield* h.controller.start("owner", Effect.void, "terminal");
      yield* h.phase("waiting");
      assert.isTrue(h.closedBeforeTerminal());
      assert.deepEqual(h.terminalSpawn(), {
        shell: "/managed/agent",
        args: ["--acp", "login"],
        cwd: "/workspace",
        cols: 80,
        rows: 24,
        env: { PATH: "/tools", OVERRIDE: "method", AGENT_HOME: "/custom/home", LOGIN: "yes" },
      });
      h.data("Enter code: ");
      const output = yield* h.state(
        (value) =>
          value.interaction?.type === "terminal" && value.interaction.output === "Enter code: ",
      );
      assert.strictEqual(
        output.interaction?.type === "terminal" && output.interaction.outputOffset,
        12,
      );
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "123\r", size: { cols: 100, rows: 30 } },
      });
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "\x1b[M \x80(", binary: true },
      });
      assert.deepEqual(h.written, ["123\r", Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x28])]);
      assert.deepEqual(h.sizes, [[100, 30]]);
      h.exit(0);
      yield* h.phase("verifying");
      assert.isTrue(h.killed());
      assert.deepEqual(h.authenticated, []);
      yield* Deferred.succeed(h.verify, undefined);
      yield* h.phase("succeeded");
      assert.deepEqual(h.started, [3]);
      assert.deepEqual(h.changed, [true]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("cancels the login PTY and rejects further terminal input", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    const flow = yield* h.controller.start("owner");
    yield* h.phase("waiting");
    yield* h.controller.cancel("owner", flow.flowId!);
    assert.isTrue(h.killed());
    assert.deepEqual(h.started, []);
    assert.deepEqual(h.changed, []);
    assert.strictEqual(
      (yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "terminal",
        response: { type: "terminal", data: "late\r" },
      }).pipe(Effect.result))._tag,
      "Failure",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not report authentication when post-login verification fails", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod, true);
    yield* h.controller.start("owner");
    yield* h.phase("waiting");
    h.exit(0);
    yield* h.phase("verifying");
    yield* Deferred.succeed(h.verify, undefined);
    const failed = yield* h.phase("failed");
    assert.deepEqual(h.changed, []);
    assert.isTrue(h.killed());
    assert.strictEqual(
      failed.message,
      "The provider could not create a session after terminal sign-in.",
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  { canList: false, failure: true },
  { canList: true, failure: true },
  { canList: true, failure: "transient" },
  { canList: true, failure: "timeout" },
  { canList: true, failure: "first read times out" },
  { canList: false, failure: "first read times out" },
  { canList: "denied", failure: "transient" },
  { canList: "closed", failure: false },
] as const)(
  "checks workspace sign-in independently of failed reads (listing: $canList, failure: $failure)",
  ({ canList, failure }) =>
    Effect.gen(function* () {
      const h = yield* makeHarness(
        terminalMethod,
        failure,
        undefined,
        instanceId,
        undefined,
        "original",
        canList,
      );
      const verified: string[] = [];
      yield* h.controller.start("owner", Effect.void, undefined, undefined, undefined, (id) =>
        Effect.sync(() => {
          verified.push(id);
        }),
      );
      yield* h.phase("waiting");
      h.exit(0);
      yield* h.phase("verifying");
      yield* Deferred.succeed(h.verify, undefined);
      if (canList === true || canList === "closed" || failure === "first read times out") {
        yield* h.phase("succeeded");
        assert.deepEqual(h.changed, [true]);
      } else {
        assert.equal(
          (yield* h.phase("failed")).message,
          canList === "denied"
            ? "The provider could not list sessions after sign-in."
            : "The provider could not reopen the conversation after sign-in.",
        );
        assert.deepEqual(h.changed, []);
      }
      assert.deepEqual(
        verified,
        canList === "closed" ? ["original"] : failure === "first read times out" ? ["other"] : [],
      );
      if (failure === "transient") assert.equal(h.reads.size, 0);
      assert.isTrue(h.activeAtOpen.every((count) => count === 0));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("surfaces what the login command printed when it exits non-zero", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness(terminalMethod);
    yield* h.controller.start("owner", Effect.void, "terminal");
    yield* h.phase("waiting");
    h.data("Connect to the VPN, then sign in again.\r\n");
    h.exit(1);
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The provider login command did not finish successfully. Connect to the VPN, then sign in again.",
    );
    assert.deepEqual(h.changed, []);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("surfaces the agent error message when authenticate fails with AcpRequestError", () =>
  Effect.gen(function* () {
    const error = new AcpRequestError({
      method: "authenticate",
      code: -32000,
      errorMessage: "Connect to the VPN, then sign in again.",
    });
    const h = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ agentId: "test-agent" }),
      instanceId,
      error,
    );
    yield* h.controller.start("owner", Effect.void, "browser");
    const failed = yield* h.phase("failed");
    assert.strictEqual(
      failed.message,
      "The ACP agent could not complete sign-in. Connect to the VPN, then sign in again.",
    );
    assert.deepEqual(h.changed, []);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("surfaces error.data.details when authenticate fails with a generic message", () =>
  Effect.gen(function* () {
    const details =
      "Missing API key for openai auth. Provide an API key via settings (security.auth.apiKey), or set the environment variable 'OPENAI_API_KEY'.";
    const error = new AcpRequestError({
      method: "authenticate",
      code: -32603,
      errorMessage: "Internal error",
      data: { details },
    });
    const h = yield* makeHarness(
      browserMethod,
      false,
      decodeSettings({ agentId: "test-agent" }),
      instanceId,
      error,
    );
    yield* h.controller.start("owner", Effect.void, "browser");
    const failed = yield* h.phase("failed");
    assert.include(failed.message, details);
    assert.deepEqual(h.changed, []);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "surfaces the agent error message when post-sign-in verification fails for agent auth",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(browserMethod, true);
      const flow = yield* h.controller.start("owner", Effect.void, "browser");
      yield* h.phase("waiting");
      yield* h.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: "consent",
        response: { type: "browser", action: "accept" },
      });
      yield* h.phase("verifying");
      yield* Deferred.succeed(h.verify, undefined);
      const failed = yield* h.phase("failed");
      assert.strictEqual(failed.message, "The provider could not create a session after sign-in.");
      assert.deepEqual(h.changed, []);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
