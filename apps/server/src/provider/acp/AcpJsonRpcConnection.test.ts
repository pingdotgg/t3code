// oxlint-disable effecttsgo/node-builtin-import -- resolves the fixture agent script at module load and reads its request log from a temp dir
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as AcpSessionRuntime from "@t2code/provider-acp/server/AcpSessionRuntime";
import { AgentScope } from "@t2code/shared/AgentScope";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");
const mockAgentCommand = process.execPath;
const mockAgentArgs = [mockAgentPath];
const mockRuntimeOptions = {
  spawn: { command: mockAgentCommand, args: mockAgentArgs },
  cwd: process.cwd(),
  clientInfo: { name: "t2-test", version: "0.0.0" },
  authMethodId: "test",
} satisfies AcpSessionRuntime.AcpSessionRuntimeOptions;

// The spawner extends the real process environment, so the test must set it there.
const setProcessEnv = (name: string, value: string) => {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
};

const isPromptStarted = (event: AcpSessionRuntime.AcpSessionRequestLogEvent) =>
  event.method === "session/prompt" && event.status === "started";

const isOutgoing = (tag: string) => (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
  event.direction === "outgoing" &&
  event.stage === "decoded" &&
  typeof event.payload === "object" &&
  event.payload !== null &&
  Reflect.get(event.payload, "tag") === tag;

// The methods the mock agent read, in order, keeping only the given ones.
const readReceived = (requestLogPath: string, methods: ReadonlyArray<string>) =>
  NodeFS.readFileSync(requestLogPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { readonly method?: string }).method)
    .filter((method) => method !== undefined && methods.includes(method));

