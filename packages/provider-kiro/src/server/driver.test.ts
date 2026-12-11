import { assert, describe, it } from "@effect/vitest";
import { parsePermissionRequest } from "@t3tools/provider-acp/server/runtimeModel";
import { kiroApprovalPresentation } from "./acpSupport.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderSetupError,
} from "@t3tools/contracts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ProviderCredentials } from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeKiroAuth } from "./auth.ts";
import { KiroDriver } from "./driver.ts";
import { kiroAuthFromWhoami } from "./status.ts";

const encoder = new TextEncoder();

function makeCliHandle(output: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_020),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(output.code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: output.stdout ? Stream.succeed(encoder.encode(output.stdout)) : Stream.empty,
    stderr: output.stderr ? Stream.succeed(encoder.encode(output.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeMemoryCredentials(
  options: {
    readonly failRemove?: boolean;
    readonly initial?: Uint8Array;
    readonly bindingKey?: string;
  } = {},
): {
  readonly credentials: ProviderCredentials;
  readonly writes: Array<Uint8Array>;
  readonly removes: () => number;
} {
  let stored: Uint8Array | undefined = options.initial;
  let removeCount = 0;
  const writes: Array<Uint8Array> = [];
  return {
    writes,
    removes: () => removeCount,
    credentials: {
      binding: { owner: "t3", key: options.bindingKey ?? "kiro:test" },
      get: Effect.sync(() => Option.fromNullishOr(stored)),
      set: (value) =>
        Effect.sync(() => {
          stored = value;
          writes.push(value);
        }),
      remove: options.failRemove
        ? Effect.fail(new ProviderCredentialError({ operation: "remove", cause: new Error("io") }))
        : Effect.sync(() => {
            removeCount++;
            stored = undefined;
          }),
    },
  };
}

function makeKiroDriverLayer(input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly credentialsByInstance?: ReadonlyMap<string, ProviderCredentials>;
}) {
  const stores = new Map<string, ProviderCredentials>(input.credentialsByInstance);
  const host: ProviderHost.ProviderHost["Service"] = {
    paths: {
      cwd: "/tmp/kiro-test",
      baseDir: "/tmp/kiro-test",
      stateDir: "/tmp/kiro-test/state",
      providerStatusCacheDir: "/tmp/kiro-test/cache",
      attachmentsDir: "/tmp/kiro-test/attachments",
    },
    settings: {
      get: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        enableProviderUpdateChecks: false,
      }),
      withSnapshot: (use) =>
        use({
          ...DEFAULT_SERVER_SETTINGS,
          enableProviderUpdateChecks: false,
        }),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(false),
    awaitServerReady: Effect.never,
    resolveAttachmentPath: () => null,
    credentials: (_namespace, bindingId) =>
      Effect.sync(() => {
        const existing = stores.get(bindingId);
        if (existing) return existing;
        const created = makeMemoryCredentials({ bindingKey: `kiro:${bindingId}` }).credentials;
        stores.set(bindingId, created);
        return created;
      }),
    compatibility: noCompatibilityPolicy,
  };
  return Layer.mergeAll(
    FileSystem.layerNoop({}),
    Path.layer,
    IdAllocator.layer,
    McpProviderSessions.layer,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
    Layer.succeed(ProviderHost.ProviderHost, host),
  ).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));
}

