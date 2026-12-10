import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSetupError,
  type ProviderAuthState,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { AcpRegistrySettings } from "../settings.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as AcpSchema from "effect-acp/compat";
import { AcpRequestError } from "effect-acp/errors";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { makeAcpRegistryAuth } from "./auth.ts";
import {
  makeAcpRegistryEnvCredentialStore,
  mergeAcpRegistryEnvVars,
} from "./envCredentialStore.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
const envVarMethod: AcpSchema.AuthMethod = {
  id: "env-api-key",
  name: "API key",
  type: "env_var",
  vars: [{ name: "TEST_API_KEY", label: "Test API key" }],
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
  failVerification = false,
  settings = decodeSettings({ agentId: "test-agent" }),
  providerInstanceId = instanceId,
  authenticateError?: AcpRequestError,
  extra?: {
    readonly getEnvironment?: Effect.Effect<NodeJS.ProcessEnv, ProviderSetupError>;
    readonly getEnvironmentWithVars?: (
      vars: Readonly<Record<string, string>>,
    ) => Effect.Effect<NodeJS.ProcessEnv>;
    readonly instanceEnvironment?: ProviderInstanceEnvironment;
    readonly saveEnvVars?: (vars: Readonly<Record<string, string>>) => Effect.Effect<void>;
    readonly clearEnvVars?: Effect.Effect<void, ProviderSetupError>;
    readonly hasSavedEnvVars?: Effect.Effect<boolean, ProviderSetupError>;
    readonly logoutError?: AcpRequestError;
    readonly resolveWithEnv?: boolean;
    readonly elicitOnStart?: boolean;
    readonly skipWaitForMethods?: boolean;
  },
) =>
  Effect.gen(function* () {
    const verify = yield* Deferred.make<void>();
    const changed: boolean[] = [];
    const closed: number[] = [];
    const authenticated: string[] = [];
    const started: number[] = [];
    const startElicitationResults: AcpSchema.CreateElicitationResponse[] = [];
    const runtimeSpawns: AcpSessionRuntime.AcpSpawnInput[] = [];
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
      ...(extra?.getEnvironment ? { getEnvironment: extra.getEnvironment } : {}),
      ...(extra?.getEnvironmentWithVars
        ? { getEnvironmentWithVars: extra.getEnvironmentWithVars }
        : {}),
      ...(extra?.instanceEnvironment ? { instanceEnvironment: extra.instanceEnvironment } : {}),
      ...(extra?.saveEnvVars ? { saveEnvVars: extra.saveEnvVars } : {}),
      ...(extra?.clearEnvVars ? { clearEnvVars: extra.clearEnvVars } : {}),
      ...(extra?.hasSavedEnvVars ? { hasSavedEnvVars: extra.hasSavedEnvVars } : {}),
      onChanged: (value) =>
        Effect.sync(() => {
          changed.push(value);
        }),
      makeRuntime: (spawn) =>
        Effect.gen(function* () {
          runtimeSpawns.push(spawn);
          const id = ++runtimes;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed.push(id);
            }),
          );
          const initialized: AcpSchema.InitializeResponse = {
            protocolVersion: 2,
            agentCapabilities: {},
            authMethods: [{ ...method, name: `${method.name} ${version}` }],
          };
          let elicitation:
            | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleElicitation"]>[0]
            | undefined;
          return {
            initialize: () => Effect.succeed(initialized),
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
                if (extra?.elicitOnStart && elicitation) {
                  startElicitationResults.push(
                    yield* elicitation(
                      {
                        mode: "url",
                        url: "https://example.com/late-login",
                        elicitationId: "late-consent",
                        requestId: "late-login",
                        message: "Sign in during session/new",
                      },
                      { requestId: "late-login", method: "elicitation/create" },
                    ),
                  );
                }
                yield* Deferred.await(verify);
                if (failVerification)
                  return yield* new AcpRequestError({
                    method: "session/new",
                    code: -32000,
                    errorMessage: "Authentication required",
                  });
                return {
                  sessionId: "verified",
                  initializeResult: initialized,
                  sessionSetupResult: { sessionId: "verified" },
                  modelConfigId: undefined,
                };
              }),
            logout: extra?.logoutError ? Effect.fail(extra.logoutError) : Effect.succeed({}),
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
        resolve: (_settings, _cwd, environment) =>
          Effect.succeed(
            extra?.resolveWithEnv
              ? {
                  ...resolved,
                  spawn: {
                    ...resolved.spawn,
                    env: { ...environment, ...resolved.spawn.env },
                  },
                }
              : resolved,
          ),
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
    if (!extra?.skipWaitForMethods) {
      yield* state((value) => (value.methods?.length ?? 0) > 0);
    }
    return {
      controller,
      verify,
      changed,
      closed,
      authenticated,
      started,
      startElicitationResults,
      runtimeSpawns,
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

it.effect(
  "discovers methods without signing in, then waits for browser consent and session verification",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(browserMethod);
      assert.deepEqual(h.authenticated, []);
      assert.deepEqual(h.started, []);
      assert.deepEqual(h.closed, [1]);
      const flow = yield* h.controller.start("owner", Effect.void, "browser");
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
      yield* h.phase("succeeded");
      assert.deepEqual(h.authenticated, ["browser"]);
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
      "The provider could not create a session after terminal sign-in. Authentication required",
    );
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
      assert.strictEqual(
        failed.message,
        "The provider could not create a session after sign-in. Authentication required",
      );
      assert.deepEqual(h.changed, []);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "verifies env_var credentials with effective environment precedence and rejects shadowed keys",
  () =>
    Effect.gen(function* () {
      const saved: Array<Readonly<Record<string, string>>> = [];
      const shadowed = yield* makeHarness(
        envVarMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          resolveWithEnv: true,
          instanceEnvironment: [
            { name: "TEST_API_KEY", value: "old-instance-key", sensitive: true },
          ],
          getEnvironmentWithVars: (vars) =>
            Effect.succeed({ PATH: "/tools", ...vars, TEST_API_KEY: "old-instance-key" }),
          saveEnvVars: (vars) =>
            Effect.sync(() => {
              saved.push(vars);
            }),
        },
      );
      const shadowedFlow = yield* shadowed.controller.start("owner", Effect.void, "env-api-key");
      const shadowedWaiting = yield* shadowed.phase("waiting");
      assert.strictEqual(shadowedWaiting.interaction?.type, "credentials");
      assert.strictEqual(shadowedWaiting.interaction?.id, shadowedFlow.flowId);
      yield* shadowed.controller.respond!("owner", {
        instanceId,
        flowId: shadowedFlow.flowId!,
        interactionId: shadowedWaiting.interaction!.id,
        response: { type: "credentials", values: { TEST_API_KEY: "new-key" } },
      });
      const failed = yield* shadowed.phase("failed");
      assert.include(failed.message, "TEST_API_KEY");
      assert.deepEqual(saved, []);
      assert.deepEqual(shadowed.started, []);

      const ok = yield* makeHarness(
        envVarMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          resolveWithEnv: true,
          getEnvironmentWithVars: (vars) => Effect.succeed({ PATH: "/tools", ...vars }),
          saveEnvVars: (vars) =>
            Effect.sync(() => {
              saved.push(vars);
            }),
        },
      );
      const flow = yield* ok.controller.start("owner", Effect.void, "env-api-key");
      const waiting = yield* ok.phase("waiting");
      yield* ok.controller.respond!("owner", {
        instanceId,
        flowId: flow.flowId!,
        interactionId: waiting.interaction!.id,
        response: { type: "credentials", values: { TEST_API_KEY: "new-key" } },
      });
      yield* ok.phase("verifying");
      yield* Deferred.succeed(ok.verify, undefined);
      yield* ok.phase("succeeded");
      assert.strictEqual(ok.runtimeSpawns.at(-1)?.env?.TEST_API_KEY, "new-key");
      assert.deepEqual(saved, [{ TEST_API_KEY: "new-key" }]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "ignores unsupported logout when saved env vars exist, but propagates real logout failures",
  () =>
    Effect.gen(function* () {
      let cleared = 0;
      const unsupported = yield* makeHarness(
        envVarMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          hasSavedEnvVars: Effect.succeed(true),
          clearEnvVars: Effect.sync(() => {
            cleared += 1;
          }),
          logoutError: new AcpRequestError({
            code: -32601,
            errorMessage: "ACP agent does not advertise logout support",
          }),
        },
      );
      yield* unsupported.controller.logout(Effect.void);
      assert.strictEqual(cleared, 1);
      assert.deepEqual(unsupported.changed, [false]);

      const failedLogout = yield* makeHarness(
        envVarMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          hasSavedEnvVars: Effect.succeed(true),
          clearEnvVars: Effect.sync(() => {
            cleared += 1;
          }),
          logoutError: new AcpRequestError({
            method: "logout",
            code: -32603,
            errorMessage: "Session revocation failed",
          }),
        },
      );
      const outcome = yield* failedLogout.controller.logout(Effect.void).pipe(Effect.result);
      assert.strictEqual(outcome._tag, "Failure");
      assert.strictEqual(cleared, 1);
      assert.deepEqual(failedLogout.changed, []);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "recovers from unreadable saved env credentials during logout by clearing them directly",
  () =>
    Effect.gen(function* () {
      let cleared = 0;
      const readError = new ProviderSetupError({
        instanceId,
        operation: "read",
        detail: "Could not read saved credentials. Try again.",
      });
      const unreadableHasStored = yield* makeHarness(
        envVarMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          hasSavedEnvVars: Effect.fail(readError),
          getEnvironment: Effect.fail(readError),
          clearEnvVars: Effect.sync(() => {
            cleared += 1;
          }),
          skipWaitForMethods: true,
        },
      );
      yield* unreadableHasStored.controller.logout(Effect.void);
      assert.strictEqual(cleared, 1);
      assert.deepEqual(unreadableHasStored.runtimeSpawns, []);
      assert.deepEqual(unreadableHasStored.changed, [false]);

      const unreadableEnv = yield* makeHarness(
        envVarMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          hasSavedEnvVars: Effect.succeed(true),
          getEnvironment: Effect.fail(readError),
          clearEnvVars: Effect.sync(() => {
            cleared += 1;
          }),
          skipWaitForMethods: true,
        },
      );
      yield* unreadableEnv.controller.logout(Effect.void);
      assert.strictEqual(cleared, 2);
      assert.deepEqual(unreadableEnv.runtimeSpawns, []);
      assert.deepEqual(unreadableEnv.changed, [false]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "aborts env credential mergeAndSave without overwriting when reading existing credentials fails",
  () =>
    Effect.gen(function* () {
      const baseHost = yield* ProviderHost.ProviderHost;
      let stored: Uint8Array = new TextEncoder().encode(
        JSON.stringify({ EXISTING_KEY: "keep-me" }),
      );
      let setCalls = 0;
      const store = yield* makeAcpRegistryEnvCredentialStore(instanceId).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          ...baseHost,
          credentials: () =>
            Effect.succeed({
              binding: { owner: "t3", key: "acp-registry-env:test" },
              get: Effect.fail(
                new ProviderCredentialError({
                  operation: "get",
                  cause: new Error("storage unavailable"),
                }),
              ),
              set: (bytes) =>
                Effect.sync(() => {
                  setCalls += 1;
                  stored = bytes;
                }),
              remove: Effect.void,
            }),
        }),
      );
      const readOutcome = yield* store.readState.pipe(Effect.result);
      assert.strictEqual(readOutcome._tag, "Failure");
      const readVarsOutcome = yield* store.read.pipe(Effect.result);
      assert.strictEqual(readVarsOutcome._tag, "Failure");
      const hasStoredOutcome = yield* store.hasStored.pipe(Effect.result);
      assert.strictEqual(hasStoredOutcome._tag, "Failure");
      const outcome = yield* store.mergeAndSave({ NEW_KEY: "new-value" }).pipe(Effect.result);
      assert.strictEqual(outcome._tag, "Failure");
      assert.strictEqual(setCalls, 0);
      assert.strictEqual(
        new TextDecoder().decode(stored),
        JSON.stringify({ EXISTING_KEY: "keep-me" }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        TestProviderHost.layer({ runBackgroundWork: false }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "rejects env_var credentials shadowed by distribution.env and keeps agent error text out of detail",
  () =>
    Effect.gen(function* () {
      const saved: Array<Readonly<Record<string, string>>> = [];
      const distShadowed = yield* makeHarness(
        {
          id: "env-override",
          name: "API key",
          type: "env_var",
          vars: [{ name: "OVERRIDE", label: "Override key" }],
        },
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          resolveWithEnv: true,
          getEnvironmentWithVars: (vars) => Effect.succeed({ PATH: "/tools", ...vars }),
          saveEnvVars: (vars) =>
            Effect.sync(() => {
              saved.push(vars);
            }),
        },
      );
      let stopped = 0;
      const stopSessions = Effect.sync(() => {
        stopped += 1;
      });
      const distFlow = yield* distShadowed.controller.start("owner", stopSessions, "env-override");
      const distWaiting = yield* distShadowed.phase("waiting");
      yield* distShadowed.controller.respond!("owner", {
        instanceId,
        flowId: distFlow.flowId!,
        interactionId: distWaiting.interaction!.id,
        response: { type: "credentials", values: { OVERRIDE: "submitted-value" } },
      });
      const distFailed = yield* distShadowed.phase("failed");
      assert.include(distFailed.message, "OVERRIDE");
      assert.deepEqual(saved, []);
      assert.deepEqual(distShadowed.started, []);
      assert.strictEqual(stopped, 0);

      const verifyFail = yield* makeHarness(
        envVarMethod,
        true,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        {
          resolveWithEnv: true,
          getEnvironmentWithVars: (vars) => Effect.succeed({ PATH: "/tools", ...vars }),
          saveEnvVars: (vars) =>
            Effect.sync(() => {
              saved.push(vars);
            }),
        },
      );
      const failFlow = yield* verifyFail.controller.start("owner", stopSessions, "env-api-key");
      const failWaiting = yield* verifyFail.phase("waiting");
      yield* verifyFail.controller.respond!("owner", {
        instanceId,
        flowId: failFlow.flowId!,
        interactionId: failWaiting.interaction!.id,
        response: { type: "credentials", values: { TEST_API_KEY: "secret-key-value" } },
      });
      yield* verifyFail.phase("verifying");
      yield* Deferred.succeed(verifyFail.verify, undefined);
      const failed = yield* verifyFail.phase("failed");
      assert.strictEqual(
        failed.message,
        "The provider could not create a session with those credentials.",
      );
      assert.notInclude(failed.message ?? "", "Authentication required");
      assert.notInclude(failed.message ?? "", "secret-key-value");
      assert.strictEqual(stopped, 0);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "envCredentialStore aborts on corrupt bytes, deduplicates Windows keys, and suppresses cleared keys",
  () =>
    Effect.gen(function* () {
      const baseHost = yield* ProviderHost.ProviderHost;
      let stored: Uint8Array | undefined = new TextEncoder().encode("{corrupt json");
      let setCalls = 0;
      const customHost = {
        ...baseHost,
        credentials: () =>
          Effect.succeed({
            binding: { owner: "t3" as const, key: "acp-registry-env:corrupt-test" },
            get: Effect.sync(() => Option.fromUndefinedOr(stored)),
            set: (bytes: Uint8Array) =>
              Effect.sync(() => {
                setCalls += 1;
                stored = bytes;
              }),
            remove: Effect.sync(() => {
              stored = undefined;
            }),
          }),
      };
      const store = yield* makeAcpRegistryEnvCredentialStore(instanceId).pipe(
        Effect.provideService(ProviderHost.ProviderHost, customHost),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      assert.strictEqual((yield* store.readState.pipe(Effect.result))._tag, "Failure");
      assert.strictEqual((yield* store.read.pipe(Effect.result))._tag, "Failure");
      assert.strictEqual((yield* store.hasStored.pipe(Effect.result))._tag, "Failure");
      const corruptSave = yield* store.mergeAndSave({ API_KEY: "v1" }).pipe(Effect.result);
      assert.strictEqual(corruptSave._tag, "Failure");
      assert.strictEqual(setCalls, 0);

      // Clear recovers from corrupt bytes so logout is never blocked.
      yield* store.clear;
      assert.isUndefined(stored);
      assert.deepEqual(yield* store.readState, { vars: {}, cleared: [] });

      // Windows case-collision deduplication and post-logout cleared suppression.
      yield* store.mergeAndSave({ API_KEY: "old" });
      yield* store.mergeAndSave({ api_key: "new" });
      assert.deepEqual(yield* store.read, { API_KEY: "new" });
      yield* store.clear;
      assert.isFalse(yield* store.hasStored);
      const state = yield* store.readState;
      const mergedAfterLogout = mergeAcpRegistryEnvVars(
        { PATH: "/tools", api_key: "ambient-host-secret" },
        state.vars,
        true,
        state.cleared,
      );
      assert.strictEqual(mergedAfterLogout.PATH, "/tools");
      assert.isUndefined(mergedAfterLogout.api_key);
      assert.isUndefined(mergedAfterLogout.API_KEY);

      const v1WithExtra = mergeAcpRegistryEnvVars(
        mergeAcpRegistryEnvVars(
          { PATH: "/tools" },
          { API_KEY: "v1-upper", api_key: "v1-lower" },
          true,
        ),
        { API_KEY: "fresh" },
        true,
      );
      assert.strictEqual(v1WithExtra.API_KEY, "fresh");
      assert.isUndefined(v1WithExtra.api_key);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        TestProviderHost.layer({ runBackgroundWork: false }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "declines URL elicitation raised during session verification instead of stalling sign-in",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(
        browserMethod,
        false,
        decodeSettings({ agentId: "test-agent" }),
        instanceId,
        undefined,
        { elicitOnStart: true },
      );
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
      yield* h.phase("succeeded");
      assert.deepEqual(h.startElicitationResults, [{ action: "decline" }]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