// Prompts, then cancels while the prompt is held on its way out: in its started request record,
// in its outgoing protocol log record, or by its fiber yielding every few operations. The cancel
// comes on dispatch or from inside the held record. Returns the prompt's exit
// and the order in which the agent read the prompt, the cancel and the request that ends it.
const promptThenCancel = (input: {
  readonly cancelBehavior: "interrupt" | "wait-for-prompt";
  readonly holdPrompt: {
    readonly in: "request-log" | "protocol-log" | "scheduler";
    readonly cancelOn: "dispatch" | "log";
  };
}) =>
  Effect.gen(function* () {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-runtime-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true })),
    );
    const requestLogPath = NodePath.join(tempDir, "requests.ndjson");
    const { holdPrompt } = input;
    const promptHeld = yield* Deferred.make<void>();
    const promptReleased = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(promptReleased, undefined));
    const testScope = yield* Scope.Scope;
    const runtimeMade = yield* Deferred.make<AcpSessionRuntime.AcpSessionRuntime["Service"]>();
    const cancelledFromLog = yield* Deferred.make<Fiber.Fiber<void, EffectAcpErrors.AcpError>>();
    const hold = (
      holdPrompt.cancelOn === "log"
        ? Deferred.await(runtimeMade).pipe(
            Effect.flatMap((made) =>
              made.cancel.pipe(Effect.forkIn(testScope, { startImmediately: true })),
            ),
            Effect.flatMap((fiber) => Deferred.succeed(cancelledFromLog, fiber)),
          )
        : Effect.void
    ).pipe(
      Effect.andThen(Deferred.succeed(promptHeld, undefined)),
      Effect.andThen(Deferred.await(promptReleased)),
    );
    const runtime = yield* AcpSessionRuntime.make({
      ...mockRuntimeOptions,
      spawn: {
        ...mockRuntimeOptions.spawn,
        env: {
          T2_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1",
          T2_ACP_REQUEST_LOG_PATH: requestLogPath,
        },
      },
      cancelBehavior: input.cancelBehavior,
      interruptPromptOnCancel: false,
      protocolLogging: {
        logOutgoing: holdPrompt.in === "protocol-log",
        logger: (event) => (isOutgoing("session/prompt")(event) ? hold : Effect.void),
      },
      requestLogger: (event) =>
        holdPrompt.in === "request-log" && isPromptStarted(event) ? hold : Effect.void,
    });
    yield* Deferred.succeed(runtimeMade, runtime);
    const cancelReceived = yield* Deferred.make<void>();
    yield* runtime.getEvents().pipe(
      Stream.runForEach((event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined);
        }
        if (event._tag === "ThoughtDelta" && event.text === "native-cancel-received") {
          return Deferred.succeed(cancelReceived, undefined);
        }
        return Effect.void;
      }),
      Effect.forkChild,
    );
    yield* runtime.start();
    const dispatched = yield* Deferred.make<void>();
    const prompt = yield* runtime
      .prompt({ prompt: [{ type: "text", text: "first" }] }, { dispatched })
      .pipe(
        holdPrompt.in === "scheduler"
          ? Effect.provideService(Scheduler.MaxOpsBeforeYield, 3)
          : (effect) => effect,
        Effect.forkChild,
      );
    // A round trip: whatever was queued before it reaches the agent first.
    const roundTrip = runtime.request("_test/environment", {});
    let cancel: Fiber.Fiber<void, EffectAcpErrors.AcpError>;
    if (holdPrompt.in === "scheduler") {
      yield* Deferred.await(dispatched);
      cancel = yield* runtime.cancel.pipe(Effect.forkChild({ startImmediately: true }));
    } else {
      yield* Deferred.await(promptHeld);
      if (holdPrompt.cancelOn === "dispatch") {
        cancel = yield* Deferred.await(dispatched).pipe(
          Effect.andThen(runtime.cancel),
          Effect.forkChild({ startImmediately: true }),
        );
      } else {
        cancel = yield* Deferred.await(cancelledFromLog);
      }
      yield* roundTrip;
      yield* Deferred.succeed(promptReleased, undefined);
    }
    yield* Deferred.await(cancelReceived);
    yield* runtime.request("_test/finish-cancel", {});
    // The agent answers it only after reading every earlier line.
    yield* roundTrip;
    const received = readReceived(requestLogPath, [
      "session/prompt",
      "session/cancel",
      "_test/finish-cancel",
    ]);
    const promptExit = yield* Fiber.await(prompt);
    yield* Fiber.join(cancel);
    return { received, promptExit };
  }).pipe(Effect.scoped);