describe("KiroDriver", () => {
  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  it("extracts Kiro file-change approval details from _meta.kiro.files and consent resources", () => {
    const turnReview = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "turn_approval_1",
        status: "pending" as const,
        title: "Review changes",
      },
      options: [{ optionId: "accept", name: "Accept changes", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [
            { path: "/repo/a.ts", toolCallId: "tool-1" },
            { path: "file:///repo/a.ts", toolCallId: "tool-1" },
            { path: "/repo/b.ts", toolCallId: "tool-2" },
          ],
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(turnReview, parsePermissionRequest(turnReview)), {
      requestKind: "file-change",
      prompt: "/repo/a.ts\n/repo/b.ts",
    });

    const consentOnly = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-1", status: "pending" as const, title: "Write File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(consentOnly, parsePermissionRequest(consentOnly)), {
      requestKind: "file-change",
      prompt: "probe.txt",
    });

    const kindlessWriteWithPath = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-2",
        status: "pending" as const,
        title: "Write File",
        rawInput: { path: "probe.txt" },
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    const parsedKindlessWrite = parsePermissionRequest(kindlessWriteWithPath);
    const kindlessPresentation = kiroApprovalPresentation(
      kindlessWriteWithPath,
      parsedKindlessWrite,
    );
    assert.deepEqual(kindlessPresentation, {
      requestKind: "file-change",
      prompt: "probe.txt",
    });
    assert.equal(kindlessPresentation?.prompt ?? parsedKindlessWrite.detail, "probe.txt");

    const kindlessReadWithWhitespace = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-3", status: "pending" as const, title: "Read File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: " notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        kindlessReadWithWhitespace,
        parsePermissionRequest(kindlessReadWithWhitespace),
      ),
      {
        requestKind: "file-read",
        prompt: "Read  notes.md ",
      },
    );

    const typedReadWithTrailingWhitespace = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-4",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        typedReadWithTrailingWhitespace,
        parsePermissionRequest(typedReadWithTrailingWhitespace),
      ),
      {
        prompt: "Read notes.md ",
      },
    );

    const typedReadWithMultiplePaths = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-5",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "/repo/a.ts" },
        },
      },
    };
    const parsedMultiRead = parsePermissionRequest(typedReadWithMultiplePaths);
    const multiReadPresentation = kiroApprovalPresentation(
      typedReadWithMultiplePaths,
      parsedMultiRead,
    );
    assert.equal(
      multiReadPresentation?.prompt ?? parsedMultiRead.detail,
      "Read /repo/a.ts\nRead /repo/b.ts",
    );
    assert.isUndefined(multiReadPresentation);

    const commandSubjectWithConsent = {
      sessionId: "sess-1",
      subject: { type: "command" as const, command: "git status --short", cwd: "/repo" },
      toolCall: {
        toolCallId: "tool-6",
        status: "pending" as const,
        title: "Run command",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "execute_bash",
          consent: { capability: "execute_bash", resource: "stale-resource" },
        },
      },
    };
    const parsedCommandSubject = parsePermissionRequest(commandSubjectWithConsent);
    const commandSubjectPresentation = kiroApprovalPresentation(
      commandSubjectWithConsent,
      parsedCommandSubject,
    );
    assert.equal(
      commandSubjectPresentation?.prompt ?? parsedCommandSubject.detail,
      "git status --short",
    );
    assert.isUndefined(commandSubjectPresentation);
  });

  it.effect(
    "preserves inherited KIRO_API_KEY without mutating host env and isolates instance and stored keys",
    () => {
      const hostEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        HOME: "/home/alice",
        KIRO_API_KEY: "host-inherited-key",
      };
      return Effect.gen(function* () {
        const whoamiApiKeys: Array<string | undefined> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
          if (args === "--version") {
            return Effect.succeed(makeCliHandle({ stdout: "kiro-cli 2.27.0\n", code: 0 }));
          }
          if (args === "whoami --format json") {
            const rawApiKey = ChildProcess.isStandardCommand(command)
              ? command.options.env?.KIRO_API_KEY
              : undefined;
            whoamiApiKeys.push(typeof rawApiKey === "string" ? rawApiKey : undefined);
            return Effect.succeed(
              makeCliHandle({ stdout: '{"accountType":"ApiKey","email":null}\n', code: 0 }),
            );
          }
          if (args === "chat --list-models --format json") {
            return Effect.succeed(makeCliHandle({ stdout: '{"models":[]}\n', code: 0 }));
          }
          return Effect.succeed(makeCliHandle({ code: 1 }));
        });
        const storedId = ProviderInstanceId.make("kiro-stored");
        const storedStore = makeMemoryCredentials({
          bindingKey: `kiro:${storedId}`,
          initial: encoder.encode(JSON.stringify({ kiroApiKey: "stored-instance-key" })),
        });
        const layer = makeKiroDriverLayer({
          spawner,
          credentialsByInstance: new Map([[storedId, storedStore.credentials]]),
        });

        const context = yield* Layer.build(layer);

        const inheritedInstance = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-inherited"),
          displayName: "Kiro Inherited",
          environment: [],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context));

        const overrideInstance = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-override"),
          displayName: "Kiro Override",
          environment: [{ name: "KIRO_API_KEY", value: "instance-override-key", sensitive: true }],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context));

        const storedInstance = yield* KiroDriver.create({
          instanceId: storedId,
          displayName: "Kiro Stored",
          environment: [{ name: "KIRO_API_KEY", value: "ignored-by-stored", sensitive: true }],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context));

        yield* inheritedInstance.snapshot.refresh;
        yield* overrideInstance.snapshot.refresh;
        yield* storedInstance.snapshot.refresh;
        yield* inheritedInstance.snapshot.refresh;

        assert.deepEqual(whoamiApiKeys, [
          "host-inherited-key",
          "instance-override-key",
          "stored-instance-key",
          "host-inherited-key",
        ]);
        yield* storedInstance.auth!.logout(Effect.die("Unexpected shared logout"), Effect.void);
        assert.strictEqual(storedStore.removes(), 1);
        assert.deepEqual(whoamiApiKeys.slice(4), ["ignored-by-stored"]);
        assert.strictEqual(hostEnv.KIRO_API_KEY, "host-inherited-key");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, "/home/alice"),
        Effect.provideService(HostProcess.Environment, hostEnv),
      );
    },
  );

  it.effect(
    "shares native CLI credentialBinding across instances, invalidates in memory, and refreshes siblings after native logout",
    () =>
      Effect.gen(function* () {
        let loggedOut = false;
        const whoamiCalls: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
          const xdg = ChildProcess.isStandardCommand(command)
            ? command.options.env?.XDG_DATA_HOME
            : undefined;
          if (args === "--version") {
            return Effect.succeed(makeCliHandle({ stdout: "kiro-cli 2.27.0\n", code: 0 }));
          }
          if (args === "logout") {
            loggedOut = true;
            return Effect.succeed(makeCliHandle({ stdout: "Signed out.\n", code: 0 }));
          }
          if (args === "whoami --format json") {
            whoamiCalls.push(typeof xdg === "string" ? xdg : "default");
            return Effect.succeed(
              loggedOut
                ? makeCliHandle({ stdout: '{"account":null}\n', code: 1 })
                : makeCliHandle({
                    stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n',
                    code: 0,
                  }),
            );
          }
          if (args === "chat --list-models --format json") {
            return Effect.succeed(makeCliHandle({ stdout: '{"models":[]}\n', code: 0 }));
          }
          return Effect.succeed(makeCliHandle({ code: 1 }));
        });
        const context = yield* Layer.build(makeKiroDriverLayer({ spawner }));

        const first = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-a"),
          displayName: "Kiro A",
          environment: [],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context));
        const second = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-b"),
          displayName: "Kiro B",
          environment: [],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context));
        const isolated = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-isolated"),
          displayName: "Kiro Isolated",
          environment: [{ name: "XDG_DATA_HOME", value: "/tmp/kiro-other", sensitive: false }],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context));

        assert.strictEqual(first.auth?.credentialBinding?.owner, "provider");
        assert.deepEqual(first.auth?.credentialBinding, second.auth?.credentialBinding);
        assert.notStrictEqual(
          first.auth?.credentialBinding?.key,
          isolated.auth?.credentialBinding?.key,
        );
        assert.isDefined(second.auth?.invalidate);
        // Pre-mutation invalidate stays purely in-memory without spawning CLI probes.
        yield* second.auth!.invalidate!;
        assert.deepEqual(whoamiCalls, []);
        const invalidatedState = yield* second
          .auth!.subscribe("session-1")
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(invalidatedState.phase, "idle");
        assert.strictEqual(invalidatedState.message, "This provider's shared sign-in changed.");

        // After native logout completes, siblings sharing the binding refresh post-mutation.
        yield* first.auth!.logout(Effect.void);
        assert.deepEqual(whoamiCalls, ["default", "default"]);
        assert.strictEqual((yield* first.snapshot.getSnapshot).auth.status, "unauthenticated");
        assert.strictEqual((yield* second.snapshot.getSnapshot).auth.status, "unauthenticated");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, "/home/alice"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/usr/bin",
          HOME: "/home/alice",
        }),
      ),
  );

  it.effect(
    "blocks device-code sign-in and logout when KIRO_API_KEY is configured in instance or host env while allowing API-key sign-in",
    () =>
      Effect.gen(function* () {
        const spawnedAuthCommands: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
          if (args.startsWith("login") || args === "logout") {
            spawnedAuthCommands.push(args);
            return Effect.succeed(makeCliHandle({ stdout: "ok\n", code: 0 }));
          }
          if (args === "--version") {
            return Effect.succeed(makeCliHandle({ stdout: "kiro-cli 2.27.0\n", code: 0 }));
          }
          if (args === "whoami --format json") {
            return Effect.succeed(makeCliHandle({ stdout: '{"account":null}\n', code: 1 }));
          }
          if (args === "chat --list-models --format json") {
            return Effect.succeed(makeCliHandle({ stdout: '{"models":[]}\n', code: 0 }));
          }
          return Effect.succeed(makeCliHandle({ code: 1 }));
        });
        const context = yield* Layer.build(makeKiroDriverLayer({ spawner }));

        const instanceEnvConfigured = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-instance-env"),
          displayName: "Kiro Instance Env",
          environment: [{ name: "KIRO_API_KEY", value: "instance-env-key", sensitive: true }],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(
          Effect.provide(context),
          Effect.provideService(HostProcess.Environment, {
            PATH: "/usr/bin",
            HOME: "/home/alice",
          }),
        );

        const deviceCodeError = yield* Effect.flip(
          instanceEnvConfigured.auth!.start("session-1", Effect.void, "kiro-device-code"),
        );
        assert.strictEqual(deviceCodeError.operation, "start");
        assert.include(deviceCodeError.detail, "KIRO_API_KEY");

        const defaultMethodError = yield* Effect.flip(
          instanceEnvConfigured.auth!.start("session-1", Effect.void),
        );
        assert.strictEqual(defaultMethodError.operation, "start");

        const instanceLogoutError = yield* Effect.flip(
          instanceEnvConfigured.auth!.logout(Effect.void),
        );
        assert.strictEqual(instanceLogoutError.operation, "logout");
        assert.include(instanceLogoutError.detail, "KIRO_API_KEY");

        const apiKeyFlow = yield* instanceEnvConfigured.auth!.start(
          "session-1",
          Effect.void,
          "kiro-api-key",
        );
        assert.strictEqual(apiKeyFlow.phase, "waiting");
        assert.strictEqual(apiKeyFlow.credentialOwner, "t3");
        // Rejected logout must not cancel the active API-key flow.
        yield* Effect.flip(instanceEnvConfigured.auth!.logout(Effect.void));
        const stillWaiting = yield* instanceEnvConfigured
          .auth!.subscribe("session-1")
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(stillWaiting.phase, "waiting");
        assert.strictEqual(stillWaiting.flowId, apiKeyFlow.flowId);

        const hostEnv = {
          PATH: "/usr/bin",
          HOME: "/home/alice",
          KIRO_API_KEY: "host-env-key",
        };
        const hostEnvInherited = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-host-env"),
          displayName: "Kiro Host Env",
          environment: [],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context), Effect.provideService(HostProcess.Environment, hostEnv));

        const hostDeviceCodeError = yield* Effect.flip(
          hostEnvInherited.auth!.start("session-1", Effect.void, "kiro-device-code"),
        ).pipe(Effect.provideService(HostProcess.Environment, hostEnv));
        assert.strictEqual(hostDeviceCodeError.operation, "start");

        const hostLogoutError = yield* Effect.flip(hostEnvInherited.auth!.logout(Effect.void)).pipe(
          Effect.provideService(HostProcess.Environment, hostEnv),
        );
        assert.strictEqual(hostLogoutError.operation, "logout");

        const clearedEnvInstance = yield* KiroDriver.create({
          instanceId: ProviderInstanceId.make("kiro-cleared-env"),
          displayName: "Kiro Cleared Env",
          environment: [{ name: "KIRO_API_KEY", value: "", sensitive: true }],
          enabled: true,
          config: KiroDriver.defaultConfig(),
        }).pipe(Effect.provide(context), Effect.provideService(HostProcess.Environment, hostEnv));

        const loggedOut = yield* clearedEnvInstance
          .auth!.logout(Effect.void)
          .pipe(Effect.provideService(HostProcess.Environment, hostEnv));
        assert.strictEqual(loggedOut.phase, "idle");
        assert.deepEqual(spawnedAuthCommands, ["logout"]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.HomeDirectory, "/home/alice"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/usr/bin",
          HOME: "/home/alice",
        }),
      ),
  );
});

