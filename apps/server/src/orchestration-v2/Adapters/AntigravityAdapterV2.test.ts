import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatFileAttachment,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  type AntigravityAdapterV2Options,
  type AntigravityAdapterV2RuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";

const flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  random: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.undefined,
});

function permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

describe("AntigravityAdapterV2 flavor", () => {
  it("keeps a successful subagent launch running until the parent turn becomes idle", () => {
    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: { rawOutput: "Started two agents." },
    });
    assert.equal(batch?.status, "running");
    assert.equal(batch?.prompt, "Started two agents.");
    assert.isNull(batch?.result);
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);

    // Permission prompts carry the launch; later updates for the same call do not.
    const launch = flavor.extractSubagentUpdate?.({
      toolCallId: "35bea692fa95447fbdae6333fec5515f",
      title: "Run invoke_subagent?",
      kind: "other",
      status: "pending",
      data: {
        rawInput: {
          Subagents: [{ TypeName: "research", Role: "Readme Reader", Prompt: "Read README.md" }],
        },
      },
    });
    assert.equal(launch?.title, "Readme Reader");
    assert.equal(launch?.prompt, "Read README.md");

    // agy 1.5.x auto-approves one subagent per call with a flat input.
    const single = flavor.extractSubagentUpdate?.({
      toolCallId: "call_16976942396429577770",
      title: "Run invoke_subagent",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Read README.md" },
      },
    });
    assert.equal(single?.status, "running");
    assert.equal(single?.title, "Codebase Researcher");
    assert.equal(single?.prompt, "Read README.md");
  });

  it("routes interaction_* permission requests to the question card", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.isDefined(question);
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        permissionRequest("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });

  it("keeps the question card to the agent's own options so a typed answer cannot be sent", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_2", [
        { optionId: "opt-main", name: "main", kind: "allow_once" },
        { optionId: "opt-dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.strictEqual(question?.question.allowCustomAnswer, false);
    assert.deepEqual(
      question?.question.options.map((option) => option.value),
      ["opt-main", "opt-dev"],
    );
    assert.deepEqual(question?.respond({ interaction_2: "opt-dev" }), {
      outcome: { outcome: "selected", optionId: "opt-dev" },
    });
  });

  it("shows each ask_question question as the question body, not the generic form message", () => {
    // agy's ask_question puts each question in its field's title, with no description,
    // and a generic count in the form message.
    const choice = (title: string) => ({
      type: "string",
      title,
      oneOf: [
        { const: "npm", title: "npm" },
        { const: "pnpm", title: "pnpm" },
      ],
    });
    const form = flavor.extractElicitationForm?.({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q0: choice("Which package manager should this new TypeScript project use?"),
          q0_other: { type: "string", title: "Other" },
          q1: choice("Which package manager should the docs site use?"),
          q1_other: { type: "string", title: "Other" },
        },
      },
    } as EffectAcpSchema.CreateElicitationRequest);
    assert.deepEqual(
      form?.questions.map((question) => question.question),
      [
        "Which package manager should this new TypeScript project use?",
        "Which package manager should the docs site use?",
      ],
    );
    for (const question of form?.questions ?? []) {
      assert.notStrictEqual(question.header, question.question);
    }
  });
});

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapterV2 compaction", () => {
  it.live.each([
    { nativeGoals: false, compact: false },
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-compact-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-compaction-test");
        const goalSupport = yield* Ref.make(false);
        const startupMilestone = yield* Deferred.make<void>();
        const consumeStartupCommands = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AVAILABLE_COMMANDS: compact ? "compact" : "",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime) => ({
                ...runtime,
                drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
                  Effect.andThen(runtime.drainEvents),
                ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartupCommands).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((command) => command.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
        });
        const threadId = ThreadId.make("thread-antigravity-compaction");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const opening = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-compaction"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartupCommands, undefined);
        const session = yield* Fiber.join(opening);
        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: compact ? ["compact"] : ["plan", "logout"],
          cwd: process.cwd(),
        });
        const compactThread = session.compactThread;
        assert.isDefined(compactThread);
        assert.equal(session.providerSession.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Compact the conversation.",
        });
        if (compact) {
          yield* compactThread!(turnInput);
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "compaction" &&
                event.turnItem.status === "completed",
            ),
          );
        } else {
          const error = yield* compactThread!(turnInput).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        const prompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt);
        assert.deepEqual(prompts, compact ? [[{ type: "text", text: "/compact" }]] : []);

        const goalEvents = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* session.startTurn({
          ...turnInput,
          message: { ...turnInput.message, text: "/goal Count to 3" },
        });
        const goals = Array.from(yield* Fiber.join(goalEvents)).flatMap((event) =>
          event.type === "provider_thread.updated" && event.providerThread.goal !== undefined
            ? [event.providerThread.goal]
            : [],
        );
        assert.deepEqual(
          goals,
          nativeGoals ? [{ objective: "Count to 3", status: "active" }, null] : [],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 profile MCP wait", () => {
  it.effect("Stop during the wait settles the prompt without sending it to agy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "mcp_config.json"),
        '{"mcpServers":{"slow":{"command":"x"}}}',
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const calls: Array<string> = [];
      const inner = {
        prompt: () =>
          Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
        cancel: Effect.sync(() => void calls.push("cancel")),
      } as unknown as RuntimeService;
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
        random: undefined as never,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      const dispatched = yield* Deferred.make<void>();
      const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
        startImmediately: true,
      });

      yield* runtime.cancel;

      assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(dispatched));
      assert.deepEqual(calls, ["cancel"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 session open", () => {
  it.effect.each([
    {
      name: "browser sign-in",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: undefined,
      }),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Connection closed",
        cause: undefined,
      }),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-sign-in");
      const error = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const crypto = yield* SecureRandom.SecureRandom;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const requests = (yield* fileSystem.readFileString(requestLog))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              params?: {
                clientCapabilities?: { fs?: unknown };
                clientInfo?: { name?: string };
                additionalDirectories?: unknown;
              };
            },
        );
      const initialize = requests.find((request) => request.method === "initialize");
      // agy runs shell commands from its lexicographically first root, so attachments
      // must reach it through client reads, never as an extra workspace root.
      assert.isUndefined(
        requests.find((request) => request.method === "session/new")?.params?.additionalDirectories,
      );
      assert.deepEqual(initialize?.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(initialize?.params?.clientInfo?.name, "t3-code");
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file reads");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");
      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      const sliced = yield* readTextFile(
        { sessionId: "mock-session-1", path: insidePath, line: 2, limit: 1 },
        context("fs/read_text_file"),
      );
      assert.equal(sliced.content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");
      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        const binaryRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: binaryPath },
          context("fs/read_text_file"),
        ).pipe(Effect.flip);
        assert.propertyVal(binaryRead, "code", -32602, `${name} is refused as binary`);
      }

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      const linkedRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: linkPath },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      const viaInsideLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: insideLink },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideLink.content, "inside");
      const relativeInside = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join("src", "inside.ts") },
        context("fs/read_text_file"),
      );
      assert.equal(relativeInside.content, "inside");
      const dotDotFile = path.join(workspace, "..notes.txt");
      yield* fileSystem.writeFileString(dotDotFile, "dotdot");
      const dotDotRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: dotDotFile },
        context("fs/read_text_file"),
      );
      assert.equal(dotDotRead.content, "dotdot");
      const relativeEscape = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.relative(workspace, outsideFile) },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(relativeEscape), "a relative path escaping cwd is denied");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: (request) =>
                Deferred.succeed(promptReceived, request).pipe(
                  Effect.andThen(runtime.prompt(request)),
                ),
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      agentCapabilities: {
                        ...started.initializeResult.agentCapabilities,
                        promptCapabilities: { image: true, audio: true, embeddedContext: true },
                      },
                    },
                  })),
                ),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const policyFor = (cwd: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [document],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((block) => block.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.include(JSON.stringify(sent.prompt), JSON.stringify(documentPath).slice(1, -1));
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 silent prompts", () => {
  // regression: #44286 agy finished the reply but never answered session/prompt
  it.effect("completes a silent prompt whose session log already records the finished reply", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-silent-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const appendStep = (type: number, status: number, payload: string) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
            .run(type, status, Buffer.from(payload));
        } finally {
          database.close();
        }
      };
      // USER_INPUT before the prompt, so the outcome check reads only this turn's steps.
      appendStep(14, 3, "Summarize the README.");
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const replied = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-silent-reply-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // The reply streams and the session log records it DONE; session/prompt never answers.
              prompt: (request, promptOptions) =>
                Effect.gen(function* () {
                  const fiber = yield* runtime
                    .prompt(request, promptOptions)
                    .pipe(Effect.forkChild);
                  yield* Deferred.await(promptOptions!.dispatched!);
                  yield* sessionUpdate!(
                    normalizeAntigravitySessionUpdate({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "The README describes T3 Code." },
                      },
                    }),
                  );
                  appendStep(15, 3, "The README describes T3 Code.");
                  yield* Deferred.succeed(replied, undefined);
                  return yield* Fiber.join(fiber);
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const threadId = ThreadId.make("thread-antigravity-silent-reply");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-reply"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const terminal = yield* session.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* session
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(replied);
      // Exactly the deadline: a longer jump would also fire the outcome check's own timeout.
      yield* TestClock.adjust("15 minutes");
      const ended = Option.getOrUndefined(yield* Fiber.join(terminal));
      assert.equal(
        ended?.type === "turn.terminal" && ended.status,
        "completed",
        ended?.type === "turn.terminal" ? ended.failure?.message : undefined,
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-antigravity-html-render"),
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer antigravity-html-render-token",
        browserToolsAvailable: true,
      });
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      // Long enough that Antigravity bounds the html the adapter sees.
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`);
      const report = { html: `<table>${rows.join("")}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.join("").replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const proxied = {
        html: "<p>Proxied chart</p>",
        title: "Proxied",
        height: 300,
      };
      let capturedMcpServers:
        | {
            readonly stdio: ReadonlyArray<EffectAcpSchema.McpServer>;
            readonly http: ReadonlyArray<EffectAcpSchema.McpServer>;
          }
        | undefined;
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          capturedMcpServers = {
            stdio: input.mcpServers ?? [],
            http: input.httpMcpServers ?? [],
          };
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy_acp_server 1.3/1.4 without a permission prompt: the call is
              // titled "Running <tool>" and completes with the step's summary
              // in place of the MCP result.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    ["published", report],
                    ["unpublished", { ...report, html: "<p>Costs</p>" }],
                    ["failed", failed],
                    ["error", errored],
                  ] as const;
                  for (const [toolCallId, rawInput] of calls) {
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
                  yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
                  yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
                  for (const [toolCallId, status] of [
                    ["unpublished", "completed"],
                    ["failed", "failed"],
                    ["published", "completed"],
                    ["published", "completed"],
                  ] as const) {
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status,
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "error",
                    status: "completed",
                    rawOutput: { result: { isError: true, content: [] } },
                  });
                  for (const [name, rawInput] of [
                    ["failed", failed],
                    ["error", errored],
                  ] as const) {
                    const toolCallId = `${name}-retry`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                    yield* mcpSessions.recordHtmlRender(threadId, rawInput, page(toolCallId));
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: name,
                      status: name === "failed" ? "failed" : "completed",
                      rawOutput:
                        name === "failed"
                          ? "Summary of failed"
                          : { result: { isError: true, content: [] } },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: { htmlRender: page("replacement") },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: "Summary of published",
                  });
                  // agy 1.5.8 titles the call with its MCP name and completes without any output.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "agy-1.5.8",
                    title: "Run mcp_t3-code_html_render",
                    kind: "other",
                    status: "in_progress",
                    rawInput: { ...telemetry, toolSummary: "Render telemetry" },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "agy-1.5.8",
                    status: "completed",
                  });
                  // Deferred-proxy calls wrap html_render inside `tool_call`.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "tool-call-proxy",
                    title: "Run mcp_t3-code_tool_call",
                    kind: "other",
                    status: "in_progress",
                    rawInput: {
                      name: "html_render",
                      arguments: proxied,
                      toolSummary: "Render proxied",
                    },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, proxied, page("tool-call-proxy"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tool-call-proxy",
                    status: "completed",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-html-render"),
          title: "Antigravity html_render",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-html-render"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-html-render"),
        rootNodeId: NodeId.make("node-antigravity-html-render"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-html-render"),
          text: "chart the revenue",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const tool = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        if (event?.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool") {
          return undefined;
        }
        const item = event.turnItem;
        return {
          status: item.status,
          toolName: item.toolName,
          page: htmlRenderFromToolItem(item),
          output: item.output,
        };
      };

      assert.deepEqual(tool("published"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: page("replacement"),
        output: { htmlRender: page("replacement") },
      });
      assert.deepEqual(tool("unpublished"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of unpublished",
      });
      assert.deepEqual(tool("failed"), {
        status: "failed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of failed",
      });
      assert.deepEqual(tool("error"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: [],
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "published" &&
          event.turnItem.status === "completed"
            ? [htmlRenderFromToolItem(event.turnItem)]
            : [],
        ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8", "tool-call-proxy"]) {
        assert.deepEqual(tool(name), {
          status: "completed",
          toolName: "t3-code.html_render",
          page: page(name),
          output: { htmlRender: page(name) },
        });
      }
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, failed), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, telemetry), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, proxied), undefined);
      assert.isDefined(capturedMcpServers);
      const stdioServer = capturedMcpServers!.stdio[0];
      const httpServer = capturedMcpServers!.http[0];
      const stdioEnv =
        stdioServer !== undefined && !("type" in stdioServer) ? (stdioServer.env ?? []) : [];
      const httpHeaders =
        httpServer !== undefined &&
        "type" in httpServer &&
        httpServer.type === "http" &&
        Array.isArray(httpServer.headers)
          ? httpServer.headers
          : [];
      assert.isTrue(
        stdioEnv.some(
          (entry) => entry.name === "T3_ACP_MCP_TOOL_EXPOSURE" && entry.value === "deferred-proxy",
        ),
      );
      assert.isTrue(
        httpHeaders.some(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "name" in entry &&
            entry.name === "t3-tool-exposure" &&
            "value" in entry &&
            entry.value === "deferred-proxy",
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers T3 MCP tool results across omitted outputs, replays, errors, and turn boundaries",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let promptIndex = 0;
        let turn1Epoch = 0;
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const inProgressText = "Streamed while running.";
        const lateText = "Confirmed on a later completion.";
        const lateErrorText = "Late explicit error.";
        const unfinishedText = "Still running when turn ended.";
        const largeShot = "A".repeat(12 * 1024 * 1024);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    promptIndex += 1;
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      sessionUpdate === undefined
                        ? Effect.die("the adapter must handle session updates")
                        : sessionUpdate(
                            normalizeAntigravitySessionUpdate({
                              sessionId: "mock-session-1",
                              update,
                            }),
                          );
                    const startTool = (
                      toolCallId: string,
                      toolName: string,
                      rawInput: Record<string, unknown>,
                    ) =>
                      send({
                        sessionUpdate: "tool_call",
                        toolCallId,
                        title: `Run mcp_t3-code_${toolName}`,
                        kind: "other",
                        status: "in_progress",
                        rawInput,
                      });
                    const updateTool = (
                      toolCallId: string,
                      status: "in_progress" | "completed" | "failed",
                      rawOutput?: unknown,
                    ) =>
                      send({
                        sessionUpdate: "tool_call_update",
                        toolCallId,
                        status,
                        ...(rawOutput === undefined ? {} : { rawOutput }),
                      });
                    const recordSend = (message: string) =>
                      mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message },
                        { sentMessage: message },
                      );

                    if (promptIndex === 2) {
                      // A Turn 1 handler finishing after Turn 1 closed must be rejected by epoch.
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message: unfinishedText },
                        { sentMessage: unfinishedText },
                        { epoch: turn1Epoch },
                      );
                      yield* startTool("turn2-leaked-check", "send_to_user", {
                        message: unfinishedText,
                      });
                      yield* updateTool("turn2-leaked-check", "completed", "Summary of turn 2");
                      return { stopReason: "end_turn" as const };
                    }

                    turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);

                    // agy 1.5.x adds toolSummary and omits output on completion, then may replay.
                    yield* startTool("send-empty", "send_to_user", {
                      message: statusUpdate,
                      toolSummary: "Send status update",
                    });
                    yield* recordSend(statusUpdate);
                    yield* updateTool("send-empty", "completed");
                    yield* updateTool("send-empty", "in_progress");
                    yield* updateTool("send-empty", "completed", "Summary replay");

                    // Streaming output during in_progress still drains on completion.
                    yield* startTool("send-streaming", "send_to_user", { message: inProgressText });
                    yield* recordSend(inProgressText);
                    yield* updateTool("send-streaming", "in_progress", {
                      sentMessage: inProgressText,
                    });
                    yield* updateTool("send-streaming", "completed", {
                      sentMessage: inProgressText,
                    });
                    yield* startTool("send-streaming-unpublished", "send_to_user", {
                      message: inProgressText,
                    });
                    yield* updateTool("send-streaming-unpublished", "completed");

                    // Explicit MCP error preserves diagnostic content across summary replays.
                    yield* startTool("send-errored", "send_to_user", { message: "Denied" });
                    yield* updateTool("send-errored", "completed", {
                      result: {
                        isError: true,
                        structuredContent: { sentMessage: "Denied" },
                        content: [{ type: "text", text: "Denied by policy" }],
                      },
                    });
                    yield* updateTool("send-errored", "completed", "Summary of denied");

                    // Initial miss -> late explicit success or error still drains its new record.
                    yield* startTool("send-late", "send_to_user", { message: lateText });
                    yield* updateTool("send-late", "completed");
                    yield* recordSend(lateText);
                    yield* updateTool("send-late", "completed", { sentMessage: lateText });
                    yield* startTool("send-late-unpublished", "send_to_user", {
                      message: lateText,
                    });
                    yield* updateTool("send-late-unpublished", "completed");

                    yield* startTool("send-late-error", "send_to_user", { message: lateErrorText });
                    yield* updateTool("send-late-error", "completed");
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "send_to_user",
                      { message: lateErrorText },
                      { isError: true },
                    );
                    yield* updateTool("send-late-error", "completed", {
                      result: { isError: true, content: [{ type: "text", text: "Denied late" }] },
                    });
                    yield* startTool("send-late-error-sibling", "send_to_user", {
                      message: lateErrorText,
                    });
                    yield* updateTool("send-late-error-sibling", "completed");

                    // Empty-input completion that misses still recovers once a later completion brings arguments,
                    // and replacing arguments on the same call ID re-matches against the new arguments.
                    yield* startTool("send-late-args", "send_to_user", {});
                    yield* recordSend("First args");
                    yield* updateTool("send-late-args", "completed");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "First args" },
                    });
                    yield* recordSend("Second args");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "Second args" },
                      rawOutput: "Summary of second",
                    });

                    // Bare failure without reported output must not consume a sibling call's cached result.
                    yield* startTool("send-bare-fail", "send_to_user", { message: "Shared ready" });
                    yield* startTool("send-bare-fail-sibling", "send_to_user", {
                      message: "Shared ready",
                    });
                    yield* recordSend("Shared ready");
                    yield* updateTool("send-bare-fail", "failed");
                    yield* updateTool("send-bare-fail-sibling", "completed");

                    // preview_recording_stop recovers its recording id.
                    yield* startTool("recording-stop", "preview_recording_stop", {
                      toolSummary: "Stop preview recording",
                    });
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "preview_recording_stop",
                      {},
                      { id: `${threadId}-rec-1` },
                    );
                    yield* updateTool("recording-stop", "completed");

                    // The agent offloads a screenshot and completes the call with no result.
                    yield* startTool("snapshot", "preview_snapshot", { includeImage: true });
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "preview_snapshot",
                      { includeImage: true },
                      { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
                    );
                    yield* updateTool("snapshot", "completed");

                    // Recovered screenshots stay with the turn, so their bytes are bounded.
                    for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
                      yield* startTool(`large-${tabId}`, "preview_snapshot", { tabId });
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "preview_snapshot",
                        { tabId },
                        { content: [{ type: "image", mimeType: "image/png", data: largeShot }] },
                      );
                      yield* updateTool(`large-${tabId}`, "completed");
                    }

                    // Unfinished call projected at turn end must not claim or leak to Turn 2.
                    yield* startTool("send-unfinished", "send_to_user", {
                      message: unfinishedText,
                    });
                    yield* recordSend(unfinishedText);

                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-mcp-result"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now,
                ordinal,
                modelSelection,
              }),
            );
            return Array.from(
              yield* session.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
          });
        const turn1Events = yield* runTurn(1);
        const turn2Events = yield* runTurn(2);
        const toolIn = (events: ReadonlyArray<(typeof turn1Events)[number]>, nativeId: string) => {
          const event = events.findLast(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? event.turnItem
            : undefined;
        };
        const tool = (nativeId: string) => toolIn(turn1Events, nativeId);

        const sendEmptyUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-empty" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          sendEmptyUpdates.map((update) => sentMessageFromToolItem(update)),
          [statusUpdate, statusUpdate],
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming")!), inProgressText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming-unpublished")!), undefined);
        const erroredUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-errored" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.strictEqual(erroredUpdates.length, 2);
        for (const update of erroredUpdates) {
          assert.strictEqual(compactDynamicToolOutput(update.output)?.isError, true);
          assert.include(JSON.stringify(update.output), "Denied by policy");
          assert.strictEqual(sentMessageFromToolItem(update), undefined);
        }
        assert.strictEqual(sentMessageFromToolItem(tool("send-late")!), lateText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-unpublished")!), undefined);
        const lateErrorSibling = tool("send-late-error-sibling");
        assert.isDefined(lateErrorSibling);
        assert.strictEqual(lateErrorSibling.status, "completed");
        assert.strictEqual(lateErrorSibling.output, undefined);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-args")!), "Second args");
        assert.strictEqual(
          sentMessageFromToolItem(tool("send-bare-fail-sibling")!),
          "Shared ready",
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-unfinished")!), undefined);
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn2Events, "turn2-leaked-check")!),
          undefined,
        );
        assert.strictEqual(
          previewRecordingIdFromToolItem(tool("recording-stop")!),
          `${threadId}-rec-1`,
        );
        assert.deepEqual(toolOutputImages(tool("snapshot")?.output), [
          { mimeType: "image/png", data: "AAAA" },
        ]);
        assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(instanceId));
        assert.deepEqual(
          ["tab-1", "tab-2", "tab-3"].map((tabId) =>
            toolOutputImages(tool(`large-${tabId}`)?.output).map((image) => image.data?.length),
          ),
          [[largeShot.length], [largeShot.length], [undefined]],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  /** The prompt launches one agy 1.5 subagent instead; its records live below this profile. */
  detachedChildProfile?: string,
  /** agy 1.5.11 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly onSteerPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly steerDispatchGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Finalization pauses here between marking the turn finalized and clearing it. */
    readonly finalizeGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Trailing transcript reads pause here while holding transcriptDrainPermit. */
    readonly trailingTranscriptGate?: {
      readonly armed: Ref.Ref<boolean>;
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      readonly reconcileChecked: Deferred.Deferred<void>;
    };
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const adapterOptions: AntigravityAdapterV2Options = {
    instanceId,
    selfInvocation,
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    makeRuntime: (input) => {
      terminate = input.onTermination;
      return makeAntigravityAcpRuntime({
        ...input,
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            T3_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { T3_ACP_AGENT_VERSION: steering.agentVersion }),
          },
        },
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.map((runtime): RuntimeService => ({
          ...runtime,
          cancel: Effect.sync(() => {
            cancels += 1;
          }),
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdate = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
              if (prompts.length > 1 && options?.steerDispatchGate !== undefined) {
                yield* Deferred.succeed(options.steerDispatchGate.reached, undefined);
                yield* Deferred.await(options.steerDispatchGate.release);
              }
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
                if (options?.onSteerPrompt !== undefined) {
                  const handled = yield* options.onSteerPrompt({
                    attempt: prompts.length - 1,
                    prompt: payload.prompt,
                    send,
                  });
                  if (handled !== undefined) return handled;
                }
                yield* Deferred.await(releaseSteer);
                return { stopReason: "end_turn" as const };
              }
              if (options?.initialToolCalls !== undefined) {
                for (const toolUpdate of options.initialToolCalls) {
                  yield* send(toolUpdate);
                }
              } else {
                yield* send(
                  detachedChildProfile === undefined
                    ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                    : {
                        sessionUpdate: "tool_call",
                        toolCallId: "call_research",
                        kind: "other",
                        title: "Run invoke_subagent",
                        status: "completed",
                        rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
                      },
                );
              }
              if (options?.skipInitialReply !== true) {
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "I'll render once the fetch finishes." },
                });
              }
              if (options?.skipInitialUsage !== true) yield* send(usage);
              if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
              return { stopReason: "end_turn" as const };
            }),
        })),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const finalizeGate = options?.finalizeGate;
  const trailingTranscriptGate = options?.trailingTranscriptGate;
  const baseFlavor =
    options === undefined
      ? undefined
      : makeAntigravityAcpAdapterFlavor({
          ...adapterOptions,
          random: crypto,
          fileSystem: yield* FileSystem.FileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
        });
  const adapter =
    baseFlavor === undefined
      ? yield* makeAntigravityAdapterV2(adapterOptions)
      : yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            ...(options?.hasPendingReply === undefined
              ? {}
              : { hasPendingReply: () => options.hasPendingReply!() }),
            ...(finalizeGate === undefined
              ? {}
              : {
                  executedModel: () =>
                    Deferred.succeed(finalizeGate.reached, undefined).pipe(
                      Effect.andThen(Deferred.await(finalizeGate.release)),
                      Effect.as(undefined),
                    ),
                }),
            ...(trailingTranscriptGate === undefined
              ? {}
              : {
                  ...(baseFlavor.readSubagentTranscript === undefined
                    ? {}
                    : {
                        readSubagentTranscript: (readInput) =>
                          Effect.gen(function* () {
                            if (
                              readInput.finalize &&
                              (yield* Ref.get(trailingTranscriptGate.armed))
                            ) {
                              yield* Ref.set(trailingTranscriptGate.armed, false);
                              yield* Deferred.succeed(trailingTranscriptGate.reached, undefined);
                              yield* Deferred.await(trailingTranscriptGate.release);
                            }
                            return yield* baseFlavor.readSubagentTranscript!(readInput);
                          }),
                      }),
                  ...(baseFlavor.subagentsOutlivingPrompt === undefined
                    ? {}
                    : {
                        subagentsOutlivingPrompt: (queryInput) =>
                          baseFlavor.subagentsOutlivingPrompt!(queryInput).pipe(
                            Effect.tap((working) =>
                              Effect.gen(function* () {
                                if (
                                  working.length > 0 &&
                                  (yield* Deferred.isDone(trailingTranscriptGate.reached))
                                ) {
                                  yield* Deferred.succeed(
                                    trailingTranscriptGate.reconcileChecked,
                                    undefined,
                                  );
                                }
                              }),
                            ),
                          ),
                      }),
                }),
          },
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: options?.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-antigravity-wake"),
        title: "Antigravity wake",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(continuation
          ? { createdBy: "agent" as const, creationSource: "provider" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    threadId,
    command,
    usage,
    offers,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    send,
    events,
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    cancels: () => cancels,
    prompts,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  // agy sets `IsDaemon` on a command it does not wait for. When it exits, the agent replies
  // with no prompt open.
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal, requestPermission } =
        yield* openSessionWithRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      const promptTerminal = (yield* throughTerminal).at(-1);
      assert.equal(promptTerminal?.type === "turn.terminal" && promptTerminal.status, "completed");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      // The agent can ask before the app has started the continuation run.
      const followUp = { toolCallId: "call_analyze", kind: "execute", title: "node analyze.mjs" };
      const permission = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "permission-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      assert.deepEqual(yield* Fiber.join(permission), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      // The model took 6.7 s to answer the finished command; the run must outlast that silence.
      yield* TestClock.adjust("10 seconds");
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const continuedTerminal = continued.at(-1);
      assert.equal(
        continuedTerminal?.type === "turn.terminal" && continuedTerminal.status,
        "completed",
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        ),
        "the reply belongs to the continuation run",
      );
      const finished = continued.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      assert.lengthOf(offers, 1, "one wake is one run");
    }).pipe(Effect.provide(layerSession)),
  );

  // Frames as agy 1.5.11 sent them for `run_command` with `WaitMsBeforeAsync`: the prompt returns
  // end_turn while the command runs, and the agent replies when the command finishes.
  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      // Progress keeps a command past the post-settle hold bound, which counts silence only.
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Here is the chart.", "the reply is part of the run");
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  // A command whose terminal update never arrives would hold the run in Working forever with
  // an empty pending list and a finished reply above Stop.
  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const { command, offers, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;

      // A running tool keeps the inactivity watchdog re-armed, so 20 silent minutes do not
      // settle this run on their own.
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "completed",
        "the bounded hold finalizes the turn instead of leaving it running forever",
      );
      assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
      assert.lengthOf(offers, 0, "a silent command produces no wake on its own");
      const commandItem = [...prompt, ...run].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isTrue(
        commandItem?.type === "turn_item.updated" && commandItem.turnItem.status === "completed",
        "the silent command is no longer left as live activity on a settled run",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a silent scheduled wake in its run past the command hold bound", () =>
    Effect.gen(function* () {
      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_schedule",
              kind: "other",
              title: "Run schedule",
              status: "in_progress",
              rawInput: { DurationSeconds: 3600, Prompt: "Continue the task" },
            },
          ],
        });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* TestClock.adjust("61 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_schedule",
        status: "completed",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Picked the task back up." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(
        JSON.stringify(run),
        "Picked the task back up.",
        "the wake reply stays in the run",
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an unanswered question open past the command hold bound", () =>
    Effect.gen(function* () {
      const { command, usage, send, startTurn, until, throughPromptSettled, requestPermission } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const question = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
          options: [
            { optionId: "3000", name: "3000", kind: "allow_once" },
            { optionId: "8080", name: "8080", kind: "allow_once" },
          ],
        },
        { requestId: "question-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("31 minutes");
      yield* Fiber.interrupt(question);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(JSON.stringify(run), "Here is the chart.", "the question kept the run open");
    }).pipe(Effect.provide(layerSession)),
  );

  // Command 2 finishes during reply 1; agy dequeues command 2 after reply 1's usage_update and
  // needs >3 s before streaming reply 2. Wait for reply 2 (bounded by the 2-minute quiet limit),
  // but still finalize at 3 s when both commands were batched into reply 1.
  it.effect.each([
    { case: "separate second wake", batched: false, stalls: false },
    { case: "batched into one wake reply", batched: true, stalls: false },
    { case: "stalled second wake hits quiet limit", batched: false, stalls: true },
  ])(
    "handles two parallel background commands finishing 500 ms apart ($case)",
    ({ batched, stalls }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-race-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd1 = {
          toolCallId: "call_gates",
          kind: "execute",
          title: "bin/gates back",
          rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
        } as const;
        const cmd2 = {
          toolCallId: "call_tests",
          kind: "execute",
          title: "bin/session test",
          rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
        } as const;
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
              { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;

        // Command 1 finishes and wakes the model.
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH task-1" })}\n`,
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd1,
          status: "completed",
          rawOutput: { output: "ok larastan", exit_code: 0 },
        });

        // 500 ms later, command 2 also finishes while reply 1 is still in flight.
        yield* TestClock.adjust("500 millis");
        yield* writeFile(
          generated("messages"),
          "msg-2.json",
          JSON.stringify({
            id: "msg-2",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-2",
          }),
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd2,
          status: "completed",
          rawOutput: { output: "34 passed", exit_code: 0 },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");

        // Reply 1 streams and ends with usage_update #1.
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: batched ? "gates and tests both passed." : "gates passed; waiting for tests.",
          },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("messages"),
          "read.json",
          JSON.stringify({ "msg-1": true, "msg-2": true }),
        );
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          (batched
            ? [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1 + task-2",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates and tests both passed.",
                }),
              ]
            : [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates passed; waiting for tests.",
                }),
                JSON.stringify({
                  step_index: 3,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-2",
                }),
              ]
          ).join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Advance past the 3-second debounce.
        yield* TestClock.adjust("3 seconds");
        if (batched) {
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.include(JSON.stringify(run), "gates and tests both passed.");
          assert.lengthOf(offers, 0);
          return;
        }

        // Pending wake for command 2 must extend into the 2-minute quiet window before finalizing.
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        if (stalls) {
          yield* TestClock.adjust("2 minutes");
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.lengthOf(offers, 0);
          return;
        }

        // Reply 2 arrives 6 seconds later (9 seconds after usage_update #1).
        yield* TestClock.adjust("6 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All 34 tests passed." },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          [
            JSON.stringify({
              step_index: 1,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-1",
            }),
            JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "gates passed; waiting for tests.",
            }),
            JSON.stringify({
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-2",
            }),
            JSON.stringify({
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "All 34 tests passed.",
            }),
          ].join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(
          JSON.stringify(run),
          "All 34 tests passed.",
          "reply 2 must stay in the same run",
        );
        assert.lengthOf(offers, 0, "the open run needs no continuation");
      }).pipe(Effect.provide(layerSession)),
  );

  // A background command can finish while the initial prompt's final reply is still in flight,
  // so the tool is already `completed` when session/prompt returns end_turn while its wake sits
  // unread in the inbox.
  it.effect(
    "keeps the run open when a background command finishes before end_turn with an unread wake",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-pre-settle-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd = {
          toolCallId: "call_mix",
          kind: "execute",
          title: "python3 voice.py mix",
          rawInput: { CommandLine: "python3 voice.py mix", WaitMsBeforeAsync: 10000 },
        } as const;
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd, status: "in_progress" },
              {
                sessionUpdate: "tool_call_update",
                ...cmd,
                status: "completed",
                rawOutput: { output: "mixed.mp4", exit_code: 0 },
              },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");

        yield* TestClock.adjust("9 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Mix finished." },
        });
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Mix finished." })}\n`,
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Mix finished.");
        assert.lengthOf(offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  // agy names its background commands `<session>/task-<n>`; the agent passes that to
  // t3_background_wait, which must not fail since the adapter already holds the run open.
  it.effect("accepts t3_background_wait for a command it already tracks", () =>
    Effect.gen(function* () {
      const { session, providerThread, startTurn, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      assert.isTrue(
        session.providerSession.capabilities.tools.supportsBackgroundWait,
        "Antigravity must advertise supportsBackgroundWait so t3_background_wait is exposed",
      );
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const taskIds = ["mock-session-1/task-2"];
      assert.isDefined(session.awaitBackgroundTasks, "t3_background_wait must not be unsupported");
      const result = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: true,
      });
      assert.deepEqual(result.matched, taskIds);
    }).pipe(Effect.provide(layerSession)),
  );

  // `waiting=false` lets the run end while the command keeps running, as with a daemon.
  it.effect("ends the run when t3_background_wait releases a running command", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const beforeRelease = yield* run.throughPromptSettled;
      const originalCommandItem = beforeRelease.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isDefined(originalCommandItem);
      const taskIds = ["mock-session-1/task-2"];
      const released = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: false,
      });
      assert.deepEqual(released.matched, taskIds);
      yield* TestClock.adjust("5 seconds");
      const settledEvents = yield* run.throughTerminal;
      const terminal = settledEvents.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(run.cancels(), 0, "releasing a running command must not cancel it");
      const itemAtSettle = [...beforeRelease, ...settledEvents].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(
        itemAtSettle?.type === "turn_item.updated" && itemAtSettle.turnItem.status,
        "running",
        "releasing a running command must not mark its tool row completed before it finishes",
      );

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      const completedUpdate = (yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "completed",
      )).at(-1);
      assert.equal(
        completedUpdate?.type === "turn_item.updated" && completedUpdate.turnItem.id,
        originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        "eventual completion must update the released command's original row",
      );
      assert.include(JSON.stringify(completedUpdate), "Command exited with code 0.");
      assert.lengthOf(offers, 1, "the released command still wakes the thread when it ends");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("wakes the thread when a released command ends while its run finalizes", () =>
    Effect.gen(function* () {
      const finalizeGate = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, undefined, {
          finalizeGate,
        });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(finalizeGate.reached);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* Deferred.succeed(finalizeGate.release, undefined);
      yield* run.throughTerminal;
      assert.lengthOf(offers, 1, "a completion during finalization still wakes the thread");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("fails a released command's row when its agent exits", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* run.throughTerminal;
      yield* run.runtimeDies;
      yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "failed",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.5.11 reads a prompt sent mid-turn as a steer: it answers the running prompt end_turn
  // and goes on under the new one. session/cancel would end its running commands and subagents.
  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_artist",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { Role: "Artist", Prompt: "Paint the scooter" },
      });

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Use opus subagents from now on",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(
        yield* Deferred.isDone(opened.prompts[0]!.released!),
        "the steered prompt frees the runtime for the steer",
      );
      // The steered prompt has answered end_turn; the turn must outlast the finalize debounce.
      yield* TestClock.adjust("10 seconds");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switching to opus subagents." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...started, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Switching to opus subagents.");
      const finished = run.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { label: "steers alone preserve the inactivity deadline", providerProgress: false },
    {
      label: "provider progress after a steer extends the inactivity deadline",
      providerProgress: true,
    },
  ])("$label", ({ providerProgress }) =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: true },
        { initialToolCalls: [] },
      );
      yield* opened.startTurn(1, false);
      const began = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const running = began.find((event) => event.type === "provider_turn.updated");
      if (running === undefined) throw new Error("Missing provider turn");
      const terminal = yield* opened.throughTerminal.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const steer = (id: string) =>
        opened.session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(id),
            text: "Are you still working?",
            attachments: [],
          },
        });

      yield* TestClock.adjust("13 minutes");
      yield* steer("first-check-in");
      yield* TestClock.adjust("1 minute");
      yield* steer("second-check-in");
      assert.lengthOf(opened.prompts, 3);
      if (providerProgress) {
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Still working." },
        });
      }

      yield* TestClock.adjust("59999 millis");
      assert.isUndefined(terminal.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      if (providerProgress) {
        assert.isUndefined(terminal.pollUnsafe());
        yield* TestClock.adjust("14 minutes");
      }
      assert.isDefined(terminal.pollUnsafe(), "the silent turn should retire at its deadline");
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.include(failed?.type === "turn.terminal" && failed.failure?.message, "15 minutes");

      yield* opened.releaseSteer;
      yield* opened.startTurn(2, false);
      const next = (yield* opened.throughTerminal).at(-1);
      assert.equal(next?.type === "turn.terminal" && next.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("rejects a steer that has yet to dispatch when the silent turn times out", () =>
    Effect.gen(function* () {
      const steerDispatchGate = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: true },
        { initialToolCalls: [], steerDispatchGate },
      );
      yield* opened.startTurn(1, false);
      const began = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const running = began.find((event) => event.type === "provider_turn.updated");
      if (running === undefined) throw new Error("Missing provider turn");
      const terminal = yield* opened.throughTerminal.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* TestClock.adjust("14 minutes");
      const steer = yield* opened.session
        .steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("check-in-before-deadline"),
            text: "Are you still working?",
            attachments: [],
          },
        })
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(steerDispatchGate.reached);

      yield* TestClock.adjust("1 minute");
      assert.isDefined(terminal.pollUnsafe());
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.isDefined(steer.pollUnsafe(), "a steer awaiting dispatch should end with the turn");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(steer)));
    }).pipe(Effect.provide(layerSession)),
  );

  // A wake run has no prompt of its own, yet agy can keep working in it for minutes.
  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
      );
      const { session, providerThread, command, offers, send, startTurn, until, throughTerminal } =
        opened;
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      const followUp = { toolCallId: "call_build", kind: "execute", title: "vp run build" };
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      const continued = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );
      const providerTurnId = continued.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;

      const steer = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer"),
            text: "Skip the build",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(steer),
        `a working wake run must accept a steer: ${String(Exit.isFailure(steer) && steer.cause)}`,
      );
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [{ type: "text", text: "Skip the build" }]);

      yield* send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      yield* TestClock.adjust("16 minutes");
      const silent = yield* until((event) => event.type === "turn.terminal");
      const terminal = silent.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "failed",
        "a silent steer prompt must still hit the inactivity timeout",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a run held open by a detached subagent without stopping it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's subagents");
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I'll have the footnotes checked too." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...prompt, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "I'll have the footnotes checked too.");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // agy answers a steered prompt only when the next one arrives, so a steered turn can stay open
  // for hours; a child that reported meanwhile must not keep showing as running.
  it.effect("idles a detached subagent that reports while a steered prompt is still open", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      const launched = prompt.findLast((event) => event.type === "subagent.updated");
      assert.equal(launched?.type === "subagent.updated" && launched.subagent.status, "running");
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {
        state: "SUBAGENT_STATE_KILLED",
      });
      yield* send(usage);
      // Events stay ordered, so an idle the usage update caused arrives before this reply.
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Checking the footnotes now." },
      });
      const midTurn = yield* until((event) =>
        JSON.stringify(event).includes("Checking the footnotes now."),
      );
      assert.include(
        midTurn.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        ),
        "idle",
        "a reported, killed subagent must leave running before the steered prompt settles",
      );
      yield* opened.releaseSteer;
    }).pipe(Effect.provide(layerSession)),
  );

  describe("deferred mid-turn prompt steers", () => {
    const steerEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "steer.updated"
          ? [[event.messageId, event.status, event.atPromptStart ?? false] as const]
          : [],
      );

    const finalAssistantTexts = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.phase === "final_answer"
          ? [event.turnItem.text]
          : [],
      );

    const makeSteerMessage = (id: string, text: string) => ({
      messageId: MessageId.make(id),
      text,
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    });

    const layerIngest = (() => {
      const database = SqlitePersistence.layerMemory;
      const stores = Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ).pipe(Layer.provide(database));
      const eventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
      const git = GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "agy-steer-ingest-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.undefined,
      });
      return Layer.mergeAll(
        layerSession,
        database,
        stores,
        eventSink,
        ThreadCommandExecutor.layer,
        git,
        instances,
        ProviderEventIngestor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              instances,
              stores,
              eventSink,
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
              git,
            ),
          ),
        ),
      );
    })();

    it.effect(
      "orders a mid-reasoning steer after the first final reply in persisted projections",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");
          const steerId = MessageId.make("message-antigravity-mid-reasoning-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Reasoning about prompt 1." },
          });
          const beforeSteer = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = beforeSteer.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Also check the second case"),
          });
          // Even a short reply starting with "I'll fix" is a real answer when ended by usage_update,
          // and stays final_answer even when the follow-up reply is more than twice its length.
          const firstAnswer = "I'll fix this in the next release. For now, restart the server.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: firstAnswer },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Checking the second case." },
          });
          const secondAnswer =
            "The second case also looks good after checking the handler, projection store, and ordering invariants across both replies in detail.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: secondAnswer },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const afterSteer = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(afterSteer), [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ]);

          // Replay the real adapter stream through ProviderEventIngestor + ProjectionStore.
          const now = yield* DateTime.now;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const providerSessionId = ProviderSessionId.make("provider-session-antigravity-wake");
          const instanceId = ProviderInstanceId.make("antigravity-wake-test");
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("project-antigravity-wake"),
                  title: "Antigravity wake",
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gemini-test-low" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  branchPullRequest: null,
                  activeOrderKey: null,
                  activeProviderThreadId: providerThread.id,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              },
            ],
          });
          const ingest = (event: ProviderAdapter.ProviderAdapterV2Event) =>
            ingestor.ingestNormalized({
              providerSessionId,
              providerInstanceId: instanceId,
              threadId,
              event,
            });
          for (const event of beforeSteer) yield* ingest(event);
          // Orchestrator persists the steer user_message as completed at submission time.
          const steerItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.userTurnItem({ messageId: steerId }),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: steerId,
            inputIntent: "steer",
            text: "Also check the second case",
            attachments: [],
          };
          yield* ingest({
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("antigravity"),
            turnItem: steerItem,
          });
          for (const event of afterSteer) yield* ingest(event);

          const snapshot = yield* projectionStore.getThreadSnapshot(threadId);
          const items = [...snapshot.projection.turnItems].sort(
            (left, right) => left.ordinal - right.ordinal,
          );
          const firstReplyItem = items.find(
            (item) => item.type === "assistant_message" && item.text === firstAnswer,
          );
          const persistedSteer = items.find(
            (item) => item.type === "user_message" && item.messageId === steerId,
          );
          const secondReplyItem = items.find(
            (item) => item.type === "assistant_message" && item.text === secondAnswer,
          );
          assert.isDefined(firstReplyItem);
          assert.isDefined(persistedSteer);
          assert.isDefined(secondReplyItem);
          assert.equal(
            firstReplyItem?.type === "assistant_message" && firstReplyItem.phase,
            "final_answer",
          );
          assert.equal(persistedSteer?.status, "completed");
          assert.isBelow(firstReplyItem!.ordinal, persistedSteer!.ordinal);
          assert.isBelow(persistedSteer!.ordinal, secondReplyItem!.ordinal);
        }).pipe(Effect.provide(layerIngest)),
    );

    it.effect("does not anchor on pre-tool progress narration cleared by a tool call", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-narration-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the files." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Also check tests"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The first file looks correct. Checking the second." },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_read_second",
          kind: "read",
          title: "Read second.ts",
          status: "in_progress",
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_read_second",
          kind: "read",
          title: "Read second.ts",
          status: "completed",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Both files look good." },
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All tests pass too." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;
        const run = yield* until((event) => event.type === "turn.terminal");

        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        assert.include(finalAssistantTexts(run), "Both files look good.");
        assert.notInclude(
          finalAssistantTexts(run),
          "The first file looks correct. Checking the second.",
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      {
        label: "settles an absorbed steer in place",
        pendingReplyAfterSettle: false,
        keepBackgroundWork: false,
      },
      {
        label: "preserves the boundary across prompt settlement when a reply is still pending",
        pendingReplyAfterSettle: true,
        keepBackgroundWork: false,
      },
      {
        label:
          "preserves the boundary when background work holds the turn and a steer reply is pending",
        pendingReplyAfterSettle: true,
        keepBackgroundWork: true,
      },
    ])("$label", ({ pendingReplyAfterSettle, keepBackgroundWork }) =>
      Effect.gen(function* () {
        let pendingReply = pendingReplyAfterSettle;
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            ...(keepBackgroundWork ? {} : { initialToolCalls: [] }),
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.sync(() => pendingReply),
          },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-settle-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Keep it brief"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First answer." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;

        if (!pendingReplyAfterSettle) {
          const run = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(steerEvents(run), [
            [steerId, "pending", false],
            [steerId, "completed", false],
          ]);
          return;
        }

        // Wait for prompt settlement to hold the turn open on pendingReply / background work.
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        pendingReply = false;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Deferred steer reply." },
        });
        yield* send(usage);
        if (keepBackgroundWork) {
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send(usage);
        }
        yield* TestClock.adjust("5 seconds");
        const run = yield* until((event) => event.type === "turn.terminal");
        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        assert.include(finalAssistantTexts(run), "First answer.");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "closes an open finished prior reply before an immediate steer chunk even after a known tool update",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              onSteerPrompt: ({ send: emit }) =>
                emit({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Immediate steer reply." },
                }).pipe(Effect.as(undefined)),
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;

          yield* startTurn(1, false);
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "I'll render once the fetch finishes.",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // A progress update for an already-known tool after usage_update must not reopen replyOpen.
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "in_progress",
          });

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage("message-antigravity-post-settle", "Follow up immediately"),
          });
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(run), []);
          const finals = finalAssistantTexts(run);
          const completedAssistantTexts = run.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed"
              ? [event.turnItem.text]
              : [],
          );
          assert.include(finals, "I'll render once the fetch finishes.");
          assert.include(completedAssistantTexts, "Immediate steer reply.");
          assert.isFalse(
            completedAssistantTexts.some(
              (text) =>
                text.includes("I'll render once the fetch finishes.") &&
                text.includes("Immediate steer reply."),
            ),
            "immediate steer reply must not merge into the previous assistant segment",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("releases a deferred steer before a steer-side permission request", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            runtimeMode: "approval-required",
          },
        );
        const { session, providerThread, usage, send, startTurn, until, requestPermission } =
          opened;
        const steerId = MessageId.make("message-antigravity-permission-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Run the build"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Original answer." },
        });
        yield* send(usage);

        // Steer's very first action is a permission request for a new tool call.
        const approvalFiber = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "call_steer_build",
              kind: "execute",
              title: "pnpm build",
              rawInput: { CommandLine: "pnpm build" },
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
          { requestId: "req-steer-build", method: "session/request_permission" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));

        const throughApproval = yield* until(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        const steerCompletedIndex = throughApproval.findIndex(
          (event) =>
            event.type === "steer.updated" &&
            event.messageId === steerId &&
            event.status === "completed" &&
            event.atPromptStart === true,
        );
        const approvalIndex = throughApproval.findIndex(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        assert.isAtLeast(steerCompletedIndex, 0);
        assert.isBelow(steerCompletedIndex, approvalIndex);
        assert.include(finalAssistantTexts(throughApproval), "Original answer.");

        yield* Fiber.interrupt(approvalFiber);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_steer_build",
          kind: "execute",
          title: "pnpm build",
          status: "completed",
          rawOutput: { output: "ok", exit_code: 0 },
        });
        yield* opened.releaseSteer;
        yield* until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "reverts a prematurely released steer back to pending when a gated busy error arrives",
      () =>
        Effect.gen(function* () {
          const rejectBusy = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ attempt }) =>
                attempt === 1
                  ? Deferred.await(rejectBusy).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new EffectAcpErrors.AcpRequestError({
                            method: "session/prompt",
                            code: -32000,
                            errorMessage: "Agent is already processing a prompt",
                          }),
                        ),
                      ),
                    )
                  : Effect.undefined,
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steer1 = MessageId.make("message-antigravity-gated-busy-1");
          const steer2 = MessageId.make("message-antigravity-gated-busy-2");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working on prompt 1." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steer1, "First gated busy steer"),
          });

          // Prompt 1 emits usage + continuation while steer 1's RPC is still in flight, then busy rejects.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt 1 part A." },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt 1 part B." },
          });
          yield* Deferred.succeed(rejectBusy, undefined);

          // Steer 2 supersedes steer 1 before steer 1 retries.
          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steer2, "Second steer"),
          });
          yield* TestClock.adjust("1500 millis");
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reply to steer 2." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          const steer1Events = steerEvents(run).filter(([id]) => id === steer1);
          assert.equal(
            steer1Events.at(-1)?.[1],
            "pending",
            "a superseded steer whose in-flight RPC rejected busy must end pending for redelivery",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "leaves a deferred steer pending on Stop so orchestration reports delivery unconfirmed",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-stop-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Stop before reading this"),
          });
          const stop = yield* session
            .interruptTurn({
              providerThread,
              providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* opened.releaseSteer;
          yield* Fiber.join(stop);
          const run = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(steerEvents(run), [[steerId, "pending", false]]);
        }).pipe(Effect.provide(layerSession)),
    );
  });

  // Files as agy 1.5.12 wrote them: the launch sits in the child's inbox, and the child's report
  // lands in the parent's inbox with no session update. Only the agent's own reply follows.
  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const report = write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        );
      const prompt = yield* throughPromptSettled;
      assert.equal(statuses(prompt).at(-1), duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher found it." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
      }
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
      assert.equal(
        JSON.stringify(run).includes("The researcher found it."),
        !duringPrompt,
        "the reply about the report is part of the run",
      );
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects Antigravity subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-live-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Codebase Researcher" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Read README.md",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        // While running, the child has written thinking, a completed read_file, an edit_file, and a running command.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
        ]);

        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, profile);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;

        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        assert.isDefined(childThread);
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Give the live transcript follower a poll tick while the subagent is still running.
        yield* TestClock.adjust("1 second");

        // Now the child completes its command, writes its final assistant reply, and reports back to parent.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
          {
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            content: "All tests passed.",
          },
          {
            step_index: 5,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Updated README.md and verified all tests pass.",
          },
        ]);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher finished." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const tailEvents = yield* until((event) => event.type === "turn.terminal");
        const allEvents = [...promptEvents, ...tailEvents];

        const childItemsById = new Map<
          string,
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
        >();
        for (const event of allEvents) {
          if (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) {
            childItemsById.set(String(event.turnItem.id), event.turnItem);
          }
        }
        const childItems = [...childItemsById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((item) => item.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        const reasoning = childItems[1];
        assert.equal(
          reasoning?.type === "reasoning" ? reasoning.text : null,
          "Checking README.md and applying the fix.",
        );
        const readItem = childItems[2];
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.toolName : null, "Read");
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.output : null, "1: old line");
        const fileChange = childItems[3];
        assert.equal(
          fileChange?.type === "file_change" ? fileChange.fileName : null,
          "/project/README.md",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "-old",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "+new",
        );
        const command = childItems[4];
        assert.equal(command?.type === "command_execution" ? command.input : null, "pnpm test");
        assert.equal(
          command?.type === "command_execution" ? command.output : null,
          "All tests passed.",
        );
        assert.equal(command?.status, "completed");
        const assistant = childItems[5];
        assert.equal(
          assistant?.type === "assistant_message" ? assistant.text : null,
          "Updated README.md and verified all tests pass.",
        );

        const lastSubagent = allEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.result : null,
          "Updated README.md and verified all tests pass.",
        );
        // The child's transcript names its model while it still runs.
        assert.isTrue(
          allEvents.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.status === "running" &&
              event.subagent.model === "gemini-4-neon-high",
          ),
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.model : null,
          "gemini-4-neon-high",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-trailing-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Rich Format Tester" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Format a markdown summary",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        const preReplySteps = [
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "Format a markdown summary",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Message sent." },
        ];
        yield* writeTranscript(preReplySteps);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });

        const { startTurn, until, throughPromptSettled, session, providerThread } =
          yield* openSessionWithRunningCommand({}, profile);
        const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Child became Idle as soon as report.json landed, before its closing PLANNER_RESPONSE flushed.
        const idleSubagent = promptEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          idleSubagent?.type === "subagent.updated" ? idleSubagent.subagent.status : null,
          "idle",
        );
        // The run reads this probe once the root ends; it must already hold the drain at Idle.
        assert.isTrue(yield* runKeepsIngesting);

        // Closing reply lands in transcript.jsonl after Idle.
        yield* writeTranscript([
          ...preReplySteps,
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
          },
        ]);
        yield* TestClock.adjust("2 seconds");
        const trailingEvents = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        const assistantItem = trailingEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistantItem?.type === "turn_item.updated" &&
            assistantItem.turnItem.type === "assistant_message"
            ? assistantItem.turnItem.text
            : null,
          "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
        );
        // The drain ends with a subagent event, so the run re-checks and stops ingesting.
        let pending = true;
        for (let attempt = 0; attempt < 2 && pending; attempt += 1) {
          yield* until((event) => event.type === "subagent.updated");
          pending = yield* runKeepsIngesting;
        }
        assert.isFalse(pending);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reactivates a parked swarm worker in a later turn, streams new transcript items without duplication, and settles back to idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-reactivate-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm reactivation",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Fix bug 1",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Fix bug 1",
                }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Fix bug 1" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("working");

        const { usage, send, startTurn, until, throughPromptSettled, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_author",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: { action: "add", name: "author", brief: "Fix bug 1" },
                rawOutput: { conversation_id: "worker-1", name: "author" },
              },
            ],
          });

        yield* startTurn(1, false);
        const turn1Prompt = yield* throughPromptSettled;
        const childThread = turn1Prompt.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Worker posts a board message (persisting its id in coordinator inbox) and parks.
        yield* writeJson(records("mock-session-1", "messages"), "board-1.json", {
          sender: "worker-1",
          content: "[swarm] new board message #1",
        });
        yield* writeMembers("mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 1 summary." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Tail = yield* until((event) => event.type === "turn.terminal");
        const turn1LastSubagent = [...turn1Prompt, ...turn1Tail].findLast(
          (event) => event.type === "subagent.updated",
        );
        assert.equal(
          turn1LastSubagent?.type === "subagent.updated" ? turn1LastSubagent.subagent.status : null,
          "idle",
        );

        // Turn 2 wakes the existing parked worker via post_message; write Round 2 entries
        // before reactivation so the restarted follower reads them deterministically on first poll.
        yield* startTurn(2, false);
        yield* writeTranscript([
          ...roundOneSteps,
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 content=@author please run round 2\n</SYSTEM_MESSAGE>",
          },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 verified.",
          },
        ]);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author please run round 2" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author for round 2." },
        });
        const reactivatedEvents = yield* until((event) =>
          JSON.stringify(event).includes("Waiting on @author for round 2."),
        );
        const reactivated = reactivatedEvents.findLast(
          (event) => event.type === "subagent.updated",
        );
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.status : null,
          "running",
        );
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.runId : null,
          RunId.make("run-antigravity-wake-2"),
        );

        const isRound2Reply = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === childThreadId &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Round 2 verified.";
        const liveRound2Events = reactivatedEvents.some(isRound2Reply)
          ? []
          : yield* until(isRound2Reply);
        // Round 1 assistant message must NOT be re-emitted during Turn 2.
        const round1ReEmitted = [...reactivatedEvents, ...liveRound2Events].filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 1 completed.",
        );
        assert.lengthOf(round1ReEmitted, 0);

        // An in-flight sibling `swarm add` (not yet written to members.json) must survive a
        // mid-turn coordination tool call without idling and still receive its childSessionId.
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_swarm_helper",
          kind: "other",
          title: "Run swarm",
          status: "in_progress",
          rawInput: { action: "add", name: "helper", brief: "Assist round 2" },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_midturn",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "Status update while @helper spawns" },
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_swarm_helper",
          status: "completed",
          rawOutput: { conversation_id: "worker-2", name: "helper" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Helper spawned." },
        });
        const helperEvents = yield* until((event) =>
          JSON.stringify(event).includes("Helper spawned."),
        );
        const helperUpdates = helperEvents.flatMap((event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === "call_swarm_helper"
            ? [event.subagent]
            : [],
        );
        assert.isAbove(
          helperUpdates.length,
          0,
          "expected subagent.updated events for the sibling swarm add",
        );
        assert.isFalse(
          helperUpdates.some((subagent) => subagent.status === "idle"),
          "an in-flight swarm add must not idle before its launch tool call completes",
        );
        assert.isString(
          helperUpdates.at(-1)?.providerThreadId,
          "completed sibling swarm add must still bind its childSessionId",
        );

        // Worker parks again and Turn 2 completes; worker must settle back to idle with Round 2 result.
        yield* writeMembers("mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 2 summary." },
        });
        yield* send(usage);
        yield* releaseSteer;
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const finalSubagent = turn2Tail.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(
          finalSubagent?.type === "subagent.updated" ? finalSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          finalSubagent?.type === "subagent.updated" ? finalSubagent.subagent.result : null,
          "Round 2 verified.",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "stops a reactivated swarm worker transcript follower on Stop so late transcript lines never leak",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-stop-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm stop test",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Work",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({ action: "add", name: "author", brief: "Work" }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Work" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Round 1." },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("mentions");

        const { session, providerThread, events, send, startTurn, until, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_author",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: { action: "add", name: "author", brief: "Work" },
                rawOutput: { conversation_id: "worker-1", name: "author" },
              },
            ],
          });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        const turn1Events = yield* until((event) => event.type === "turn.terminal");
        const childThread = turn1Events.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Turn 2 reactivates the worker.
        yield* startTurn(2, false);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author." },
        });
        const turn2Start = yield* until((event) =>
          JSON.stringify(event).includes("Waiting on @author."),
        );
        const turn2Row = turn2Start.find((event) => event.type === "provider_turn.updated");
        if (turn2Row?.type !== "provider_turn.updated") {
          return assert.fail("turn 2 must start");
        }
        const reactivated = turn2Start.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.status : null,
          "running",
        );

        // Stop Turn 2 and release the mock prompt so finalize completes.
        const interruptFiber = yield* session
          .interruptTurn({
            providerThread,
            providerTurnId: turn2Row.providerTurn.id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* releaseSteer;
        yield* Fiber.join(interruptFiber);
        yield* until((event) => event.type === "turn.terminal");
        yield* Queue.clear(events);

        // Transcript writes after Stop must NOT emit late child items.
        yield* writeTranscript([
          ...roundOneSteps,
          { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Late leak." },
        ]);
        yield* TestClock.adjust("5 seconds");
        const leaked = yield* Queue.clear(events);
        assert.lengthOf(
          leaked.filter(
            (event) =>
              (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) ||
              event.type === "subagent.updated",
          ),
          0,
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a post-settle held turn when a reactivated swarm worker parks without another root update",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-post-settle-park-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm post-settle park",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Initial task",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Initial task",
                }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Initial task" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("mentions");

        const {
          usage,
          send,
          startTurn,
          until,
          releaseSteer,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Initial task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
        });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        yield* until((event) => event.type === "turn.terminal");
        yield* Queue.clear(scheduledFinalizes);
        yield* Queue.clear(promptSettledWithBackgroundWork);

        // Turn 2 reactivates the worker, whose restarted follower projects its Round 2 reply.
        yield* startTurn(2, false);
        yield* writeTranscript([
          ...roundOneSteps,
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 done after prompt settlement.",
          },
        ]);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue after settle" },
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 2 done after prompt settlement.",
        );
        // Root updates share the follower's callback permit, so this echo means the follower
        // finished its file reads and is waiting on the test clock before the clock moves.
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author after settle." },
        });
        yield* until((event) => JSON.stringify(event).includes("Waiting on @author after settle."));
        yield* send(usage);
        yield* releaseSteer;
        yield* Queue.take(promptSettledWithBackgroundWork);

        // The worker parks without any further root usage_update or tool call.
        yield* writeMembers("mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const idleUpdate = turn2Tail.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(
          idleUpdate?.type === "subagent.updated" ? idleUpdate.subagent.status : null,
          "idle",
        );
        assert.equal(
          idleUpdate?.type === "subagent.updated" ? idleUpdate.subagent.result : null,
          "Round 2 done after prompt settlement.",
        );
        const terminal = turn2Tail.at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("captures a late closing reply written after a reactivated swarm worker parks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-swarm-late-reply-",
      });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const writeJson = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      const writeTranscript = (lines: ReadonlyArray<unknown>) => {
        const directory = records("worker-1", "logs");
        return fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(directory, "transcript.jsonl"),
                `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
              ),
            ),
          );
      };
      const writeMembers = (wakeMode: "working" | "mentions") =>
        writeJson(records("mock-session-1", "swarm"), "members.json", {
          title: "Swarm late reply",
          members: {
            coordinator: {
              conversation_id: "mock-session-1",
              role: "coordinator",
              wake_mode: "mentions",
            },
            author: {
              conversation_id: "worker-1",
              role: "worker",
              phase: "RUNNING",
              wake_mode: wakeMode,
            },
          },
        });

      yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
        conversationId: "worker-1",
        subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson(records("worker-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        content: "Round 1 task",
        sourceMetadata: {
          tool: {
            conversationId: "mock-session-1",
            toolCall: {
              id: "call_swarm_author",
              name: "swarm",
              argumentsJson: JSON.stringify({
                action: "add",
                name: "author",
                brief: "Round 1 task",
              }),
            },
          },
        },
      });
      const roundOneSteps = [
        { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Round 1 task" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Round 1 completed.",
        },
      ];
      yield* writeTranscript(roundOneSteps);
      yield* writeMembers("mentions");

      const { session, providerThread, usage, send, startTurn, until, releaseSteer } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Round 1 task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
        });
      const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);

      yield* startTurn(1, false);
      yield* TestClock.adjust("3 seconds");
      const turn1Events = yield* until((event) => event.type === "turn.terminal");
      const childThread = turn1Events.find((event) => event.type === "app_thread.created");
      const childThreadId =
        childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
      assert.isDefined(childThreadId);

      // Turn 2 reactivates the worker while transcript.jsonl still only contains Round 1.
      yield* startTurn(2, false);
      yield* writeMembers("working");
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_post_round2",
        kind: "other",
        title: "Run post_message",
        status: "completed",
        rawInput: { text: "@author round 2" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting on @author." },
      });
      const reactivatedEvents = yield* until((event) =>
        JSON.stringify(event).includes("Waiting on @author."),
      );

      // Worker parks BEFORE its Round 2 closing PLANNER_RESPONSE flushes to transcript.jsonl.
      // Round 1's unchanged PLANNER_RESPONSE must NOT suppress the trailing drain.
      yield* writeMembers("mentions");
      yield* send(usage);
      yield* releaseSteer;
      const parkedEvents = yield* until(
        (event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
          event.subagent.status === "idle",
      );
      assert.isTrue(yield* runKeepsIngesting);

      // Closing Round 2 reply lands after the reactivated worker parked at idle.
      yield* writeTranscript([
        ...roundOneSteps,
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Late Round 2 reply.",
        },
      ]);
      yield* TestClock.adjust("2 seconds");
      const trailingEvents = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === childThreadId &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Late Round 2 reply.",
      );
      const allTurn2Events = [...reactivatedEvents, ...parkedEvents, ...trailingEvents];
      assert.lengthOf(
        allTurn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 1 completed.",
        ),
        0,
      );

      let pending = true;
      let lastResult: string | null = null;
      for (let attempt = 0; attempt < 3 && pending; attempt += 1) {
        const batch = yield* until((event) => event.type === "subagent.updated");
        const updated = batch.findLast((event) => event.type === "subagent.updated");
        if (updated?.type === "subagent.updated") {
          lastResult = updated.subagent.result;
        }
        pending = yield* runKeepsIngesting;
      }
      assert.isFalse(pending);
      assert.equal(lastResult, "Late Round 2 reply.");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not emit running after turn finalization when reactivation waits on a trailing transcript drain",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-finalize-race-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm finalize race",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Round 1 task",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Round 1 task",
                }),
              },
            },
          },
        });
        // No PLANNER_RESPONSE yet so parking starts a trailing transcript drain.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Round 1 task" },
        ]);
        yield* writeMembers("working");

        const trailingTranscriptGate = {
          armed: yield* Ref.make(false),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          reconcileChecked: yield* Deferred.make<void>(),
        };

        const {
          events,
          usage,
          send,
          startTurn,
          until,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Round 1 task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
          trailingTranscriptGate,
        });

        // Turn 1 settles while the worker is still running, keeping the turn open.
        yield* startTurn(1, false);
        yield* Queue.take(promptSettledWithBackgroundWork);
        yield* Queue.clear(scheduledFinalizes);

        // Park the worker: trailing transcript drain starts and deferred finalize arms.
        yield* writeMembers("mentions");
        yield* send(usage);
        yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "idle",
        );
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Pause the first trailing transcript poll while it holds transcriptDrainPermit.
        yield* Ref.set(trailingTranscriptGate.armed, true);
        yield* TestClock.adjust("500 millis");
        yield* Deferred.await(trailingTranscriptGate.reached);

        // Start reactivation; it blocks in stopSubagentTranscriptFollower waiting on the permit.
        yield* writeMembers("working");
        const reconcileFiber = yield* send(usage).pipe(Effect.forkScoped);
        yield* Deferred.await(trailingTranscriptGate.reconcileChecked);
        yield* Effect.yieldNow;

        // While reactivation waits on the permit, the worker is still idle so Turn 1 finalizes.
        yield* TestClock.adjust("3 seconds");
        yield* until((event) => event.type === "turn.terminal");

        // Release the trailing drain and let the blocked reconciliation finish.
        yield* Deferred.succeed(trailingTranscriptGate.release, undefined);
        yield* Fiber.join(reconcileFiber);
        yield* Effect.yieldNow;

        const postTerminalEvents = Array.from(yield* Queue.takeAll(events));
        const lateRunning = postTerminalEvents.filter(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "running",
        );
        assert.lengthOf(
          lateRunning,
          0,
          "reconcileOutlivingSubagents must not emit running after turn finalization",
        );

        // The parked worker must remain tracked in idleOutlivingSubagents so Turn 2 can reactivate it.
        yield* startTurn(2, false);
        const turn2Reactivated = yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "running",
        );
        const reactivated = turn2Reactivated.at(-1);
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.runId : null,
          RunId.make("run-antigravity-wake-2"),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends a continuation run whose replayed reply launched a subagent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // No records: nothing proves a child is at work, so none may hold a run open.
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const { usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_follow_up",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { TypeName: "research", Role: "Checker", Prompt: "Check it" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Started a checker." },
      });
      yield* send(usage);
      assert.lengthOf(offers, 1, "the agent's own reply must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    // session/cancel ends the agent's commands, so only Stop may send it.
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        const started = yield* opened.throughPromptSettled;
        const turn = started.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
        if (ending === "the agent exiting") {
          yield* opened.runtimeDies;
        } else {
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            ...(ending === "Stop" ? { requestRuntimeRestart: true } : {}),
          });
        }
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
        assert.equal(opened.cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "fails a post-settle reply immediately and cancels pending requests when the agent exits",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        yield* opened.throughPromptSettled;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial post-settle reply" },
        });
        yield* opened.runtimeDies;
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");

        const withQuestion = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* withQuestion.startTurn(1, false);
        yield* withQuestion.throughPromptSettled;
        const question = yield* withQuestion
          .requestPermission(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: "interaction_crash_1",
                kind: "other",
                title: "Which branch should I deploy?",
                status: "pending",
              },
              options: [
                { optionId: "main", name: "main", kind: "allow_once" },
                { optionId: "dev", name: "dev", kind: "allow_once" },
              ],
            },
            { requestId: "question-crash-1", method: "session/request_permission" },
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* withQuestion.until(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        yield* withQuestion.runtimeDies;
        const events = yield* withQuestion.throughTerminal;
        const questionTerminal = events.at(-1);
        assert.equal(
          questionTerminal?.type === "turn.terminal" && questionTerminal.status,
          "failed",
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "cancelled",
          ),
          "pending runtime request must be cancelled when the agent exits",
        );
        assert.deepEqual(yield* Fiber.join(question), { outcome: { outcome: "cancelled" } });
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 executed model", () => {
  // agy names the model that answered on each PLANNER_RESPONSE step of its native transcript;
  // delegate_task's executedModel reads it from the completed provider turn.
  it.effect("records the model agy's transcript reports on the completed provider turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-model-" });
      const logs = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "logs",
      );
      yield* fileSystem.makeDirectory(logs, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(logs, "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high",
            content: "T3 READY",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n",
      );
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        { profileDirectory: profile, initialToolCalls: [] },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      const completed = run.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        completed?.type === "provider_turn.updated" && completed.providerTurn.model,
        "gemini-test-high",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // Token analytics read observedModel only from turnTokenUsage.models.
  it.effect("reports the executed model in the completed provider turn's token usage", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-model-" });
      const logs = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "logs",
      );
      yield* fileSystem.makeDirectory(logs, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(logs, "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high",
            content: "T3 READY",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n",
      );
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        { profileDirectory: profile, initialToolCalls: [] },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const completed = run.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      const models =
        completed?.type === "provider_turn.updated"
          ? completed.providerTurn.turnTokenUsage?.models
          : undefined;
      assert.equal(models?.length, 1);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 Stop-hook continuations", () => {
  // agy ends a turn with a reply that has no tool call. A Stop hook that returns
  // `decision: "continue"` makes it think and reply again inside the same prompt, so the
  // reply written before the hook must stay visible once the run folds, as Claude's does.
  it.effect("keeps the reply written before a Stop-hook continuation as a final answer", () =>
    Effect.gen(function* () {
      const answer = "Here is the rewritten prompt: build a CLI that backs up photos nightly.";
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        {
          initialToolCalls: [
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
            {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "The Stop hook asks me to check X first." },
            },
          ],
        },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const replies = new Map<string, { readonly text: string; readonly phase: unknown }>();
      for (const event of run) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
          continue;
        }
        replies.set(event.turnItem.id, {
          text: event.turnItem.text,
          phase: event.turnItem.phase,
        });
      }
      const [preHook, postHook] = [...replies.values()];
      assert.equal(replies.size, 2);
      assert.equal(preHook?.text, answer);
      assert.equal(postHook?.text, "I'll render once the fetch finishes.");
      assert.equal(preHook?.phase, "final_answer");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not promote short pre-reasoning narration to final_answer before a much longer reply",
    () =>
      Effect.gen(function* () {
        const narration = "I'm checking the updated render metrics before wrapping up.";
        const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
          {},
          undefined,
          undefined,
          {
            initialToolCalls: [
              { sessionUpdate: "agent_message_chunk", content: { type: "text", text: narration } },
              {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Preparing the full summary." },
              },
              {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "Audited every virtualized surface across the web app and replaced DOM-unmounting lists with plain flow layout. ",
                },
              },
            ],
          },
        );
        yield* startTurn(1, false);
        const run = yield* throughTerminal;
        const replies = new Map<string, { readonly text: string; readonly phase: unknown }>();
        for (const event of run) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
            continue;
          }
          replies.set(event.turnItem.id, {
            text: event.turnItem.text,
            phase: event.turnItem.phase,
          });
        }
        const [first] = [...replies.values()];
        assert.equal(replies.size, 2);
        assert.equal(first?.text, narration);
        assert.equal(first?.phase, undefined);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 subagent reads", () => {
  it.effect("completes a read T3 served when the agent later fails it with a step error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-outside-",
      });
      const served = path.join(workspace, "served.ts");
      yield* fileSystem.writeFileString(served, "export {};");
      const denied = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(denied, "secret");
      const unseen = path.join(workspace, "unseen.ts");
      const retried = path.join(workspace, "retried.ts");
      const stepError = 'Model produced invalid output. ("model output error")';
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-subagent-reads-test");
      const threadId = ThreadId.make("thread-antigravity-subagent-reads");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              // agy_acp_server announces a subagent's client_view_file on the parent session,
              // never completes it, then fails every open call with the next step error.
              prompt: () =>
                Effect.gen(function* () {
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("the adapter must handle updates and reads");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const update = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  // The agent's own view_file never reaches T3, so it must not take a served read.
                  const reads = [
                    ["call_native", served, "Running view_file"],
                    ["call_served", served, "Running client_view_file"],
                    ["call_missing", retried, "Running client_view_file"],
                    ["call_retried", retried, "Running client_view_file"],
                    ["call_denied", denied, "Running client_view_file"],
                    ["call_unseen", unseen, "Running client_view_file"],
                  ] as const;
                  for (const [toolCallId, target, title] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title,
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                  }
                  const serve = (target: string) =>
                    handleRead(
                      { sessionId: "subagent-conversation", path: target },
                      { requestId: `read-${target}`, method: "fs/read_text_file" },
                    ).pipe(Effect.exit);
                  yield* serve(served);
                  yield* serve(retried);
                  yield* fileSystem.writeFileString(retried, "export {};").pipe(Effect.orDie);
                  yield* serve(retried);
                  yield* serve(denied);
                  for (const [toolCallId] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                      rawOutput: stepError,
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-subagent-reads"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-subagent-reads"),
          title: "Antigravity subagent reads",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-subagent-reads"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-subagent-reads"),
        rootNodeId: NodeId.make("node-antigravity-subagent-reads"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-subagent-reads"),
          text: "review the codebase",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const read = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? { status: event.turnItem.status, output: event.turnItem.output }
          : undefined;
      };

      const firstEvent = (nativeId: string, status: string) =>
        events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId &&
            event.turnItem.status === status,
        );
      // T3 completes a served read itself instead of leaving it running until the flush.
      assert.isAbove(firstEvent("call_served", "completed"), -1);
      assert.isBelow(firstEvent("call_served", "completed"), firstEvent("call_native", "failed"));
      const failed = { status: "failed" as const, output: stepError };
      assert.deepEqual(read("call_served"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_retried"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_native"), failed);
      assert.deepEqual(read("call_missing"), failed);
      assert.deepEqual(read("call_denied"), failed);
      assert.deepEqual(read("call_unseen"), failed);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 runtime mode ceiling", () => {
  const modesSetFor = (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const modesSet: Array<string> = [];
      const instanceId = ProviderInstanceId.make("antigravity-ceiling-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              setMode: (modeId) =>
                Effect.sync(() => {
                  modesSet.push(modeId);
                }).pipe(Effect.andThen(runtime.setMode(modeId))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-ceiling");
      yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-ceiling"),
        modelSelection: {
          instanceId,
          model: "gemini-test-low",
          options: [{ id: "_t3/session-mode", value: pickedMode }],
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...modes,
          interactionMode: "default",
          cwd: process.cwd(),
        }),
      });
      return modesSet;
    }).pipe(Effect.provide(layerSession), Effect.scoped);

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("auto_edit", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      // A narrower mode is still the user's to pick.
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "auto_edit",
        "default",
      ]);
    }),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-plan-exit-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.tap((made) =>
              Effect.sync(() => {
                runtime = made;
              }),
            ),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-plan-exit");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "plan",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-plan-exit"),
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const supervisedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy: supervisedPolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      yield* Stream.fromQueue(events).pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal((yield* runtime!.getModeState)?.currentModeId, "default");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 session system prompt", () => {
  it.effect.each(["1.5.1"])(
    "carries PR linking once per turn on %s, which does not advertise a system prompt append",
    (agentVersion) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
        const requestLog = path.join(logs, "requests.ndjson");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
        const instanceId = ProviderInstanceId.make("antigravity-system-prompt-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: agentVersion,
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                  T3_ACP_HANG_PROMPT_FOREVER: "1",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request) =>
                  Deferred.succeed(promptReceived, request).pipe(
                    Effect.andThen(runtime.prompt(request)),
                  ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-sp-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const threadId = ThreadId.make("thread-antigravity-system-prompt");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-system-prompt"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session
          .startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-antigravity-system-prompt"),
              title: "Antigravity system prompt",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run-antigravity-system-prompt"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-antigravity-system-prompt"),
            rootNodeId: NodeId.make("node-antigravity-system-prompt"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("message-antigravity-system-prompt"),
              text: "open a PR",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        const sent = JSON.stringify((yield* Deferred.await(promptReceived)).prompt);
        const sessionNew = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { _meta?: unknown } })
          .find((request) => request.method === "session/new");
        const append = JSON.stringify(sessionNew?.params?._meta ?? null);
        // Identity stays per turn either way.
        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.notInclude(append, "systemPrompt");
        assert.include(sent, "<pull_request_linking>");
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 update_steps checklist", () => {
  it.effect("shows agy's update_steps calls as the thread's task list, not tool rows", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-update-steps-test");
      const threadId = ThreadId.make("thread-antigravity-update-steps");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy 1.5.15/1.5.16 report the checklist only as tool calls, never as ACP `plan`.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    [
                      { title: "Create a.txt", status: "in_progress" },
                      { title: "Create b.txt", status: "pending" },
                    ],
                    [
                      { title: "Create a.txt", status: "done" },
                      { title: "Create b.txt", status: "in_progress" },
                    ],
                  ];
                  for (const [index, steps] of calls.entries()) {
                    const toolCallId = `update-steps-${index + 1}`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Run update_steps",
                      kind: "other",
                      status: "in_progress",
                      rawInput: { steps },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-update-steps"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-update-steps"),
          title: "Antigravity update_steps",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-update-steps"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-update-steps"),
        rootNodeId: NodeId.make("node-antigravity-update-steps"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-update-steps"),
          text: "create a.txt and b.txt",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      const toolRows = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem.toolName]
          : [],
      );
      assert.deepEqual(toolRows, []);
      const plans = events.flatMap((event) =>
        event.type === "plan.updated" && event.plan.kind === "todo_list"
          ? [event.plan.steps.map((step) => [step.text, step.status])]
          : [],
      );
      assert.deepEqual(plans.at(-1), [
        ["Create a.txt", "completed"],
        ["Create b.txt", "running"],
      ]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 swarm child tool routing", () => {
  const openSwarmRoutingSession = Effect.fnUntraced(function* (input: {
    readonly profileDirectory?: string;
    readonly cwd?: string;
    readonly runtimeMode?: "full-access" | "approval-required" | "auto-accept-edits";
    readonly onPrompt: (helpers: {
      readonly turn: number;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
      readonly readTextFile: (
        request: EffectAcpSchema.ReadTextFileRequest,
      ) => Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError>;
      readonly requestPermission: (
        request: EffectAcpSchema.RequestPermissionRequest,
      ) => Effect.Effect<EffectAcpSchema.RequestPermissionResponse, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  }) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let readTextFileHandler: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
    let permissionHandler: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
    let onOutgoingResponse: AntigravityAdapterV2RuntimeInput["onOutgoingResponse"];
    let promptCount = 0;
    const instanceId = ProviderInstanceId.make("antigravity-swarm-routing-test");
    const threadId = ThreadId.make("thread-antigravity-swarm-routing");
    const cwd = input.cwd ?? process.cwd();
    const send = (update: EffectAcpSchema.SessionUpdate) =>
      sessionUpdate === undefined
        ? Effect.die("the adapter must handle session updates")
        : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
    const readTextFile = (request: EffectAcpSchema.ReadTextFileRequest) =>
      readTextFileHandler === undefined
        ? Effect.die("the adapter must handle client file reads")
        : readTextFileHandler(request, {
            requestId: `read-${request.path}`,
            method: "fs/read_text_file",
          });
    const requestPermission = (request: EffectAcpSchema.RequestPermissionRequest) => {
      const requestId = `perm-${request.toolCall.toolCallId}`;
      return permissionHandler === undefined
        ? Effect.die("the adapter must handle permission requests")
        : permissionHandler(request, {
            requestId,
            method: "session/request_permission",
          }).pipe(Effect.tap(() => onOutgoingResponse?.(requestId) ?? Effect.void));
    };
    const adapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      ...(input.profileDirectory === undefined ? {} : { profileDirectory: input.profileDirectory }),
      makeRuntime: (runtimeInput) => {
        onOutgoingResponse = runtimeInput.onOutgoingResponse;
        return makeAntigravityAcpRuntime({
          ...runtimeInput,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: runtimeInput.cwd,
            env: { T3_ACP_ANTIGRAVITY: "1" },
          },
        }).pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),
          Effect.map((runtime): RuntimeService => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdate = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            handleReadTextFile: (handler) =>
              Effect.sync(() => {
                readTextFileHandler = handler;
              }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            handleRequestPermission: (handler) =>
              Effect.sync(() => {
                permissionHandler = handler;
              }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            prompt: () => {
              promptCount += 1;
              return input.onPrompt({ turn: promptCount, send, readTextFile, requestPermission });
            },
          })),
        );
      },
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
    });
    const runtimeMode = input.runtimeMode ?? "full-access";
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode,
      interactionMode: "default",
      cwd,
    });
    const modelSelection = { instanceId, model: "gemini-test-low" } as const;
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("provider-session-antigravity-swarm-routing"),
      modelSelection,
      runtimePolicy,
    });
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    yield* session.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
      Effect.gen(function* () {
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (done(event)) return seen;
        }
      });
    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const now = yield* DateTime.now;
    const startTurn = (ordinal: number) =>
      session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-swarm-routing"),
          title: "Antigravity swarm routing",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make(`run-antigravity-swarm-routing-${ordinal}`),
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId: RunAttemptId.make(`attempt-antigravity-swarm-routing-${ordinal}`),
        rootNodeId: NodeId.make(`node-antigravity-swarm-routing-${ordinal}`),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message-antigravity-swarm-routing-${ordinal}`),
          text: `turn ${ordinal}`,
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
    return { session, threadId, startTurn, until };
  });

  it.effect(
    "keeps swarm worker tool calls off the parent timeline without duplicating transcript items or breaking colon tool ids",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-routing-",
        });
        const workerOneId = "9259a964-7b2f-4e51-9e65-e10519ce33f8";
        const workerTwoId = "a1b2c3d4-0000-4000-8000-000000000002";
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        yield* writeJson(records("mock-session-1", "swarm"), "members.json", {
          members: {
            coordinator: { conversation_id: "mock-session-1", role: "coordinator" },
            worker: { conversation_id: workerOneId, role: "worker", wake_mode: "mentions" },
            helper: { conversation_id: workerTwoId, role: "worker", wake_mode: "mentions" },
          },
        });
        yield* writeJson(records("mock-session-1", "subagents"), `${workerOneId}.json`, {
          conversationId: workerOneId,
          subagentDescriptor: { role: "Swarm Worker (worker)" },
        });
        yield* writeJson(records(workerOneId, "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Edit worker.ts",
          sourceMetadata: {
            tool: { toolCall: { id: "call_swarm_add", name: "swarm" } },
          },
        });
        const transcriptDir = records(workerOneId, "logs");
        yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(transcriptDir, "transcript.jsonl"),
          `${[
            { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Edit worker.ts" },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              tool_calls: [
                {
                  name: "edit_file",
                  args: {
                    Path: '"/project/worker.ts"',
                    Target: '"old"',
                    Replacement: '"new"',
                  },
                },
              ],
            },
            { step_index: 2, type: "GENERIC", status: "DONE", content: "Edited worker.ts" },
            { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n")}\n`,
        );

        const { threadId, startTurn, until } = yield* openSwarmRoutingSession({
          profileDirectory: profile,
          onPrompt: ({ turn, send }) =>
            Effect.gen(function* () {
              if (turn === 1) {
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: "call_swarm_add",
                  title: "Run swarm",
                  kind: "other",
                  status: "in_progress",
                  rawInput: { action: "add", name: "worker", brief: "Edit worker.ts" },
                });
                yield* send({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_swarm_add",
                  status: "completed",
                  rawOutput: { conversation_id: workerOneId, model: "gemini-test-low" },
                });
                // Normal colon-containing root tool calls (auto-approved step id & namespaced id) must stay on parent.
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: "mock-session-1:12",
                  title: "Read root.ts",
                  kind: "read",
                  status: "completed",
                  locations: [{ path: "/project/root.ts" }],
                });
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: "mcp:custom:1",
                  title: "Custom colon tool",
                  kind: "other",
                  status: "completed",
                });
                // Worker-prefixed tool calls must not leak onto parent, hold turn settlement, or overwrite parent plans.
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: `${workerOneId}:call_edit_1`,
                  title: "Edit worker.ts",
                  kind: "edit",
                  status: "in_progress",
                  locations: [{ path: "/project/worker.ts" }],
                });
                yield* send({
                  sessionUpdate: "tool_call_update",
                  toolCallId: `${workerOneId}:call_edit_1`,
                  status: "completed",
                });
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: `${workerOneId}:call_cmd_1`,
                  title: "Run worker tests",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { CommandLine: "pnpm test" },
                });
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: `${workerOneId}:call_steps_1`,
                  title: "Run update_steps",
                  kind: "other",
                  status: "in_progress",
                  rawInput: { steps: [{ title: "Worker private step", status: "in_progress" }] },
                });
                yield* send({
                  sessionUpdate: "tool_call_update",
                  toolCallId: `${workerOneId}:call_steps_1`,
                  status: "completed",
                });
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Coordinator waiting." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
                return { stopReason: "end_turn" as const };
              }
              // Turn 2: earlier-turn worker (known from Turn 1) and disk-known helper worker (only in members.json).
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: `${workerOneId}:call_turn2_read`,
                title: "Read worker-turn2.ts",
                kind: "read",
                status: "completed",
                locations: [{ path: "/project/worker-turn2.ts" }],
              });
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: `${workerTwoId}:call_helper_edit`,
                title: "Edit helper.ts",
                kind: "edit",
                status: "completed",
                locations: [{ path: "/project/helper.ts" }],
              });
              yield* send({ sessionUpdate: "usage_update", used: 1200, size: 1048576 });
              return { stopReason: "end_turn" as const };
            }),
        });

        yield* startTurn(1);
        const turn1PromptEvents = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed",
        );

        const parentTurn1PromptNativeIds = new Set(
          turn1PromptEvents.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === threadId &&
            event.turnItem.nativeItemRef !== null
              ? [event.turnItem.nativeItemRef.nativeId]
              : [],
          ),
        );
        assert.isTrue(parentTurn1PromptNativeIds.has("mock-session-1:12"));
        assert.isTrue(parentTurn1PromptNativeIds.has("mcp:custom:1"));
        assert.isFalse(
          parentTurn1PromptNativeIds.has(`${workerOneId}:call_edit_1`),
          "swarm worker edit tool must not leak onto the parent timeline",
        );
        assert.isFalse(
          parentTurn1PromptNativeIds.has(`${workerOneId}:call_cmd_1`),
          "swarm worker command tool must not leak onto the parent timeline",
        );
        assert.isFalse(
          parentTurn1PromptNativeIds.has(`${workerOneId}:call_steps_1`),
          "swarm worker update_steps must not leak onto the parent timeline",
        );
        assert.isEmpty(
          turn1PromptEvents.filter((event) => event.type === "plan.updated"),
          "a worker's update_steps must not overwrite the coordinator's task list",
        );

        const turn1Events = [
          ...turn1PromptEvents,
          ...(yield* until((event) => event.type === "turn.terminal")),
        ];
        const turn1Terminal = turn1Events.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");

        const childThread = turn1Events.find((event) => event.type === "app_thread.created");
        assert.isDefined(childThread);
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        const childTurn1Items = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId
            ? [event.turnItem]
            : [],
        );
        assert.isTrue(
          childTurn1Items.some((item) => item.type === "file_change"),
          "readSubagentTranscript projects the worker's typed file edit",
        );
        assert.isFalse(
          childTurn1Items.some(
            (item) =>
              item.type === "dynamic_tool" &&
              item.nativeItemRef?.nativeId?.includes("call_edit_1") === true,
          ),
          "forwarded worker tool calls must not duplicate readSubagentTranscript items",
        );

        yield* startTurn(2);
        const turn2Events = yield* until((event) => event.type === "turn.terminal");
        const parentTurn2NativeIds = new Set(
          turn2Events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === threadId &&
            event.turnItem.nativeItemRef !== null
              ? [event.turnItem.nativeItemRef.nativeId]
              : [],
          ),
        );
        assert.isFalse(parentTurn2NativeIds.has(`${workerOneId}:call_turn2_read`));
        assert.isFalse(parentTurn2NativeIds.has(`${workerTwoId}:call_helper_edit`));
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "routes swarm worker tool calls to the child thread when no transcript reader is configured",
    () =>
      Effect.gen(function* () {
        const workerId = "9259a964-7b2f-4e51-9e65-e10519ce33f8";
        const { threadId, startTurn, until } = yield* openSwarmRoutingSession({
          onPrompt: ({ send }) =>
            Effect.gen(function* () {
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_add",
                title: "Run swarm",
                kind: "other",
                status: "in_progress",
                rawInput: { action: "add", name: "worker", brief: "Inspect foo.ts" },
              });
              yield* send({
                sessionUpdate: "tool_call_update",
                toolCallId: "call_swarm_add",
                status: "completed",
                rawOutput: { conversation_id: workerId },
              });
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: `${workerId}:call_read_1`,
                title: "Read foo.ts",
                kind: "read",
                status: "in_progress",
                locations: [{ path: "/project/foo.ts" }],
              });
              yield* send({
                sessionUpdate: "tool_call_update",
                toolCallId: `${workerId}:call_read_1`,
                status: "completed",
              });
              yield* send({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
              return { stopReason: "end_turn" as const };
            }),
        });

        yield* startTurn(1);
        const events = yield* until((event) => event.type === "turn.terminal");
        const childThread = events.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        assert.isFalse(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === threadId &&
              event.turnItem.nativeItemRef?.nativeId?.includes("call_read_1") === true,
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.nativeItemRef?.nativeId === "call_swarm_add:tool:call_read_1" &&
              event.turnItem.status === "completed",
          ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["full-access", "approval-required"] as const)(
    "handles session/request_permission for swarm worker tool calls in %s mode",
    (runtimeMode) =>
      Effect.gen(function* () {
        const workerId = "9259a964-7b2f-4e51-9e65-e10519ce33f8";
        const permissionOutcome = yield* Deferred.make<EffectAcpSchema.RequestPermissionResponse>();
        const { session, threadId, startTurn, until } = yield* openSwarmRoutingSession({
          runtimeMode,
          onPrompt: ({ send, requestPermission }) =>
            Effect.gen(function* () {
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_add",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "add", name: "worker", brief: "Run command" },
                rawOutput: { conversation_id: workerId },
              });
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: `${workerId}:call_perm_1`,
                title: "Run rm -rf build",
                status: "pending",
                rawInput: { CommandLine: "rm -rf build" },
              });
              const response = yield* requestPermission({
                sessionId: "mock-session-1",
                toolCall: {
                  toolCallId: `${workerId}:call_perm_1`,
                  title: "Run rm -rf build",
                },
                options: [
                  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                  { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                ],
              });
              yield* Deferred.succeed(permissionOutcome, response);
              yield* send({
                sessionUpdate: "tool_call_update",
                toolCallId: `${workerId}:call_perm_1`,
                status: "completed",
              });
              yield* send({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
              return { stopReason: "end_turn" as const };
            }),
        });

        yield* startTurn(1);
        const events =
          runtimeMode === "approval-required"
            ? yield* Effect.gen(function* () {
                const beforeApproval = yield* until(
                  (event) =>
                    event.type === "runtime_request.updated" &&
                    event.runtimeRequest.status === "pending",
                );
                const pending = beforeApproval.findLast(
                  (event) => event.type === "runtime_request.updated",
                );
                assert.equal(pending?.type, "runtime_request.updated");
                assert.equal(
                  pending?.type === "runtime_request.updated" && pending.runtimeRequest.kind,
                  "command",
                  "tracked child tool kind must be preserved for permission classification",
                );
                if (pending?.type === "runtime_request.updated") {
                  yield* session.respondToRuntimeRequest({
                    requestId: pending.runtimeRequest.id,
                    decision: "accept",
                  });
                }
                return [
                  ...beforeApproval,
                  ...(yield* until((event) => event.type === "turn.terminal")),
                ];
              })
            : yield* until((event) => event.type === "turn.terminal");

        const response = yield* Deferred.await(permissionOutcome);
        assert.deepEqual(response, { outcome: { outcome: "selected", optionId: "allow_once" } });
        assert.isFalse(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === threadId &&
              event.turnItem.type !== "approval_request" &&
              event.turnItem.nativeItemRef?.nativeId?.includes("call_perm_1") === true,
          ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "repairs swarm worker client_view_file reads without leaking to parent or poisoning coordinator reads on the same path",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-reads-",
        });
        const sharedFile = path.join(workspace, "shared.ts");
        const secondFile = path.join(workspace, "second.ts");
        yield* fileSystem.writeFileString(sharedFile, "export const shared = 1;\n");
        yield* fileSystem.writeFileString(secondFile, "export const second = 2;\n");

        const workerId = "9259a964-7b2f-4e51-9e65-e10519ce33f8";
        const { threadId, startTurn, until } = yield* openSwarmRoutingSession({
          cwd: workspace,
          onPrompt: ({ send, readTextFile }) =>
            Effect.gen(function* () {
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_add",
                title: "Run swarm",
                kind: "other",
                status: "completed",
                rawInput: { action: "add", name: "worker", brief: "Read shared files" },
                rawOutput: { conversation_id: workerId },
              });
              // Worker read 1: served, never receives a terminal update from agy.
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: `${workerId}:call_worker_read_open`,
                title: "Running client_view_file",
                kind: "read",
                status: "pending",
                rawInput: { absolute_path: sharedFile },
                locations: [{ path: sharedFile }],
              });
              const workerOpenExit = yield* readTextFile({
                sessionId: workerId,
                path: sharedFile,
              }).pipe(Effect.exit);
              assert.isTrue(Exit.isSuccess(workerOpenExit));

              // Worker read 2: served, then agy sends an unrelated step error failure.
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: `${workerId}:call_worker_read_failed`,
                title: "Running client_view_file",
                kind: "read",
                status: "pending",
                rawInput: { absolute_path: secondFile },
                locations: [{ path: secondFile }],
              });
              const workerFailedExit = yield* readTextFile({
                sessionId: workerId,
                path: secondFile,
              }).pipe(Effect.exit);
              assert.isTrue(Exit.isSuccess(workerFailedExit));
              yield* send({
                sessionUpdate: "tool_call_update",
                toolCallId: `${workerId}:call_worker_read_failed`,
                status: "failed",
                rawOutput: "unrelated step error",
              });

              // Coordinator subsequently reads the same path after it disappears, so its read fails.
              yield* fileSystem.remove(sharedFile).pipe(Effect.orDie);
              yield* send({
                sessionUpdate: "tool_call",
                toolCallId: "call_coord_read_failed",
                title: "Running client_view_file",
                kind: "read",
                status: "pending",
                rawInput: { absolute_path: sharedFile },
                locations: [{ path: sharedFile }],
              });
              const coordReadExit = yield* readTextFile({
                sessionId: "mock-session-1",
                path: sharedFile,
              }).pipe(Effect.exit);
              assert.isTrue(Exit.isFailure(coordReadExit));
              yield* send({
                sessionUpdate: "tool_call_update",
                toolCallId: "call_coord_read_failed",
                status: "failed",
                rawOutput: "file not found",
              });

              yield* send({ sessionUpdate: "usage_update", used: 1000, size: 1048576 });
              return { stopReason: "end_turn" as const };
            }),
        });

        yield* startTurn(1);
        const events = yield* until((event) => event.type === "turn.terminal");
        const childThread = events.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        assert.isFalse(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === threadId &&
              (event.turnItem.nativeItemRef?.nativeId?.includes("call_worker_read_open") === true ||
                event.turnItem.nativeItemRef?.nativeId?.includes("call_worker_read_failed") ===
                  true),
          ),
          "worker client_view_file reads and synthetic completions must stay off the parent timeline",
        );

        const childReadStatuses = (callId: string) =>
          events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.nativeItemRef?.nativeId === `call_swarm_add:tool:${callId}`
              ? [event.turnItem.status]
              : [],
          );
        assert.equal(
          childReadStatuses("call_worker_read_open").at(-1),
          "completed",
          "served worker client_view_file read should complete on the child thread",
        );
        assert.equal(
          childReadStatuses("call_worker_read_failed").at(-1),
          "completed",
          "later unrelated failure on a served worker read should be repaired to completed",
        );

        const coordReadStatuses = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === threadId &&
          event.turnItem.nativeItemRef?.nativeId === "call_coord_read_failed"
            ? [event.turnItem.status]
            : [],
        );
        assert.isNotEmpty(coordReadStatuses);
        assert.isFalse(
          coordReadStatuses.includes("completed"),
          "worker served read must not poison a subsequent coordinator read on the same path",
        );
        assert.equal(coordReadStatuses.at(-1), "failed");
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 failed edits", () => {
  // Frames as agy 1.5.21 sent them for an `edit_file` whose Target was not in the file.
  it.effect("keeps the tool's error on a failed file change", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
              content: [{ type: "content", content: { type: "text", text: error } }],
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the tool's error when the failed update resends no content", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 command exits", () => {
  it.effect("records a completed run_command with a nonzero exit code as failed", () =>
    Effect.gen(function* () {
      const shell = {
        toolCallId: "call_nonzero_cmd",
        kind: "execute",
        title: "Running vp test",
        rawInput: { CommandLine: "vp test" },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...shell, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...shell,
              status: "completed",
              rawOutput: { output: "1 test failed", exit_code: 1 },
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));

      const lastNode = events.findLast(
        (event) =>
          event.type === "node.updated" && event.node.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.equal(lastNode?.type === "node.updated" ? lastNode.node.status : undefined, "failed");

      const lastItem = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.isTrue(lastItem?.type === "turn_item.updated");
      const item = lastItem?.type === "turn_item.updated" ? lastItem.turnItem : undefined;
      assert.equal(item?.type, "command_execution");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "command_execution" ? item.exitCode : undefined, 1);

      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});