describe("AcpSessionRuntime", () => {
  it.effect.each(["session/new", "session/resume"] as const)(
    "buffers root metadata while %s startup is still pending",
    (setupMethod) =>
      Effect.gen(function* () {
        const setupReplied = yield* Deferred.make<void>();
        const allowStartup = yield* Deferred.make<void>();
        const events: Array<AcpSessionRuntime.AcpSessionRuntimeEvent> = [];
        const runtime = yield* AcpSessionRuntime.make({
          ...mockRuntimeOptions,
          ...(setupMethod === "session/resume"
            ? {
                spawn: {
                  ...mockRuntimeOptions.spawn,
                  env: { T2_ACP_SESSION_LIFECYCLE: "1" },
                },
                resumeSessionId: "mock-session-1",
                resumeMethod: "resume" as const,
              }
            : {}),
          requestLogger: (event) =>
            event.method === setupMethod && event.status === "succeeded"
              ? Deferred.succeed(setupReplied, undefined).pipe(
                  Effect.andThen(Deferred.await(allowStartup)),
                )
              : Effect.void,
        });
        yield* runtime.getEvents().pipe(
          Stream.runForEach((event) => {
            if (event._tag === "EventStreamBarrier") {
              return Deferred.succeed(event.acknowledge, undefined);
            }
            events.push(event);
            return Effect.void;
          }),
          Effect.forkChild,
        );
        const startup = yield* runtime.start().pipe(Effect.forkChild);
        yield* Deferred.await(setupReplied);
        yield* runtime.request("_test/startup-metadata", {});
        yield* Deferred.succeed(allowStartup, undefined);
        yield* Fiber.join(startup);
        yield* runtime.drainEvents;

        expect(events.map((event) => event._tag)).toEqual([
          "AvailableCommandsUpdated",
          "ConfigOptionsUpdated",
        ]);
        expect(events[0]).toMatchObject({
          availableCommands: [{ name: "plan", description: "Native command" }],
        });
        expect(yield* runtime.getModeState).toMatchObject({ currentModeId: "code" });
        expect(events[1]).toMatchObject({
          configOptions: yield* runtime.getConfigOptions,
        });
        expect(
          (yield* runtime.getConfigOptions).find((option) => option.category === "model"),
        ).toMatchObject({ currentValue: "gpt-5.4" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes model changes returned by a config request and live notifications", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make(mockRuntimeOptions);
      yield* runtime.start();
      const updates = yield* Stream.toPull(
        runtime.getEvents().pipe(Stream.filter((event) => event._tag === "ConfigOptionsUpdated")),
      );
      const selected = yield* runtime.setConfigOption("model", "composer-2");
      expect((yield* updates)[0]?.configOptions).toEqual(selected.configOptions);
      yield* runtime.request("_test/startup-metadata", {});
      expect((yield* updates)[0]?.configOptions).toEqual(yield* runtime.getConfigOptions);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for native cancellation and drains final updates before another prompt", () =>
    Effect.gen(function* () {
      const toolStarted = yield* Deferred.make<void>();
      const cancelReceived = yield* Deferred.make<void>();
      const updates: Array<EffectAcpSchema.SessionUpdate> = [];
      let promptRequests = 0;
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: { T2_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
        },
        cancelBehavior: "wait-for-prompt",
        requestLogger: (event) =>
          Effect.sync(() => {
            if (event.method === "session/prompt" && event.status === "started")
              promptRequests += 1;
          }),
      });
      yield* runtime.getEvents().pipe(
        Stream.runForEach((event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined)
            : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* runtime.handleSessionUpdate(({ update }) => {
        updates.push(update);
        if (update.sessionUpdate === "tool_call_update" && update.status === "in_progress") {
          return Deferred.succeed(toolStarted, undefined).pipe(Effect.asVoid);
        }
        if (update.sessionUpdate === "agent_thought_chunk") {
          return Deferred.succeed(cancelReceived, undefined).pipe(Effect.asVoid);
        }
        return Effect.void;
      });
      yield* runtime.start();
      const prompt = yield* runtime
        .prompt({
          prompt: [{ type: "text", text: "first" }],
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(toolStarted);
      const cancellation = yield* runtime.cancel.pipe(Effect.forkChild);
      yield* Deferred.await(cancelReceived);
      const replacement = yield* runtime
        .prompt({
          prompt: [{ type: "text", text: "second" }],
        })
        .pipe(Effect.forkChild({ startImmediately: true }));

      expect(prompt.pollUnsafe()).toBeUndefined();
      expect(cancellation.pollUnsafe()).toBeUndefined();
      expect(promptRequests).toBe(1);
      yield* runtime.request("_test/finish-cancel", {});
      yield* Fiber.join(cancellation);

      expect(yield* Fiber.join(prompt)).toEqual({
        stopReason: "cancelled",
        _meta: { nativeCancel: true },
      });
      for (const update of [
        { toolCallId: "native-cancel-tool", status: "failed" },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Request cancelled." },
        },
      ]) {
        expect(updates).toContainEqual(expect.objectContaining(update));
      }
      expect(yield* Fiber.join(replacement)).toMatchObject({ stopReason: "end_turn" });
      expect(promptRequests).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an idle child exit and rejects later prompts", () =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<string>();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runtime = yield* AcpSessionRuntime.make(mockRuntimeOptions).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            spawner.spawn(command).pipe(
              Effect.map((child) =>
                ChildProcessSpawner.makeHandle({
                  ...child,
                  // Model an inherited pipe held open until detached work is stopped.
                  stdout: Stream.concat(
                    child.stdout,
                    Stream.fromEffect(Deferred.await(stopped)).pipe(Stream.drain),
                  ),
                }),
              ),
            ),
          ),
        ),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t2code-acp-test.scope" }),
          stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
        }),
      );
      yield* runtime.start();
      expect(yield* Deferred.isDone(stopped)).toBe(false);
      yield* runtime.notify("_test/exit", {});
      const events = yield* runtime.getEvents().pipe(Stream.take(1), Stream.runCollect);
      expect(yield* Deferred.await(stopped)).toBe("t2code-acp-test.scope");
      const event = events[0];
      expect(event).toMatchObject({ _tag: "ConnectionTerminated", error: { code: 19 } });
      if (event?._tag !== "ConnectionTerminated") return;
      expect(
        yield* runtime
          .prompt({
            prompt: [{ type: "text", text: "must not run" }],
          })
          .pipe(Effect.flip),
      ).toBe(event.error);
      expect(yield* runtime.start().pipe(Effect.flip)).toBe(event.error);
      expect(yield* runtime.initialize().pipe(Effect.flip)).toBe(event.error);
      expect(
        yield* runtime.request("_test/environment", {}).pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => undefined,
          }),
        ),
      ).toBe(event.error);
      expect(yield* runtime.notify("_test/exit", {}).pipe(Effect.flip)).toBe(event.error);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("retires a native runtime when its prompt caller is interrupted", () =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<void>();
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: { T2_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
        },
        cancelBehavior: "wait-for-prompt",
      });
      yield* runtime.start();
      const prompt = yield* runtime
        .prompt(
          {
            prompt: [{ type: "text", text: "first" }],
          },
          { dispatched },
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(dispatched);
      yield* Fiber.interrupt(prompt);
      const events = yield* runtime.getEvents().pipe(
        Stream.filter((event) => event._tag === "ConnectionTerminated"),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(events[0]).toMatchObject({
        error: { _tag: "AcpTransportError", method: "session/prompt" },
      });
      expect(
        yield* runtime
          .prompt({
            prompt: [{ type: "text", text: "must not run" }],
          })
          .pipe(Effect.flip),
      ).toBe(events[0]?.error);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails a pending request when the stderr handler rejects the runtime", () =>
    Effect.gen(function* () {
      const failure = new EffectAcpErrors.AcpTransportError({
        detail: "Sign in before continuing.",
        cause: undefined,
      });
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { T2_ACP_FLOOD_STDERR: "1" } },
        onStderr: () => Effect.fail(failure),
      });
      expect(yield* runtime.start().pipe(Effect.flip)).toBe(failure);
      const events = yield* runtime.getEvents().pipe(
        Stream.filter((event) => event._tag === "ConnectionTerminated"),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(events[0]?.error).toBe(failure);
      expect(yield* runtime.initialize().pipe(Effect.flip)).toBe(failure);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ name: "exit code", terminate: "process.exit(1)", code: 1, signal: undefined }])(
    "retains the $name and sanitized stderr when ACP exits before initialize",
    (testCase) =>
      Effect.gen(function* () {
        const runtime = yield* AcpSessionRuntime.make({
          ...mockRuntimeOptions,
          spawn: {
            command: process.execPath,
            args: [
              "-e",
              `process.stderr.write("Invalid project config: Unrecognized key in cli.json\\nAuthorization: Bearer secret-token-value\\n", () => { ${testCase.terminate}; });`,
            ],
          },
        });
        const error = yield* runtime.start().pipe(Effect.flip);
        assert.instanceOf(error, EffectAcpErrors.AcpProcessExitedError);
        expect(error.code).toBe(testCase.code);
        expect(error.signal).toBe(testCase.signal);
        expect(error).toMatchObject({
          pid: expect.any(Number),
          stderr:
            "Invalid project config: Unrecognized key in cli.json\nAuthorization: Bearer [redacted]",
        });
        expect(error.message).toBe(
          `${testCase.signal ? "ACP process exited after signal SIGTERM" : "ACP process exited with code 1"}\nInvalid project config: Unrecognized key in cli.json\nAuthorization: Bearer [redacted]`,
        );
        if (testCase.signal) {
          expect(error.cause).toMatchObject({
            reason: {
              module: "ChildProcess",
              method: "exitCode",
              cause: new Error("Process interrupted due to receipt of signal: 'SIGTERM'"),
            },
          });
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drains large stderr output and keeps auth-sized logging chunks", () =>
    Effect.gen(function* () {
      const lengths: Array<number> = [];
      for (const logStderr of [false, true]) {
        yield* Effect.gen(function* () {
          const runtime = yield* AcpSessionRuntime.make({
            ...mockRuntimeOptions,
            spawn: { ...mockRuntimeOptions.spawn, env: { T2_ACP_FLOOD_STDERR: "1" } },
            ...(logStderr
              ? {
                  onStderr: (text: string) =>
                    Effect.sync(() => {
                      lengths.push(text.length);
                    }),
                }
              : {}),
          });
          expect(yield* runtime.initialize()).toMatchObject({ protocolVersion: 2 });
        }).pipe(Effect.scoped);
      }
      expect(lengths.length).toBeGreaterThan(0);
      expect(Math.max(...lengths)).toBeGreaterThanOrEqual(16_384);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(32_768);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // A provided env is the complete child environment, as in OpenCodeRuntime; the AppImage
  // scrub deletes mount-only variables, which inheritance would put back.
  it.effect.each([{ label: "when extendEnv is unset", extendEnv: undefined }])(
    "does not restore ambient variables to a sanitized child environment $label",
    ({ extendEnv }) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => setProcessEnv("T2_ACP_RUNTIME_AMBIENT", "sentinel")),
          (restore) => Effect.sync(restore),
        );
        const runtime = yield* AcpSessionRuntime.make({
          ...mockRuntimeOptions,
          spawn: {
            command: process.execPath,
            args: mockAgentArgs,
            ...(extendEnv === undefined ? {} : { extendEnv }),
            env: { T2_ACP_RUNTIME_EXPLICIT: "kept" },
          },
        });
        yield* runtime.initialize();
        expect(yield* runtime.request("_test/environment", {})).toEqual({
          inherited: false,
          explicit: true,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("selects explicit or agent-managed authentication without choosing terminal auth", () => {
    const methods = [
      { id: "browser", name: "Browser", type: "terminal" as const },
      { id: "api-key", name: "API key", type: "agent" as const },
    ];

    expect(AcpSessionRuntime.selectAcpAgentAuthMethod(methods)?.id).toBe("api-key");
    expect(AcpSessionRuntime.selectAcpAgentAuthMethod(methods, "browser")?.id).toBe("browser");
    expect(AcpSessionRuntime.selectAcpAgentAuthMethod(methods, "missing")).toBeUndefined();
  });

  it.effect("prefers MCP-over-ACP only when the agent advertises that transport", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      const created = requestEvents.find(
        (event) => event.method === "session/new" && event.status === "started",
      );
      expect(created?.payload).toMatchObject({
        mcpServers: [{ type: "acp", name: "t2-code", serverId: "t2-code" }],
      });
      // This agent does not advertise additional directories, so the thread's other folders stay out.
      expect(created?.payload).not.toHaveProperty("additionalDirectories");
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: { T2_ACP_MCP_ACP: "1" },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          authMethodId: "test",
          mcpServers: [{ type: "stdio", name: "t2-code", command: "/usr/bin/node", args: [] }],
          acpMcpServers: [{ type: "acp", name: "t2-code", serverId: "t2-code" }],
          extraRoots: ["/tmp/t2-tracked"],
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  });

  // agy 1.5.22 advertises no mcpCapabilities, yet Antigravity threads must still reach the
  // user's HTTP MCP servers. Agents that did not opt in keep the strict ACP filter.
  it.effect.each([
    { verb: "keeps", acceptsUnadvertisedHttpMcp: true },
    { verb: "drops", acceptsUnadvertisedHttpMcp: undefined },
  ])(
    "$verb a user's HTTP MCP server for an agent that advertises no MCP transports",
    ({ acceptsUnadvertisedHttpMcp }) => {
      const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
      return Effect.gen(function* () {
        const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
        yield* runtime.start();

        const created = requestEvents.find(
          (event) => event.method === "session/new" && event.status === "started",
        );
        const names = (
          (created?.payload as { mcpServers?: ReadonlyArray<{ name: string }> } | undefined)
            ?.mcpServers ?? []
        ).map((server) => server.name);
        expect(names).toEqual(
          acceptsUnadvertisedHttpMcp ? ["t2-code", "better-auth"] : ["t2-code"],
        );
      }).pipe(
        Effect.provide(
          AcpSessionRuntime.layer({
            spawn: { command: mockAgentCommand, args: mockAgentArgs },
            cwd: process.cwd(),
            clientInfo: { name: "t2-test", version: "0.0.0" },
            authMethodId: "test",
            ...(acceptsUnadvertisedHttpMcp ? { acceptsUnadvertisedHttpMcp } : {}),
            mcpServers: [
              { name: "t2-code", command: "/usr/bin/node", args: [], env: [] },
              {
                type: "http",
                name: "better-auth",
                url: "https://mcp.better-auth.com/mcp",
                headers: [],
              },
            ],
            httpMcpServers: [
              { type: "http", name: "t2-code", url: "http://127.0.0.1:1/mcp", headers: [] },
              {
                type: "http",
                name: "better-auth",
                url: "https://mcp.better-auth.com/mcp",
                headers: [],
              },
            ],
            requestLogger: (event) =>
              Effect.sync(() => {
                requestEvents.push(event);
              }),
          }),
        ),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      );
    },
  );

  it.effect("supports v2 session deletion and secret-safe provider management", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      yield* runtime.deleteSession("native-session-1");
      expect((yield* runtime.listProviders).providers[0]).toMatchObject({
        providerId: "mock-provider",
        current: null,
      });
      yield* runtime.setProvider({
        providerId: "mock-provider",
        apiType: "openai",
        baseUrl: "https://api.example.test/v1",
        headers: { Authorization: "Bearer top-secret" },
      });
      expect((yield* runtime.listProviders).providers[0]?.current).toEqual({
        apiType: "openai",
        baseUrl: "https://api.example.test/v1",
      });
      yield* runtime.disableProvider("mock-provider");
      expect((yield* runtime.listProviders).providers[0]?.current).toBeNull();

      const setRequest = requestEvents.find(
        (event) => event.method === "providers/set" && event.status === "started",
      );
      expect(setRequest?.payload).toMatchObject({
        headers: { Authorization: "[redacted]" },
      });
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: { T2_ACP_V2_MANAGEMENT: "1" },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          authMethodId: "test",
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("does not authenticate when an advertised method is not required", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      expect(
        requestEvents.filter((event) => event.status === "started").map((event) => event.method),
      ).toEqual(["initialize", "session/new"]);
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: { T2_ACP_AUTH_METHOD_ID: "test" },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("authenticates explicitly typed v2 agent methods and retries session creation", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const started = yield* runtime.start();
      expect(started.sessionId).toBe("mock-session-1");
      expect(
        requestEvents.filter((event) => event.status === "started").map((event) => event.method),
      ).toEqual(["initialize", "session/new", "authenticate", "session/new"]);
      expect(
        requestEvents.filter(
          (event) => event.method === "session/new" && event.status === "failed",
        ),
      ).toHaveLength(1);
      expect(
        requestEvents.filter(
          (event) => event.method === "session/new" && event.status === "succeeded",
        ),
      ).toHaveLength(1);
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              T2_ACP_AUTH_METHOD_ID: "test",
              T2_ACP_REQUIRE_AUTH: "1",
            },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("can surface auth-required without authenticating during discovery", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    let advertisedAuthMethodName: string | undefined;
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const result = yield* Effect.result(runtime.start());

      expect(Result.isFailure(result)).toBe(true);
      expect(advertisedAuthMethodName).toBe("Mock agent authentication");
      expect(
        requestEvents.filter((event) => event.status === "started").map((event) => event.method),
      ).toEqual(["initialize", "session/new"]);
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authenticateOnAuthRequired: false,
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              T2_ACP_AUTH_METHOD_ID: "test",
              T2_ACP_REQUIRE_AUTH: "1",
            },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          onInitialized: (initializeResult) =>
            Effect.sync(() => {
              advertisedAuthMethodName = initializeResult.authMethods?.[0]?.name;
            }),
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("drops session updates emitted for a child ACP session", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      const promptResult = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(promptResult).toMatchObject({ stopReason: "end_turn" });

      const events = Array.from(yield* Stream.runCollect(Stream.take(runtime.getEvents(), 1)));
      expect(events).toMatchObject([
        { _tag: "AvailableCommandsUpdated", availableCommands: [{ name: "root" }] },
      ]);
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          ...mockRuntimeOptions,
          spawn: {
            ...mockRuntimeOptions.spawn,
            env: { T2_ACP_EMIT_FOREIGN_SESSION_UPDATES: "1" },
          },
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  it.effect("supports negotiated ACP session list, fork, resume, and close methods", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const started = yield* runtime.start();
      expect(started.initializeResult.agentCapabilities?.sessionCapabilities).toMatchObject({
        list: {},
        fork: {},
        resume: {},
        close: {},
      });
      expect(started.initializeResult.agentCapabilities?.auth).toMatchObject({ logout: {} });

      const listed = yield* runtime.listSessions();
      expect(listed.sessions.map((session) => session.sessionId)).toEqual(["mock-session-1"]);

      const forked = yield* runtime.forkSession(started.sessionId);
      expect(forked.sessionId).toBe("mock-session-1-fork");
      yield* runtime.prompt({ prompt: [{ type: "text", text: "on fork" }] });

      const resumed = yield* runtime.resumeSession(started.sessionId);
      expect(resumed.sessionId).toBe("mock-session-1");
      yield* runtime.closeSession();
      yield* runtime.logout;

      expect(
        requestEvents.find(
          (event) => event.method === "session/prompt" && event.status === "started",
        )?.payload,
      ).toMatchObject({ sessionId: "mock-session-1-fork" });
      expect(
        requestEvents.filter((event) => event.status === "started").map((event) => event.method),
      ).toEqual(
        expect.arrayContaining([
          "session/list",
          "session/fork",
          "session/resume",
          "session/close",
          "logout",
        ]),
      );
      // Omitted roots clear an agent's stored ones, so every activation resends them.
      for (const method of ["session/new", "session/fork", "session/resume"]) {
        expect(
          requestEvents.find((event) => event.method === method && event.status === "started")
            ?.payload,
        ).toMatchObject({
          additionalDirectories: ["/tmp/t2-attachments", "/tmp/t2-tracked"],
          _meta: { negotiated: "0.0.0" },
        });
      }
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              T2_ACP_SESSION_LIFECYCLE: "1",
            },
          },
          additionalDirectories: ["/tmp/t2-attachments"],
          extraRoots: ["/tmp/t2-tracked"],
          sessionMeta: (initializeResult) => ({
            negotiated: initializeResult.agentInfo?.version ?? "none",
          }),
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });

  it.effect("lists sessions without creating a disposable session", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const listed = yield* runtime.listSessions();

      expect(listed.sessions).toHaveLength(1);
      expect(
        requestEvents.filter((event) => event.status === "started").map((event) => event.method),
      ).toEqual(["initialize", "session/list"]);
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: { T2_ACP_SESSION_LIFECYCLE: "1" },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t2-test", version: "0.0.0" },
          requestLogger: (event) =>
            Effect.sync(() => {
              requestEvents.push(event);
            }),
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    );
  });


  // regression: #3156 harden ACP resume with replay-idle load readiness
  it.effect("fails session startup when session/load returns an error", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const error = yield* runtime.start().pipe(Effect.flip);

      expect(error._tag).toBe("AcpRequestError");
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              T2_ACP_FAIL_LOAD_SESSION: "1",
            },
          },
          cwd: process.cwd(),
          resumeSessionId: "stale-session-id",
          clientInfo: { name: "t2-test", version: "0.0.0" },
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  // regression: #37106 prompt sent before session/load replied
  it.live("does not prompt before session/load replies after replay goes idle", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      const result = yield* runtime.prompt({
        prompt: [{ type: "text", text: "hi" }],
      });
      expect(result.stopReason).toBe("end_turn");
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              T2_ACP_EMIT_LOAD_REPLAY: "1",
              T2_ACP_LOAD_REPLY_DELAY_MS: "500",
              T2_ACP_REJECT_PROMPT_UNTIL_LOADED: "1",
            },
          },
          cwd: process.cwd(),
          resumeSessionId: "mock-session-1",
          clientInfo: { name: "t2-test", version: "0.0.0" },
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
    ),
  );

  it.live("treats replay idle as loaded when the agent opts in", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      const started = yield* runtime.start();

      expect(started.sessionSetupResult._meta).toMatchObject({
        t2SessionLoadReady: "replay_idle",
      });
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          authMethodId: "test",
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: {
              T2_ACP_EMIT_LOAD_REPLAY: "1",
              T2_ACP_LOAD_NEVER_REPLIES: "1",
            },
          },
          cwd: process.cwd(),
          resumeSessionId: "mock-session-1",
          sessionLoadReplayIdleGap: "50 millis",
          sessionLoadReplayIdleReadiness: true,
          clientInfo: { name: "t2-test", version: "0.0.0" },
        }),
      ),
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );


  it.effect("sends configured custom models the agent does not advertise", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-runtime-"));
    const requestLogPath = NodePath.join(tempDir, "requests.ndjson");
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
      yield* runtime.start();

      yield* runtime.setModel("cline-free/custom-model");
      const error = yield* runtime.setModel("unconfigured/model").pipe(Effect.flip);
      expect(error._tag).toBe("AcpRequestError");

      const sentModels = NodeFS.readFileSync(requestLogPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { method?: string; params?: { value?: unknown } })
        .filter((message) => message.method === "session/set_config_option")
        .map((message) => message.params?.value);
      expect(sentModels).toEqual(["cline-free/custom-model"]);
    }).pipe(
      Effect.provide(
        AcpSessionRuntime.layer({
          ...mockRuntimeOptions,
          spawn: {
            command: mockAgentCommand,
            args: mockAgentArgs,
            env: { T2_ACP_REQUEST_LOG_PATH: requestLogPath },
          },
          customModels: ["cline-free/custom-model"],
        }),
      ),
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  });

  it.effect("fails startup when the agent never answers initialize", () =>
    Effect.gen(function* () {
      const initializeSent = yield* Deferred.make<void>();
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        // A live child that reads stdin and never replies, like one stuck in disk sleep.
        spawn: { command: "node", args: ["-e", "process.stdin.resume()"] },
        requestLogger: (event) =>
          event.method === "initialize" && event.status === "started"
            ? Deferred.succeed(initializeSent, undefined)
            : Effect.void,
      });
      const startup = yield* runtime.start().pipe(Effect.forkChild);
      yield* Deferred.await(initializeSent);
      yield* TestClock.adjust("30 minutes");
      const exit = yield* Fiber.await(startup);
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );


});