describe("KiroAuth", () => {
  const instanceId = ProviderInstanceId.make("kiro");
  const owner = "session-1";

  it.effect("strips KIRO_API_KEY and fails device-code login if no device code was announced", () =>
    Effect.gen(function* () {
      let capturedEnv: ChildProcess.CommandOptions["env"];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          capturedEnv = command.options.env;
        }
        return Effect.succeed(makeCliHandle({ stdout: "Already logged in.\n", code: 0 }));
      });
      const store = makeMemoryCredentials();
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin", KIRO_API_KEY: "secret-key" }),
        credentials: store.credentials,
        onCredentialsChanged: () => Effect.void,
        onAuthenticated: Effect.void,
        onSignedOut: Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      yield* auth.controller.start(owner, Effect.void, "kiro-device-code");
      const terminal = yield* auth.controller.subscribe(owner).pipe(
        Stream.filter(
          (state) =>
            state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.isUndefined(capturedEnv?.KIRO_API_KEY);
      assert.strictEqual(terminal.phase, "failed");
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("runs stopSessions before saving an API key and reverts to waiting on failure", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      let failStop = true;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeCliHandle({ code: 1, stdout: '{"account":null}\n' })),
      );
      const store = makeMemoryCredentials();
      const credentials: ProviderCredentials = {
        ...store.credentials,
        set: (value) =>
          Effect.sync(() => {
            events.push("set");
          }).pipe(Effect.andThen(store.credentials.set(value))),
      };
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
        credentials,
        onCredentialsChanged: () => Effect.void,
        onAuthenticated: Effect.void,
        onSignedOut: Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const stopSessions = Effect.suspend(() => {
        events.push("stopSessions");
        return failStop
          ? Effect.fail(
              new ProviderSetupError({
                instanceId,
                operation: "stopSessions",
                detail: "Active session running.",
              }),
            )
          : Effect.void;
      });
      const started = yield* auth.controller.start(
        owner,
        Effect.die("Unexpected shared stop"),
        "kiro-api-key",
        undefined,
        undefined,
        stopSessions,
      );
      assert.strictEqual(started.phase, "waiting");
      assert.isNotNull(started.flowId);
      assert.isNotNull(started.interaction);

      const error = yield* Effect.flip(
        auth.controller.respond!(owner, {
          instanceId,
          flowId: started.flowId!,
          interactionId: started.interaction!.id,
          response: { type: "credentials", values: { KIRO_API_KEY: "next-key" } },
        }),
      );
      assert.strictEqual(error.detail, "Active session running.");
      assert.deepEqual(events, ["stopSessions"]);
      assert.strictEqual(store.writes.length, 0);

      const waitingAgain = yield* auth.controller
        .subscribe(owner)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      assert.strictEqual(waitingAgain.phase, "waiting");
      assert.strictEqual(waitingAgain.message, "Active session running.");

      failStop = false;
      const done = yield* auth.controller.respond!(owner, {
        instanceId,
        flowId: started.flowId!,
        interactionId: started.interaction!.id,
        response: { type: "credentials", values: { KIRO_API_KEY: "next-key" } },
      });
      assert.strictEqual(done.phase, "succeeded");
      assert.deepEqual(events, ["stopSessions", "stopSessions", "set"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("fails logout when removing saved credentials fails", () =>
    Effect.gen(function* () {
      let spawned = false;
      let cleared = false;
      const spawner = ChildProcessSpawner.make(() => {
        spawned = true;
        return Effect.succeed(makeCliHandle({ code: 0 }));
      });
      const store = makeMemoryCredentials({
        failRemove: true,
        initial: encoder.encode(JSON.stringify({ kiroApiKey: "saved" })),
      });
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
        credentials: store.credentials,
        onCredentialsChanged: () =>
          Effect.sync(() => {
            cleared = true;
          }),
        onAuthenticated: Effect.void,
        onSignedOut: Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const error = yield* Effect.flip(auth.controller.logout(Effect.void));
      assert.strictEqual(error.operation, "logout");
      assert.isFalse(cleared);
      assert.isFalse(spawned);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("propagates kiro-cli logout failures and allows already-signed-out output", () =>
    Effect.gen(function* () {
      let attempt = 0;
      const spawner = ChildProcessSpawner.make(() => {
        attempt++;
        if (attempt === 1) {
          return Effect.succeed(makeCliHandle({ stderr: "network error\n", code: 1 }));
        }
        return Effect.succeed(makeCliHandle({ stderr: "You are not logged in.\n", code: 1 }));
      });
      const store = makeMemoryCredentials();
      let signedOutCalls = 0;
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
        credentials: store.credentials,
        onCredentialsChanged: () => Effect.void,
        onAuthenticated: Effect.void,
        onSignedOut: Effect.sync(() => {
          signedOutCalls++;
        }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const firstError = yield* Effect.flip(auth.controller.logout(Effect.void));
      assert.strictEqual(firstError.operation, "logout");
      assert.strictEqual(signedOutCalls, 0);
      assert.strictEqual(attempt, 1);

      const retried = yield* auth.controller.logout(Effect.void);
      assert.strictEqual(retried.phase, "idle");
      assert.strictEqual(attempt, 2);
      assert.strictEqual(signedOutCalls, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect(
    "clears saved API key credentials before onAuthenticated when device-code login succeeds",
    () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        let capturedEnv: ChildProcess.CommandOptions["env"];
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            capturedEnv = command.options.env;
          }
          return Effect.succeed(
            makeCliHandle({
              stdout: "Open https://auth.kiro.dev/device and enter code: ABCD-EFGH\n",
              code: 0,
            }),
          );
        });
        const store = makeMemoryCredentials({
          initial: encoder.encode(JSON.stringify({ kiroApiKey: "stale-api-key" })),
        });
        const credentials: ProviderCredentials = {
          ...store.credentials,
          remove: Effect.sync(() => {
            events.push("remove");
          }).pipe(Effect.andThen(store.credentials.remove)),
        };
        const auth = yield* makeKiroAuth({
          instanceId,
          binaryPath: "kiro-cli",
          readProcessEnv: Effect.succeed({ PATH: "/usr/bin", KIRO_API_KEY: "stale-api-key" }),
          credentials,
          onCredentialsChanged: (stored) =>
            Effect.sync(() => {
              events.push(`onCredentialsChanged:${stored === null ? "null" : "set"}`);
            }),
          onAuthenticated: Effect.sync(() => {
            events.push("onAuthenticated");
          }),
          onSignedOut: Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* auth.controller.start(owner, Effect.void, "kiro-device-code");
        const terminal = yield* auth.controller.subscribe(owner).pipe(
          Stream.filter(
            (state) =>
              state.phase === "succeeded" ||
              state.phase === "failed" ||
              state.phase === "cancelled",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

        assert.isUndefined(capturedEnv?.KIRO_API_KEY);
        assert.strictEqual(terminal.phase, "succeeded");
        assert.strictEqual(store.removes(), 1);
        assert.deepEqual(events, ["remove", "onCredentialsChanged:null", "onAuthenticated"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.provideService(HostProcess.Platform, "darwin"),
      ),
  );

  it.effect(
    "fails device-code login without calling onAuthenticated if clearing stored API key fails",
    () =>
      Effect.gen(function* () {
        let cleared = false;
        let authenticated = false;
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeCliHandle({
              stdout: "Open https://auth.kiro.dev/device and enter code: ABCD-EFGH\n",
              code: 0,
            }),
          ),
        );
        const store = makeMemoryCredentials({ failRemove: true });
        const auth = yield* makeKiroAuth({
          instanceId,
          binaryPath: "kiro-cli",
          readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
          credentials: store.credentials,
          onCredentialsChanged: () =>
            Effect.sync(() => {
              cleared = true;
            }),
          onAuthenticated: Effect.sync(() => {
            authenticated = true;
          }),
          onSignedOut: Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        yield* auth.controller.start(owner, Effect.void, "kiro-device-code");
        const terminal = yield* auth.controller.subscribe(owner).pipe(
          Stream.filter(
            (state) =>
              state.phase === "succeeded" ||
              state.phase === "failed" ||
              state.phase === "cancelled",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

        assert.strictEqual(terminal.phase, "failed");
        assert.isFalse(cleared);
        assert.isFalse(authenticated);
      }).pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.provideService(HostProcess.Platform, "darwin"),
      ),
  );

  it.effect(
    "publishes succeeded state even if respond is interrupted during post-lock completion",
    () =>
      Effect.gen(function* () {
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeCliHandle({ code: 1, stdout: '{"account":null}\n' })),
        );
        const store = makeMemoryCredentials();
        const onAuthenticatedStarted = yield* Deferred.make<void>();
        const auth = yield* makeKiroAuth({
          instanceId,
          binaryPath: "kiro-cli",
          readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
          credentials: store.credentials,
          onCredentialsChanged: () => Effect.void,
          onAuthenticated: Deferred.succeed(onAuthenticatedStarted, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
          onSignedOut: Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const started = yield* auth.controller.start(owner, Effect.void, "kiro-api-key");
        const respondFiber = yield* Effect.forkChild(
          auth.controller.respond!(owner, {
            instanceId,
            flowId: started.flowId!,
            interactionId: started.interaction!.id,
            response: { type: "credentials", values: { KIRO_API_KEY: "saved-key" } },
          }),
        );
        yield* Deferred.await(onAuthenticatedStarted);
        yield* Fiber.interrupt(respondFiber);

        const settled = yield* auth.controller
          .subscribe(owner)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(settled.phase, "succeeded");
        assert.isFalse(yield* auth.controller.isChangingCredentials!);
      }).pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.provideService(HostProcess.Platform, "darwin"),
      ),
  );

  it.effect(
    "publishes cancelled state when logout retires an active sign-in flow and then fails",
    () =>
      Effect.gen(function* () {
        const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeCliHandle({ code: 0 })));
        const store = makeMemoryCredentials({
          failRemove: true,
          initial: encoder.encode(JSON.stringify({ kiroApiKey: "saved" })),
        });
        const auth = yield* makeKiroAuth({
          instanceId,
          binaryPath: "kiro-cli",
          readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
          credentials: store.credentials,
          onCredentialsChanged: () => Effect.void,
          onAuthenticated: Effect.void,
          onSignedOut: Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const started = yield* auth.controller.start(owner, Effect.void, "kiro-api-key");
        assert.strictEqual(started.phase, "waiting");
        assert.isNotNull(started.flowId);

        const error = yield* Effect.flip(auth.controller.logout(Effect.void));
        assert.strictEqual(error.operation, "logout");

        const settled = yield* auth.controller
          .subscribe(owner)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(settled.phase, "cancelled");
        assert.isNull(settled.flowId);
        assert.isNull(settled.interaction);
        assert.strictEqual(settled.message, "Kiro sign-in was cancelled.");
        assert.isFalse(yield* auth.controller.isChangingCredentials!);
      }).pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.provideService(HostProcess.Platform, "darwin"),
      ),
  );

  it.effect(
    "clears verifying state to idle when logout starts during post-lock respond verification and fails",
    () =>
      Effect.gen(function* () {
        const spawner = ChildProcessSpawner.make(() =>
          Effect.succeed(makeCliHandle({ code: 1, stdout: '{"account":null}\n' })),
        );
        const store = makeMemoryCredentials({ failRemove: true });
        const onAuthenticatedStarted = yield* Deferred.make<void>();
        const releaseOnAuthenticated = yield* Deferred.make<void>();
        const auth = yield* makeKiroAuth({
          instanceId,
          binaryPath: "kiro-cli",
          readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
          credentials: store.credentials,
          onCredentialsChanged: () => Effect.void,
          onAuthenticated: Deferred.succeed(onAuthenticatedStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseOnAuthenticated)),
          ),
          onSignedOut: Effect.void,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const started = yield* auth.controller.start(owner, Effect.void, "kiro-api-key");
        const respondFiber = yield* Effect.forkChild(
          auth.controller.respond!(owner, {
            instanceId,
            flowId: started.flowId!,
            interactionId: started.interaction!.id,
            response: { type: "credentials", values: { KIRO_API_KEY: "saved-key" } },
          }),
        );
        yield* Deferred.await(onAuthenticatedStarted);

        const verifying = yield* auth.controller
          .subscribe(owner)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(verifying.phase, "verifying");

        const error = yield* Effect.flip(auth.controller.logout(Effect.void));
        assert.strictEqual(error.operation, "logout");

        const afterFailedLogout = yield* auth.controller
          .subscribe(owner)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(afterFailedLogout.phase, "idle");
        assert.isNull(afterFailedLogout.flowId);
        assert.isNull(afterFailedLogout.message);

        yield* Deferred.succeed(releaseOnAuthenticated, undefined);
        yield* Fiber.await(respondFiber);

        const afterRespond = yield* auth.controller
          .subscribe(owner)
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
        assert.strictEqual(afterRespond.phase, "idle");
        assert.isNull(afterRespond.flowId);
        assert.isNull(afterRespond.message);
        assert.isFalse(yield* auth.controller.isChangingCredentials!);
      }).pipe(
        Effect.scoped,
        Effect.provide(SecureRandom.layerWebCrypto),
        Effect.provideService(HostProcess.Platform, "darwin"),
      ),
  );
});
