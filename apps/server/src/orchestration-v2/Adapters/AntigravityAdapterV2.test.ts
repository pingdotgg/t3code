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
      const abortedBeforeSend = yield* Deferred.make<void>();
      const prompt = yield* Effect.forkChild(
        runtime.prompt({ prompt: [] }, { dispatched, abortedBeforeSend }),
        {
          startImmediately: true,
        },
      );

      yield* runtime.cancel;

      assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(abortedBeforeSend));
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

  it.effect("reads the folders the policy adds until they change or are removed", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-added-folders-test");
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
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const folderWith = Effect.fn(function* (name: string) {
        const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-ag-${name}-` });
        const file = path.join(folder, "note.txt");
        yield* fileSystem.writeFileString(file, `from ${name}`);
        return { folder, file };
      });
      const primary = yield* folderWith("primary");
      const added = yield* folderWith("added");
      const replacement = yield* folderWith("replacement");
      const linkTarget = yield* folderWith("link-target");
      const unrelated = yield* folderWith("unrelated");
      // The user added this folder by a path that is a link to it.
      const linkedFolder = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-links-" }),
        "linked",
      );
      yield* fileSystem.symlink(linkTarget.folder, linkedFolder);
      const escapingLink = path.join(added.folder, "escape.txt");
      yield* fileSystem.symlink(unrelated.file, escapingLink);

      const policyFor = (extraRoots: ReadonlyArray<string>) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: primary.folder,
          ...(extraRoots.length === 0
            ? {}
            : {
                workspace: {
                  folders: extraRoots.map((folder) => ({
                    name: path.basename(folder),
                    path: folder,
                    isGitRepository: false,
                  })),
                  extraRoots,
                },
              }),
        });
      const threadId = ThreadId.make("thread-antigravity-added-folders");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const openPolicy = policyFor([added.folder, linkedFolder]);
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-added-folders"),
        modelSelection,
        runtimePolicy: openPolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: openPolicy,
      });
      const handleRead = readTextFile;
      if (handleRead === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const read = (filePath: string) =>
        handleRead(
          { sessionId: "mock-session-1", path: filePath },
          { requestId: "test-read", method: "fs/read_text_file" },
        ).pipe(
          Effect.match({
            onFailure: (error) => error.message,
            onSuccess: (response) => response.content,
          }),
        );
      const outside = (filePath: string) => `Path '${filePath}' is outside the session workspace.`;
      const settleTurnWith = Effect.fn(function* (
        ordinal: number,
        extraRoots: ReadonlyArray<string>,
      ) {
        const terminal = yield* session.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              modelSelection,
              runtimePolicy: policyFor(extraRoots),
              now: yield* DateTime.now,
              ordinal,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Fiber.join(terminal);
      });

      assert.equal(yield* read(added.file), "from added");
      const viaLinkedFolder = path.join(linkedFolder, "note.txt");
      assert.equal(yield* read(viaLinkedFolder), "from link-target");
      assert.equal(yield* read(linkTarget.file), "from link-target");
      assert.equal(yield* read(escapingLink), outside(escapingLink));
      assert.equal(yield* read(unrelated.file), outside(unrelated.file));
      assert.equal(yield* read(replacement.file), outside(replacement.file));

      yield* settleTurnWith(1, [replacement.folder]);
      assert.equal(yield* read(replacement.file), "from replacement");
      assert.equal(yield* read(added.file), outside(added.file));
      assert.equal(yield* read(viaLinkedFolder), outside(viaLinkedFolder));
      assert.equal(yield* read(linkTarget.file), outside(linkTarget.file));

      yield* settleTurnWith(2, []);
      assert.equal(yield* read(replacement.file), outside(replacement.file));
      assert.equal(yield* read(primary.file), "from primary");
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
    readonly initialNativeThreadId?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly onPromptWireSettled?: () => Effect.Effect<void>;
    readonly onPromptCallback?: () => Effect.Effect<void>;
    readonly onPromptErrorCallback?: () => Effect.Effect<void>;
    readonly onUsageOutcomeCheck?: () => Effect.Effect<void>;
    readonly onPostSettleUsageOutcomeCheck?: () => Effect.Effect<void>;
    readonly onSessionUpdateInPermit?: (
      notification: EffectAcpSchema.SessionNotification,
    ) => Effect.Effect<void>;
    readonly onInterruptBeforePermit?: () => Effect.Effect<void>;
    readonly onBusyPromptRetrySleep?: () => Effect.Effect<void>;
    readonly onUserInputProbe?: (found: boolean) => Effect.Effect<void>;
    readonly onOwnUserInputIndexLookup?: () => Effect.Effect<void>;
    readonly onInitialPrompt?: (input: {
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly promptOptions: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"]
      >[1];
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly onBeforeSteerDispatch?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly promptOptions: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"]
      >[1];
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly onCancel?: () => Effect.Effect<void>;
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
          }).pipe(Effect.andThen(options?.onCancel?.() ?? Effect.void)),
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
              if (prompts.length === 1 && options?.onInitialPrompt !== undefined) {
                const handled = yield* options.onInitialPrompt({
                  prompt: payload.prompt,
                  promptOptions,
                  send,
                });
                if (handled !== undefined) return handled;
              }
              if (prompts.length > 1 && options?.onBeforeSteerDispatch !== undefined) {
                const handled = yield* options.onBeforeSteerDispatch({
                  attempt: prompts.length - 1,
                  prompt: payload.prompt,
                  promptOptions,
                  send,
                });
                if (handled !== undefined) return handled;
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
            ...(baseFlavor.watchPromptOutcome === undefined ||
            (options?.onUserInputProbe === undefined &&
              options?.onOwnUserInputIndexLookup === undefined)
              ? {}
              : {
                  watchPromptOutcome: (sessionId, turnStart, watchOptions) =>
                    baseFlavor.watchPromptOutcome!(sessionId, turnStart, watchOptions).pipe(
                      Effect.map((check) => {
                        const originalHasUserInput = check.hasUserInputSinceBaseline;
                        const originalOwnUserInputIndex = check.ownUserInputIndex;
                        return Object.assign(check, {
                          ...(originalHasUserInput !== undefined &&
                          options?.onUserInputProbe !== undefined
                            ? {
                                hasUserInputSinceBaseline: () =>
                                  originalHasUserInput().pipe(
                                    Effect.tap((found) => options.onUserInputProbe!(found)),
                                  ),
                              }
                            : {}),
                          ...(originalOwnUserInputIndex !== undefined &&
                          options?.onOwnUserInputIndexLookup !== undefined
                            ? {
                                ownUserInputIndex: (
                                  ...args: Parameters<typeof originalOwnUserInputIndex>
                                ) =>
                                  options.onOwnUserInputIndexLookup!().pipe(
                                    Effect.andThen(() => originalOwnUserInputIndex(...args)),
                                  ),
                              }
                            : {}),
                        });
                      }),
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
            ...(options?.onPromptWireSettled === undefined
              ? {}
              : { afterPromptWireSettled: options.onPromptWireSettled }),
            ...(options?.onPromptCallback === undefined
              ? {}
              : { afterPromptCallback: options.onPromptCallback }),
            ...(options?.onPromptErrorCallback === undefined
              ? {}
              : { afterPromptErrorCallback: options.onPromptErrorCallback }),
            ...(options?.onUsageOutcomeCheck === undefined
              ? {}
              : { afterUsageOutcomeCheck: options.onUsageOutcomeCheck }),
            ...(options?.onPostSettleUsageOutcomeCheck === undefined
              ? {}
              : { afterPostSettleUsageOutcomeCheck: options.onPostSettleUsageOutcomeCheck }),
            ...(options?.onSessionUpdateInPermit === undefined
              ? {}
              : { onSessionUpdateInPermit: options.onSessionUpdateInPermit }),
            ...(options?.onInterruptBeforePermit === undefined
              ? {}
              : { beforeInterruptPermit: options.onInterruptBeforePermit }),
            ...(options?.onBusyPromptRetrySleep === undefined
              ? {}
              : { onBusyPromptRetrySleep: options.onBusyPromptRetrySleep }),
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
    ...(options?.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: options.initialNativeThreadId }),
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
  const startTurn = (ordinal: number, continuation: boolean, text = "chart the throughput") =>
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
        text,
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

  // Command 2 finishes during reply 1; agy dequeues command 2 after reply 1's usage_update and
  // needs >3 s before streaming reply 2. Wait for reply 2 (bounded by the 2-minute quiet limit),
  // but still finalize at 3 s when both commands were batched into reply 1.
  it.effect.each([{ case: "separate second wake", batched: false, stalls: false }])(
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

  // A wake run has no prompt of its own, yet agy can keep working in it for minutes.
  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-agy-steer-continuation-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      let nextIdx = 0;
      const appendStatusSteps = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
          for (const [type, status, payload] of steps) {
            insert.run(nextIdx++, type, status, payload);
          }
        } finally {
          database.close();
        }
      };

      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
        { profileDirectory },
      );
      const { session, providerThread, command, offers, send, startTurn, until, throughTerminal } =
        opened;
      yield* startTurn(1, false);
      appendStatusSteps([
        [14, 3, Buffer.from("start daemon")],
        [15, 3, Buffer.from("I'll render once the fetch finishes.")],
      ]);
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
      // A late wake PLANNER_RESPONSE(DONE) with no steer USER_INPUT must not complete the steer.
      appendStatusSteps([[15, 3, Buffer.from("Late wake answer without processing the steer.")]]);
      yield* TestClock.adjust("16 minutes");
      const silent = yield* until((event) => event.type === "turn.terminal");
      const terminal = silent.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "failed",
        "a silent steer prompt must still hit the inactivity timeout even if a late wake reply completes",
      );
      const steerStatuses = silent.flatMap((event) =>
        event.type === "steer.updated" && event.messageId === "message-antigravity-steer"
          ? [event.status]
          : [],
      );
      assert.notInclude(
        steerStatuses,
        "completed",
        "an unanswered steer must not be marked completed from a late wake planner response",
      );
      assert.equal(steerStatuses.at(-1), "pending");
    }).pipe(Effect.provide(layerSession)),
  );

  const makeStatusStepAppender = Effect.fn("makeStatusStepAppender")(function* (prefix: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix });
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fileSystem.makeDirectory(conversations, { recursive: true });
    const dbPath = path.join(conversations, "mock-session-1.db");
    let nextIdx = 0;
    const appendStatusSteps = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) => {
      const database = new NodeSqlite.DatabaseSync(dbPath);
      try {
        database.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
        for (const [type, status, payload] of steps) {
          insert.run(nextIdx++, type, status, payload);
        }
      } finally {
        database.close();
      }
    };
    return { profileDirectory, dbPath, appendStatusSteps };
  });

  it.effect("ignores a late prior-wake 502 written before a continuation steer's USER_INPUT", () =>
    Effect.gen(function* () {
      const { profileDirectory, appendStatusSteps } =
        yield* makeStatusStepAppender("t3-agy-steer-late-502-");
      const badGateway = Buffer.from(
        "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
      );
      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
        { profileDirectory },
      );
      yield* opened.startTurn(1, false);
      appendStatusSteps([
        [14, 3, Buffer.from("start daemon")],
        [15, 3, Buffer.from("I'll render once the fetch finishes.")],
      ]);
      yield* opened.throughTerminal;
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(opened.offers, 1);
      yield* opened.offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* opened.startTurn(2, true);
      const followUp = { toolCallId: "call_build_502", kind: "execute", title: "vp run build" };
      yield* opened.send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      const continued = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );
      const providerTurnId = continued.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* opened.session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-2"),
        providerThread: opened.providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer-late-502"),
          text: "Skip the build",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* opened.send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      const postSteerDaemon = {
        toolCallId: "call_post_steer_daemon",
        kind: "execute",
        title: "node watch_post_steer.mjs",
        rawInput: {
          CommandLine: "node watch_post_steer.mjs",
          IsDaemon: true,
          WaitMsBeforeAsync: 500,
        },
      } as const;
      yield* opened.send({
        sessionUpdate: "tool_call",
        ...postSteerDaemon,
        status: "in_progress",
      });
      appendStatusSteps([
        [17, 3, badGateway],
        [14, 3, Buffer.from("Skip the build")],
        [15, 3, Buffer.from("Skipped the build.")],
      ]);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Skipped the build." },
      });
      yield* opened.send(opened.usage);
      yield* opened.releaseSteer;
      const finished = yield* opened.until((event) => event.type === "turn.terminal");
      const terminal = finished.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "completed",
        "a late prior-wake 502 before the steer USER_INPUT must not fail a successful steer",
      );

      // The next clean detached wake must inherit the replacement error bound so it does not
      // rediscover the old predecessor 502 from before the steer's USER_INPUT.
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...postSteerDaemon,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      appendStatusSteps([[15, 3, Buffer.from("Post-steer detached wake finished cleanly.")]]);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Post-steer detached wake finished cleanly." },
      });
      yield* opened.send(opened.usage);
      assert.lengthOf(opened.offers, 2);
      yield* opened.offers[1]!.dispatchIfCurrent!(Effect.void);
      yield* opened.startTurn(3, true);
      yield* TestClock.adjust("3 seconds");
      const wakeFinished = yield* opened.until((event) => event.type === "turn.terminal");
      const wakeTerminal = wakeFinished.at(-1);
      assert.equal(
        wakeTerminal?.type === "turn.terminal" && wakeTerminal.status,
        "completed",
        "handed-off watcher after a steered turn must preserve its own-input error bound for the next wake",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not complete a second continuation steer from an uncommitted first steer's delayed USER_INPUT",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-cont-double-steer-",
        );
        const opened = yield* openSessionWithRunningCommand(
          { IsDaemon: true, WaitMsBeforeAsync: 500 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          { profileDirectory },
        );
        yield* opened.startTurn(1, false);
        appendStatusSteps([
          [14, 3, Buffer.from("Turn 1 prompt")],
          [15, 3, Buffer.from("I'll render once the fetch finishes.")],
        ]);
        yield* opened.throughTerminal;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        assert.lengthOf(opened.offers, 1);
        yield* opened.offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* opened.startTurn(2, true);
        const followUp = { toolCallId: "call_cont_double", kind: "execute", title: "vp run build" };
        yield* opened.send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
        const continued = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
        );
        const providerTurnId = continued.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-cont-steer-a"),
            text: "Steer A",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const steerBId = MessageId.make("message-antigravity-cont-steer-b");
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: steerBId,
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* opened.send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
        // Only Steer A's delayed USER_INPUT and reply land in SQLite; Steer B is never processed.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer A")],
          [15, 3, Buffer.from("Steer A finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const silent = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = silent.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "Turn 1's USER_INPUT must not make Steer B's offset zero when Steer A has not committed its input",
        );
        const steerBStatuses = silent.flatMap((event) =>
          event.type === "steer.updated" && event.messageId === steerBId ? [event.status] : [],
        );
        assert.notInclude(steerBStatuses, "completed");
        assert.equal(steerBStatuses.at(-1), "pending");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "revalidates an early pre-ownership usage check 502 once a steer's own USER_INPUT commits",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } =
          yield* makeStatusStepAppender("t3-agy-early-usage-502-");
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          },
        );
        yield* opened.startTurn(1, false);
        const settled = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const providerTurnId = settled.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("initial prompt")],
          [15, 3, Buffer.from("I'll render once the fetch finishes.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-early-usage-steer"),
            text: "Steer while command runs",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Predecessor's delayed 502 + usage_update arrive BEFORE SQLite commits the steer's USER_INPUT.
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Delayed predecessor 502" },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("100 millis");
        // Now the steer's own USER_INPUT and successful reply commit and the command finishes.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer while command runs")],
          [15, 3, Buffer.from("Steer succeeded cleanly.")],
        ]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer succeeded cleanly." },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = finished.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "completed",
          "an early 502 recorded before replacement ownership must be cleared once the steer's USER_INPUT commits",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not complete an unanswered steer when SQLite was locked during the initial prompt baseline",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-locked-initial-steer-",
        );
        // Create the DB first so an exclusive lock makes initial baseline capture return typedOnly.
        appendStatusSteps([]);
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
          },
        );
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.startTurn(1, false);
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Prompt A thinking." },
        });
        const beforeSteer = yield* opened.until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        const steerId = MessageId.make("message-antigravity-locked-initial-steer");
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: steerId,
            text: "Unanswered steer B after locked initial baseline",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Only Prompt A's delayed USER_INPUT and DONE planner response land; steer B hangs.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Prompt A finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const silent = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = silent.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "an unanswered steer must not complete from Prompt A's delayed USER_INPUT when Prompt A's baseline was unavailable",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not shift steer ownership when Prompt A commits after a locked initial baseline",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-locked-initial-committed-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        appendStatusSteps([]);
        const steerBGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let steerCount = 0;
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onSteerPrompt: () => {
              steerCount += 1;
              return Deferred.await(steerCount === 1 ? steerBGate : steerCGate);
            },
          },
        );
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.startTurn(1, false);
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Prompt A thinking." },
        });
        const beforeSteer = yield* opened.until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        // Prompt A commits its USER_INPUT before Steer B captures the first usable baseline.
        appendStatusSteps([[14, 3, Buffer.from("Prompt A")]]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-locked-committed-steer-b"),
            text: "Steer B after Prompt A committed",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Delayed 502 from Prompt A lands before Steer B's own USER_INPUT + answer.
        appendStatusSteps([
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer B after Prompt A committed")],
          [15, 3, Buffer.from("Steer B answered.")],
        ]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer B answered." },
        });
        yield* opened.send(opened.usage);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-locked-committed-steer-c"),
            text: "Steer C after Steer B committed",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        appendStatusSteps([
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer C after Steer B committed")],
          [15, 3, Buffer.from("Steer C answered.")],
        ]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer C answered." },
        });
        yield* opened.send(opened.usage);
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = finished.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "completed",
          "committed Prompt A after a locked fresh baseline must not shift Steer B or Steer C ownership by +1",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not complete an unanswered continuation steer from Turn 1's delayed USER_INPUT",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-continuation-uncommitted-turn1-",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.never,
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1 completes cleanly BEFORE SQLite commits Prompt 1's USER_INPUT.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // Detached wake triggers Continuation Turn 2; Turn 2 is steered before Prompt 1 commits.
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background wake update." },
        });
        yield* opened.startTurn(2, true);
        const turn2Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn2Id = turn2Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread: opened.providerThread,
          providerTurnId: turn2Id,
          message: {
            messageId: MessageId.make("message-antigravity-continuation-unanswered-steer"),
            text: "Unanswered continuation steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Only Prompt 1's delayed USER_INPUT + DONE planner response commit; steer B never answers.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1")],
          [15, 3, Buffer.from("Prompt 1 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "failed",
          "an unanswered continuation steer must not falsely complete from Turn 1's delayed USER_INPUT",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "clears a detached pre-ownership 502 on continuation attach once the steered turn's USER_INPUT commits",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-detached-unowned-502-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          },
        );
        yield* opened.startTurn(1, false);
        const settled = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const providerTurnId = settled.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("initial prompt")],
          [15, 3, Buffer.from("Started daemon.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-detached-unowned-steer"),
            text: "Steer before daemon wake",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1 finishes cleanly before SQLite flushes the steer's USER_INPUT.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Daemon ready.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // While idle, a predecessor 502 is in SQLite BEFORE the steer's USER_INPUT commits, and a
        // detached wake sends usage_update which inspects the handed-off steer watcher.
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Daemon wake follow-up." },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("100 millis");
        // Now the steer's own USER_INPUT and reply commit before the continuation completes.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer before daemon wake")],
          [15, 3, Buffer.from("Daemon wake follow-up.")],
        ]);
        yield* opened.startTurn(2, true);
        yield* TestClock.adjust("3 seconds");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "completed",
          "continuation must clear a detached pre-ownership 502 once the handed-off steer watcher observes its own USER_INPUT",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "carries uncommitted Turn 1 prompt counts across an ordinary Turn 2 into a later steer",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-ordinary-turn2-carryover-",
        );
        const turn2PromptReached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(turn2PromptReached, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.never,
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1");
        yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1 completes cleanly BEFORE SQLite commits Prompt 1's USER_INPUT.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // Ordinary Turn 2 attaches while Prompt 1's USER_INPUT is still uncommitted.
        yield* opened.startTurn(2, false, "Prompt 2");
        const turn2Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn2Id = turn2Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* Deferred.await(turn2PromptReached);
        // Prompt 1 commits before Steer C captures its baseline, while Prompt 2 is still uncommitted.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1")],
          [15, 3, Buffer.from("Prompt 1 finished.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread: opened.providerThread,
          providerTurnId: turn2Id,
          message: {
            messageId: MessageId.make("message-antigravity-ordinary-turn2-steer-c"),
            text: "Unanswered Steer C",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Only Prompt 2's delayed USER_INPUT + DONE planner response commit; Steer C hangs.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 2")],
          [15, 3, Buffer.from("Prompt 2 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "failed",
          "Steer C after an ordinary Turn 2 must not falsely complete from Prompt 2's delayed USER_INPUT",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves uncommitted prompt counts across a soft interrupt into a continuation steer",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-soft-interrupt-anchor-",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.never,
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1");
        const settled = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        // Soft-interrupt Turn 1 before SQLite commits Prompt 1's USER_INPUT.
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Detached wake starts Continuation Turn 2; Steer B hangs before Prompt 1 commits.
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background wake update." },
        });
        yield* opened.startTurn(2, true);
        const turn2Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn2Id = turn2Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread: opened.providerThread,
          providerTurnId: turn2Id,
          message: {
            messageId: MessageId.make("message-antigravity-soft-interrupt-steer-b"),
            text: "Unanswered continuation steer after soft interrupt",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Only Turn 1's delayed USER_INPUT + DONE planner response commit; Steer B never answers.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1")],
          [15, 3, Buffer.from("Prompt 1 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "failed",
          "soft interrupt must preserve uncommitted prompt counts so a continuation steer cannot complete from Turn 1's delayed USER_INPUT",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "anchors a resumed session before Turn 1 so a locked Turn 1 still protects a later steer",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-resumed-pre-dispatch-anchor-",
        );
        // Historical steps already in SQLite before resuming the session.
        appendStatusSteps([
          [14, 3, Buffer.from("Please continue with the other changes.")],
          [15, 3, Buffer.from("Earlier session reply.")],
        ]);
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            profileDirectory,
            initialNativeThreadId: "mock-session-1",
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onSteerPrompt: () => Effect.never,
          },
        );
        // Lock SQLite exclusively while Turn 1 captures its own baseline after resume.
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.startTurn(1, false, "continue");
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Resumed Turn 1 thinking." },
        });
        const beforeSteer = yield* opened.until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-resumed-steer-b"),
            text: "Unanswered steer B on resumed session",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Only Turn 1's delayed USER_INPUT ("continue") + DONE planner response commit; Steer B hangs.
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Turn 1 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turnDone = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = turnDone.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "resumed session pre-dispatch anchor must keep Steer B from completing on locked Turn 1's delayed USER_INPUT",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("bounds ordinary Turn 2 errors and refusals to Turn 2's own USER_INPUT", () =>
    Effect.gen(function* () {
      const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
        "t3-agy-ordinary-turn2-ownership-",
      );
      const badGateway = Buffer.from(
        "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
      );
      const quotaError = Buffer.from(
        "Agent execution terminated due to error.\u0012You have exhausted your capacity on this model. Your quota will reset after 4m42s. STATUS_QUOTA_ERROR",
      );
      const turn2Reached = yield* Deferred.make<void>();
      const turn2Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const turn3Reached = yield* Deferred.make<void>();
      const turn3Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
        {
          profileDirectory,
          onSteerPrompt: ({ attempt, send }) =>
            Effect.gen(function* () {
              if (attempt === 1) {
                yield* Deferred.succeed(turn2Reached, undefined);
                const result = yield* Deferred.await(turn2Release);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Turn 2 answered cleanly." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return result;
              }
              yield* Deferred.succeed(turn3Reached, undefined);
              return yield* Deferred.await(turn3Release);
            }),
        },
      );
      yield* opened.startTurn(1, false, "Prompt 1");
      yield* opened.throughPromptSettled;
      yield* Queue.take(opened.promptSettledWithBackgroundWork);
      appendStatusSteps([
        [14, 3, Buffer.from("Prompt 1")],
        [15, 3, Buffer.from("Turn 1 done.")],
      ]);
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Done.", exit_code: 0 },
      });
      yield* opened.send(opened.usage);
      yield* TestClock.adjust("3 seconds");
      const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn1Terminal = turn1Done.at(-1);
      assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");

      // Ordinary Turn 2: late Turn 1 502 lands after Turn 2's baseline, before Turn 2's USER_INPUT.
      yield* opened.startTurn(2, false, "Prompt 2");
      yield* Deferred.await(turn2Reached);
      appendStatusSteps([
        [17, 3, badGateway],
        [14, 3, Buffer.from("Prompt 2")],
        [15, 3, Buffer.from("Turn 2 answered cleanly.")],
      ]);
      yield* Deferred.succeed(turn2Release, { stopReason: "end_turn" });
      const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn2Terminal = turn2Done.at(-1);
      assert.equal(
        turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
        "completed",
        "a late Turn 1 502 committed before Turn 2's USER_INPUT must not fail Turn 2",
      );

      // Ordinary Turn 3: late Turn 2 quota error lands after Turn 3's baseline before Turn 3's USER_INPUT.
      yield* opened.startTurn(3, false, "Prompt 3");
      yield* Deferred.await(turn3Reached);
      appendStatusSteps([[17, 3, quotaError]]);
      yield* Deferred.succeed(turn3Release, { stopReason: "refusal" });
      const turn3Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn3Terminal = turn3Done.at(-1);
      assert.equal(turn3Terminal?.type, "turn.terminal");
      if (turn3Terminal?.type === "turn.terminal") {
        assert.equal(turn3Terminal.status, "failed");
        assert.equal(turn3Terminal.failure?.class, "usage_limit");
        assert.equal(turn3Terminal.failure?.code, "QUOTA_EXHAUSTED");
        assert.equal(
          turn3Terminal.failure?.resetAt ?? null,
          null,
          "a Turn 3 refusal before Turn 3's USER_INPUT must not borrow a prior turn's 429 resetAt",
        );
      }
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("retains steer ownership when a soft interrupt captures a pre-ownership 502", () =>
    Effect.gen(function* () {
      const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
        "t3-agy-soft-interrupt-pre-ownership-502-",
      );
      const badGateway = Buffer.from(
        "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
      );
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
        {
          profileDirectory,
          onSteerPrompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
        },
      );
      yield* opened.startTurn(1, false, "initial prompt");
      const settled = yield* opened.throughPromptSettled;
      yield* Queue.take(opened.promptSettledWithBackgroundWork);
      const turn1Id = settled.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      appendStatusSteps([
        [14, 3, Buffer.from("initial prompt")],
        [15, 3, Buffer.from("Started daemon.")],
      ]);
      yield* opened.session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread: opened.providerThread,
        providerTurnId: turn1Id,
        message: {
          messageId: MessageId.make("message-antigravity-soft-interrupt-502-steer"),
          text: "Steer B before soft interrupt",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* Queue.take(opened.promptSettledWithBackgroundWork);
      // Predecessor 502 lands before Steer B's USER_INPUT; soft interrupt captures it as tentative
      // while replacing postSettleOutcomeCheck with a fresh baseline.
      appendStatusSteps([[17, 3, badGateway]]);
      yield* opened.session.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: turn1Id,
      });
      const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn1Terminal = turn1Done.at(-1);
      assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "interrupted");
      // Steer B's USER_INPUT and clean detached follow-up commit; Continuation Turn 2 completes cleanly.
      appendStatusSteps([
        [14, 3, Buffer.from("Steer B before soft interrupt")],
        [15, 3, Buffer.from("Clean detached reply.")],
      ]);
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Daemon ready.", exit_code: 0 },
      });
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Clean detached reply." },
      });
      yield* opened.send(opened.usage);
      yield* opened.startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn2Terminal = turn2Done.at(-1);
      assert.equal(
        turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
        "completed",
        "continuation must clear a soft-interrupt tentative 502 once the original steer watcher observes its own USER_INPUT",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not complete an unanswered ordinary Turn 2 from Turn 1's delayed PLANNER_RESPONSE",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-ordinary-turn2-delayed-reply-",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.never,
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1");
        yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1's USER_INPUT commits before Turn 2 starts, but Turn 1's DONE planner row is delayed.
        appendStatusSteps([[14, 3, Buffer.from("Prompt 1")]]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // Ordinary Turn 2 starts with 0 outstanding prior inputs; only Turn 1's delayed DONE reply lands.
        yield* opened.startTurn(2, false, "Prompt 2");
        yield* opened.until((event) => event.type === "provider_turn.updated");
        appendStatusSteps([[15, 3, Buffer.from("Turn 1 delayed planner reply.")]]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "failed",
          "an unanswered ordinary Turn 2 must not complete from Turn 1's delayed PLANNER_RESPONSE",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves a queued wake 502 behind Turn 1's delayed USER_INPUT across an intervening Turn 2",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-wake-502-after-delayed-turn1-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        const turn2Reached = yield* Deferred.make<void>();
        const turn2Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ send }) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(turn2Reached, undefined);
                const result = yield* Deferred.await(turn2Release);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Turn 2 answered cleanly." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return result;
              }),
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1");
        yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1 completes before SQLite commits Turn 1's USER_INPUT.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // Detached wake queues a continuation while Turn 1's USER_INPUT is still uncommitted.
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Detached wake error output." },
        });
        assert.lengthOf(opened.offers, 1);
        // Intervening ordinary Turn 2 starts with 1 outstanding prior input.
        yield* opened.startTurn(2, false, "Prompt 2");
        yield* Deferred.await(turn2Reached);
        // SQLite commits Turn 1 -> wake 502 -> Turn 2 input -> clean Turn 2 reply.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1")],
          [15, 3, Buffer.from("Turn 1 reply.")],
          [17, 3, badGateway],
          [14, 3, Buffer.from("Prompt 2")],
          [15, 3, Buffer.from("Turn 2 answered cleanly.")],
        ]);
        yield* Deferred.succeed(turn2Release, { stopReason: "end_turn" });
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "completed");
        // Queued Continuation Turn 3 must fail with the wake's 502.
        yield* opened.startTurn(3, true);
        yield* TestClock.adjust("3 seconds");
        const turn3Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn3Terminal = turn3Done.at(-1);
        assert.equal(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status,
          "failed",
          "wake reread must skip Turn 1's delayed USER_INPUT and preserve the wake 502 before Turn 2's USER_INPUT",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not turn an ambiguous historical text match on a double-locked resume into a trusted completion anchor",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-double-locked-ambiguous-continue-",
        );
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Historical reply.")],
        ]);
        const steerBGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let steerAttempt = 0;
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        let opened: Effect.Success<ReturnType<typeof openSessionWithRunningCommand>>;
        try {
          // Lock SQLite exclusively across both resumed openSession anchor and Turn 1 baseline.
          lockConn.exec("BEGIN EXCLUSIVE");
          opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              profileDirectory,
              initialNativeThreadId: "mock-session-1",
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: () => {
                steerAttempt += 1;
                return steerAttempt === 1 ? Deferred.await(steerBGate) : Effect.never;
              },
            },
          );
          yield* opened.startTurn(1, false, "continue");
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Prompt A thinking." },
        });
        const beforeSteer = yield* opened.until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const turnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        // Steer B matches historical "continue" text while Prompt A is still uncommitted.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turnId,
          message: {
            messageId: MessageId.make("message-antigravity-ambiguous-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Steer C starts before either A or B commits; only A and B commit inputs + DONE replies.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turnId,
          message: {
            messageId: MessageId.make("message-antigravity-ambiguous-steer-c"),
            text: "Unanswered Steer C",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Prompt A finished.")],
          [14, 3, Buffer.from("Steer B")],
          [15, 3, Buffer.from("Steer B finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turnDone = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = turnDone.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "ambiguous historical match on Steer B must preserve conservative completion count for Steer C",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not count a pre-dispatch cancelled prompt against Turn 2's completion ownership",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-pre-dispatch-cancel-anchor-",
        );
        const turn1Waiting = yield* Deferred.make<void>();
        const turn1Cancel = yield* Deferred.make<void>();
        const turn2Reached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onInitialPrompt: ({ promptOptions }) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(turn1Waiting, undefined);
                yield* Deferred.await(turn1Cancel);
                // Matches AntigravityAdapterV2 profile MCP wait cancel: aborted before reaching agy.
                if (promptOptions?.abortedBeforeSend !== undefined) {
                  yield* Deferred.succeed(promptOptions.abortedBeforeSend, undefined);
                }
                if (promptOptions?.dispatched !== undefined) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                return { stopReason: "cancelled" as const };
              }),
            onSteerPrompt: () =>
              Deferred.succeed(turn2Reached, undefined).pipe(Effect.andThen(Effect.never)),
          },
        );
        yield* opened.startTurn(1, false, "Cancelled before dispatch");
        const started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn1Id = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* Deferred.await(turn1Waiting);
        const interruptFiber = yield* opened.session
          .interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn1Id,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.succeed(turn1Cancel, undefined);
        yield* Fiber.join(interruptFiber);
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Turn 2 sends the session's first real prompt; its USER_INPUT + DONE planner row commit.
        yield* opened.startTurn(2, false, "First real prompt");
        yield* Deferred.await(turn2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("First real prompt")],
          [15, 3, Buffer.from("First real reply.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "completed",
          "pre-dispatch cancelled Turn 1 must not shift Turn 2's USER_INPUT offset by +1",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not auto-retry Turn 2's first-response 404 using Turn 1's delayed PLANNER_RESPONSE",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-turn2-first-404-no-retry-",
        );
        const notFound = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
        );
        const turn2Reached = yield* Deferred.make<void>();
        const turn2Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let steerCalls = 0;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => {
              steerCalls += 1;
              return Deferred.succeed(turn2Reached, undefined).pipe(
                Effect.andThen(Deferred.await(turn2Release)),
              );
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1");
        yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1 completes before SQLite flushes Turn 1's steps.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // Turn 2 starts, then Turn 1's delayed steps + Turn 2's USER_INPUT + first-response 404 land.
        yield* opened.startTurn(2, false, "Prompt 2");
        yield* Deferred.await(turn2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1")],
          [15, 3, Buffer.from("Turn 1 delayed planner.")],
          [14, 3, Buffer.from("Prompt 2")],
          [17, 3, notFound],
        ]);
        yield* Deferred.succeed(turn2Release, { stopReason: "end_turn" });
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(turn2Terminal?.type, "turn.terminal");
        if (turn2Terminal?.type === "turn.terminal") {
          assert.equal(turn2Terminal.status, "failed");
          assert.equal(turn2Terminal.failure?.code, "NOT_FOUND");
        }
        assert.equal(
          steerCalls,
          1,
          "Turn 1's delayed PLANNER_RESPONSE must not trigger an automatic continue retry on Turn 2's first 404",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "excludes a predecessor 502 arriving after a soft interrupt's fresh baseline once Steer B's USER_INPUT commits",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-post-wfresh-predecessor-502-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started background tool.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-post-wfresh-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Soft interrupt captures W_fresh BEFORE either A's 502 or Steer B's USER_INPUT commits.
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // A's delayed 502 arrives AFTER W_fresh, followed by Steer B's USER_INPUT and clean reply.
        appendStatusSteps([
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer B")],
          [15, 3, Buffer.from("Clean B reply.")],
        ]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Tool done.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Clean B reply." },
        });
        yield* opened.send(opened.usage);
        yield* opened.startTurn(2, true);
        yield* TestClock.adjust("3 seconds");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "completed",
          "W_fresh must retain Steer B's ownership check so a post-W_fresh predecessor 502 before B's USER_INPUT does not fail the continuation",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "retains a soft-interrupt tentative failure's ownership checker across an intervening ordinary turn",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-intervening-turn-tentative-ownership-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        const turnCReached = yield* Deferred.make<void>();
        const turnCRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt, send }) => {
              if (attempt === 1) {
                return Effect.succeed({ stopReason: "end_turn" as const });
              }
              return Effect.gen(function* () {
                yield* Deferred.succeed(turnCReached, undefined);
                const result = yield* Deferred.await(turnCRelease);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Turn C answered." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return result;
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started daemon.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-intervening-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Soft interrupt captures A's 502 as tentative before Steer B's USER_INPUT commits.
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Detached wake queues a continuation, but ordinary Turn C runs first.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Daemon ready.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Clean B wake output." },
        });
        assert.lengthOf(opened.offers, 1);
        yield* opened.startTurn(2, false, "Ordinary Turn C");
        yield* Deferred.await(turnCReached);
        // B's USER_INPUT + clean B reply commit, followed by C's USER_INPUT (C's planner row not yet written).
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [15, 3, Buffer.from("Clean B reply.")],
          [14, 3, Buffer.from("Ordinary Turn C")],
        ]);
        yield* Deferred.succeed(turnCRelease, { stopReason: "end_turn" });
        const turnCDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnCTerminal = turnCDone.at(-1);
        assert.equal(turnCTerminal?.type === "turn.terminal" && turnCTerminal.status, "completed");
        // Preserved Continuation Turn D must clear A's 502 via B's bounded ownership watcher.
        yield* opened.startTurn(3, true);
        yield* TestClock.adjust("3 seconds");
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(
          turnDTerminal?.type === "turn.terminal" && turnDTerminal.status,
          "completed",
          "intervening ordinary Turn C must preserve the tentative failure's bounded ownership watcher for the continuation",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "anchors a reactivated session on startTurn so a subsequent locked turn still yields an exact completion count",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-direct-reactivation-anchor-",
        );
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Historical reply.")],
        ]);
        const turn1Waiting = yield* Deferred.make<void>();
        const turn1Release = yield* Deferred.make<void>();
        const turn2Waiting = yield* Deferred.make<void>();
        const turn2Cancel = yield* Deferred.make<void>();
        const turn3Reached = yield* Deferred.make<void>();
        const turn3Gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerBReached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onInitialPrompt: ({ promptOptions }) =>
              Effect.gen(function* () {
                if (promptOptions?.dispatched !== undefined) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                yield* Deferred.succeed(turn1Waiting, undefined);
                yield* Deferred.await(turn1Release);
                return { stopReason: "cancelled" as const };
              }),
            onBeforeSteerDispatch: ({ attempt, promptOptions }) =>
              attempt === 1
                ? Effect.gen(function* () {
                    yield* Deferred.succeed(turn2Waiting, undefined);
                    yield* Deferred.await(turn2Cancel);
                    if (promptOptions?.abortedBeforeSend !== undefined) {
                      yield* Deferred.succeed(promptOptions.abortedBeforeSend, undefined);
                    }
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    return { stopReason: "cancelled" as const };
                  })
                : Effect.undefined,
            onSteerPrompt: ({ attempt }) =>
              attempt === 2
                ? Deferred.succeed(turn3Reached, undefined).pipe(
                    Effect.andThen(Deferred.await(turn3Gate)),
                  )
                : Deferred.succeed(steerBReached, undefined).pipe(Effect.andThen(Effect.never)),
          },
        );
        // Turn 1 triggers a runtime restart so Turn 2 directly reactivates via startTurn.
        yield* opened.startTurn(1, false, "First turn");
        const turn1Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn1Id = turn1Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* Deferred.await(turn1Waiting);
        const turn1Stop = yield* opened.session
          .interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn1Id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.succeed(turn1Release, undefined);
        yield* Fiber.join(turn1Stop);
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Turn 2 reactivates mock-session-1 via startTurn, capturing the pre-dispatch anchor,
        // then cancels before dispatch so the anchor carries forward with sentPromptCount = 0.
        yield* opened.startTurn(2, false, "Cancelled after reactivation");
        const turn2Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn2Id = turn2Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* Deferred.await(turn2Waiting);
        const turn2Stop = yield* opened.session
          .interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn2Id,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.succeed(turn2Cancel, undefined);
        yield* Fiber.join(turn2Stop);
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "interrupted",
        );
        // Turn 3 sends "continue" (same text as historical row) while SQLite is exclusively locked.
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.startTurn(3, false, "continue");
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        yield* Deferred.await(turn3Reached);
        const turn3Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn3Id = turn3Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        // Turn 3's "continue" commits before Steer B starts; with the reactivation count anchor,
        // Steer B observes committedPriorUserInputs = 1 (completion offset 0) instead of falling back
        // to an ambiguous unanchored text match (completion offset 1).
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Turn 3 reply.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-3"),
          providerThread: opened.providerThread,
          providerTurnId: turn3Id,
          message: {
            messageId: MessageId.make("message-antigravity-reactivation-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBReached);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [15, 3, Buffer.from("Steer B finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn3Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn3Terminal = turn3Done.at(-1);
        assert.equal(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status,
          "completed",
          "direct reactivation via startTurn must capture a pre-dispatch count anchor",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "retains prompt counts across a reusable max_tokens failure so delayed Turn 1 steps cannot complete Turn 2",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-max-tokens-anchor-",
        );
        const turn2Reached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onInitialPrompt: ({ promptOptions }) =>
              Effect.gen(function* () {
                if (promptOptions?.dispatched !== undefined) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                return { stopReason: "max_tokens" as const };
              }),
            onSteerPrompt: () =>
              Deferred.succeed(turn2Reached, undefined).pipe(Effect.andThen(Effect.never)),
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1 hitting max_tokens");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "failed");
        // Turn 2 starts while Turn 1's USER_INPUT + DONE planner row have not yet committed.
        yield* opened.startTurn(2, false, "Prompt 2");
        yield* Deferred.await(turn2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1 hitting max_tokens")],
          [15, 3, Buffer.from("Prompt 1 delayed reply.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "failed",
          "a reusable max_tokens turn must retain its prompt count anchor for Turn 2",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not clear a bounded pre-intervening-turn wake failure when continuation usage_update sees Turn C progress",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-bounded-usage-progress-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const turnCReached = yield* Deferred.make<void>();
        const turnCRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const usageOutcomeChecks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onUsageOutcomeCheck: () =>
              Queue.offer(usageOutcomeChecks, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt, send }) =>
              attempt === 1
                ? Effect.succeed({ stopReason: "end_turn" as const })
                : Effect.gen(function* () {
                    yield* Deferred.succeed(turnCReached, undefined);
                    const result = yield* Deferred.await(turnCRelease);
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Turn C answered." },
                    });
                    yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                    return result;
                  }),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-bounded-progress-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Soft interrupt captures A's 502 as tentative before Steer B's USER_INPUT commits.
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Detached wake queues a continuation.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);
        assert.lengthOf(opened.offers, 1);
        // Ordinary Turn C starts and completes on the wire before Steer B's 503 or Turn C's
        // USER_INPUT commits to SQLite.
        yield* opened.startTurn(2, false, "Ordinary Turn C");
        yield* Deferred.await(turnCReached);
        yield* Deferred.succeed(turnCRelease, { stopReason: "end_turn" });
        const turnCDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnCTerminal = turnCDone.at(-1);
        assert.equal(turnCTerminal?.type === "turn.terminal" && turnCTerminal.status, "completed");
        // Continuation D attaches inheriting B's bounded tentative watcher and Turn C's watcher.
        yield* opened.startTurn(3, true);
        yield* opened.until((event) => event.type === "provider_turn.updated");
        yield* Queue.take(usageOutcomeChecks);
        // Steer B's USER_INPUT and delayed 503 commit before Turn C's USER_INPUT; usage_update
        // sees the 503 pre-ownership on Turn C's watcher and must NOT overwrite B's bounded watcher.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [17, 3, serviceUnavailable],
        ]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Pre-C wake chunk." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(usageOutcomeChecks);
        // Now Turn C's USER_INPUT and reply commit and a second usage_update sees Turn C progress;
        // finalization must still revalidate B's bounded watcher and fail with B's 503.
        appendStatusSteps([
          [14, 3, Buffer.from("Ordinary Turn C")],
          [15, 3, Buffer.from("Turn C reply.")],
        ]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Post-C wake chunk." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(usageOutcomeChecks);
        yield* TestClock.adjust("3 seconds");
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(
          turnDTerminal?.type === "turn.terminal" && turnDTerminal.status,
          "failed",
          "usage updates before or after Turn C's input must not overwrite or clear a bounded pre-Turn-C failure",
        );
        if (turnDTerminal?.type === "turn.terminal") {
          assert.equal(turnDTerminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not clear a bounded pre-intervening-turn wake failure during a second ordinary turn's buffered snapshot",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-bounded-snapshot-progress-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const turnC1Reached = yield* Deferred.make<void>();
        const turnC1Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turnC2Reached = yield* Deferred.make<void>();
        const turnC2Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt, send }) => {
              if (attempt === 1) {
                return Effect.succeed({ stopReason: "end_turn" as const });
              }
              const reached = attempt === 2 ? turnC1Reached : turnC2Reached;
              const release = attempt === 2 ? turnC1Release : turnC2Release;
              return Effect.gen(function* () {
                yield* Deferred.succeed(reached, undefined);
                const result = yield* Deferred.await(release);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Turn C${attempt - 1} answered.` },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return result;
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-bounded-snapshot-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        assert.lengthOf(opened.offers, 1);
        yield* opened.startTurn(2, false, "Ordinary Turn C1");
        yield* Deferred.await(turnC1Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [17, 3, serviceUnavailable],
          [14, 3, Buffer.from("Ordinary Turn C1")],
          [15, 3, Buffer.from("Turn C1 reply.")],
        ]);
        yield* Deferred.succeed(turnC1Release, { stopReason: "end_turn" });
        const turnC1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turnC1Terminal = turnC1Done.at(-1);
        assert.equal(
          turnC1Terminal?.type === "turn.terminal" && turnC1Terminal.status,
          "completed",
        );
        // Ordinary Turn C2 runs snapshotBufferedWakeFailure against Turn C1's completed progress;
        // it must revalidate B's bounded watcher and preserve B's 503 instead of clearing it.
        yield* opened.startTurn(3, false, "Ordinary Turn C2");
        yield* Deferred.await(turnC2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Ordinary Turn C2")],
          [15, 3, Buffer.from("Turn C2 reply.")],
        ]);
        yield* Deferred.succeed(turnC2Release, { stopReason: "end_turn" });
        const turnC2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turnC2Terminal = turnC2Done.at(-1);
        assert.equal(
          turnC2Terminal?.type === "turn.terminal" && turnC2Terminal.status,
          "completed",
        );
        yield* opened.startTurn(4, true);
        yield* TestClock.adjust("3 seconds");
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(
          turnDTerminal?.type === "turn.terminal" && turnDTerminal.status,
          "failed",
          "snapshotBufferedWakeFailure progress on Turn C1 must revalidate instead of clearing a bounded pre-Turn-C1 wake failure",
        );
        if (turnDTerminal?.type === "turn.terminal") {
          assert.equal(turnDTerminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves a bounded pre-intervening-turn wake failure when buffered snapshot revalidation hits SQLITE_BUSY",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-bounded-snapshot-busy-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const turnC1Reached = yield* Deferred.make<void>();
        const turnC1Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turnC2Reached = yield* Deferred.make<void>();
        const turnC2Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt, send }) => {
              if (attempt === 1) {
                return Effect.succeed({ stopReason: "end_turn" as const });
              }
              const reached = attempt === 2 ? turnC1Reached : turnC2Reached;
              const release = attempt === 2 ? turnC1Release : turnC2Release;
              return Effect.gen(function* () {
                yield* Deferred.succeed(reached, undefined);
                const result = yield* Deferred.await(release);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Turn C${attempt - 1} answered.` },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return result;
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-bounded-busy-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        assert.lengthOf(opened.offers, 1);
        yield* opened.startTurn(2, false, "Ordinary Turn C1");
        yield* Deferred.await(turnC1Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [17, 3, serviceUnavailable],
          [14, 3, Buffer.from("Ordinary Turn C1")],
          [15, 3, Buffer.from("Turn C1 reply.")],
        ]);
        yield* Deferred.succeed(turnC1Release, { stopReason: "end_turn" });
        const turnC1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turnC1Terminal = turnC1Done.at(-1);
        assert.equal(
          turnC1Terminal?.type === "turn.terminal" && turnC1Terminal.status,
          "completed",
        );
        // Hold an exclusive SQLite lock while Turn C2 starts so buffered snapshot revalidation
        // gets an inconclusive read; the bounded pre-Turn-C1 failure must survive until Continuation D.
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.startTurn(3, false, "Ordinary Turn C2");
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        yield* Deferred.await(turnC2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Ordinary Turn C2")],
          [15, 3, Buffer.from("Turn C2 reply.")],
        ]);
        yield* Deferred.succeed(turnC2Release, { stopReason: "end_turn" });
        const turnC2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turnC2Terminal = turnC2Done.at(-1);
        assert.equal(
          turnC2Terminal?.type === "turn.terminal" && turnC2Terminal.status,
          "completed",
        );
        yield* opened.startTurn(4, true);
        yield* TestClock.adjust("3 seconds");
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(
          turnDTerminal?.type === "turn.terminal" && turnDTerminal.status,
          "failed",
          "an inconclusive SQLITE_BUSY revalidation on Turn C2 must not erase B's bounded wake failure",
        );
        if (turnDTerminal?.type === "turn.terminal") {
          assert.equal(turnDTerminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not send session/cancel when a soft interrupt races a rejected steer prompt",
    () =>
      Effect.gen(function* () {
        const wireSettledEntered = yield* Deferred.make<void>();
        const wireSettledRelease = yield* Deferred.make<void>();
        let wireSettles = 0;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            onPromptWireSettled: () =>
              Effect.suspend(() => {
                wireSettles += 1;
                return wireSettles === 2
                  ? Deferred.succeed(wireSettledEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(wireSettledRelease)),
                    )
                  : Effect.void;
              }),
            onSteerPrompt: () =>
              Effect.fail(EffectAcpErrors.AcpRequestError.internalError("Steer rejected")),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-rejected-steer-race"),
            text: "Steer that rejects",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(wireSettledEntered);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        assert.equal(
          opened.cancels(),
          0,
          "soft interrupt after a rejected steer prompt settled on the wire must not send session/cancel",
        );
        yield* Deferred.succeed(wireSettledRelease, undefined);
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        assert.equal(opened.cancels(), 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not send session/cancel when a soft interrupt races a rejected deferred steer prompt",
    () =>
      Effect.gen(function* () {
        const steerReached = yield* Deferred.make<void>();
        const steerReject = yield* Deferred.make<void>();
        const permitHeld = yield* Deferred.make<void>();
        const permitRelease = yield* Deferred.make<void>();
        const stopAtPermit = yield* Deferred.make<void>();
        const steerWireSettled = yield* Deferred.make<void>();
        let holdNextSessionUpdate = false;
        let waitForSteerWireSettle = false;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            skipInitialUsage: true,
            onSessionUpdateInPermit: () =>
              Effect.suspend(() => {
                if (!holdNextSessionUpdate) return Effect.void;
                holdNextSessionUpdate = false;
                return Deferred.succeed(permitHeld, undefined).pipe(
                  Effect.andThen(Deferred.await(permitRelease)),
                );
              }),
            onInterruptBeforePermit: () =>
              Deferred.succeed(stopAtPermit, undefined).pipe(Effect.asVoid),
            onPromptWireSettled: () =>
              waitForSteerWireSettle
                ? Deferred.succeed(steerWireSettled, undefined).pipe(Effect.asVoid)
                : Effect.void,
            onSteerPrompt: () =>
              Deferred.succeed(steerReached, undefined).pipe(
                Effect.andThen(Deferred.await(steerReject)),
                Effect.andThen(
                  Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError("Deferred steer rejected"),
                  ),
                ),
              ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-rejected-deferred-steer-race"),
            text: "Deferred steer that rejects",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerReached);
        // Hold runtimeCallbackPermit, queue Stop ahead of the deferred-steer rejection callback,
        // reject the steer while the permit is held, then release the permit.
        holdNextSessionUpdate = true;
        const holdPermitFiber = yield* opened
          .send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hold permit" },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(permitHeld);
        const stopFiber = yield* opened.session
          .interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn1Id,
          })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(stopAtPermit);
        waitForSteerWireSettle = true;
        yield* Deferred.succeed(steerReject, undefined);
        yield* Deferred.await(steerWireSettled);
        yield* Deferred.succeed(permitRelease, undefined);
        yield* Fiber.join(holdPermitFiber);
        yield* Fiber.join(stopFiber);
        assert.equal(
          opened.cancels(),
          0,
          "soft interrupt queued while runtimeCallbackPermit was held must observe terminal deferred-steer wire settlement without sending session/cancel",
        );
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        assert.isTrue(
          turn1Done.some(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId ===
                MessageId.make("message-antigravity-rejected-deferred-steer-race") &&
              event.status === "pending",
          ),
          "rejected steer must enter the deferred tracked-steer path",
        );
        assert.equal(opened.cancels(), 0);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves multiple inferred reply boundaries when replaying anonymous wakes across intervening turns",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-multi-inferred-close-",
        );
        const turnC1Reached = yield* Deferred.make<void>();
        const turnC1Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turnC2Reached = yield* Deferred.make<void>();
        const turnC2Release = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt, send }) => {
              const reached = attempt === 1 ? turnC1Reached : turnC2Reached;
              const release = attempt === 1 ? turnC1Release : turnC2Release;
              return Effect.gen(function* () {
                yield* Deferred.succeed(reached, undefined);
                const result = yield* Deferred.await(release);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Ordinary Turn C${attempt} reply.` },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return result;
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // First anonymous wake reply without usage_update, closed by Ordinary Turn C1.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First reply." },
        });
        yield* opened.startTurn(2, false, "Ordinary Turn C1");
        yield* Deferred.await(turnC1Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Ordinary Turn C1")],
          [15, 3, Buffer.from("Ordinary Turn C1 reply.")],
        ]);
        yield* Deferred.succeed(turnC1Release, { stopReason: "end_turn" });
        const turnC1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turnC1Terminal = turnC1Done.at(-1);
        assert.equal(
          turnC1Terminal?.type === "turn.terminal" && turnC1Terminal.status,
          "completed",
        );
        // Second anonymous wake reply without usage_update, closed by Ordinary Turn C2.
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Second reply." },
        });
        yield* opened.startTurn(3, false, "Ordinary Turn C2");
        yield* Deferred.await(turnC2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Ordinary Turn C2")],
          [15, 3, Buffer.from("Ordinary Turn C2 reply.")],
        ]);
        yield* Deferred.succeed(turnC2Release, { stopReason: "end_turn" });
        const turnC2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turnC2Terminal = turnC2Done.at(-1);
        assert.equal(
          turnC2Terminal?.type === "turn.terminal" && turnC2Terminal.status,
          "completed",
        );
        // Continuation D replays both buffered anonymous wakes and must preserve both boundaries.
        yield* opened.startTurn(4, true);
        yield* TestClock.adjust("3 seconds");
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(turnDTerminal?.type === "turn.terminal" && turnDTerminal.status, "completed");
        const wakeAssistantById = new Map<string, string>();
        for (const event of turnDDone) {
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed"
          ) {
            wakeAssistantById.set(event.turnItem.id, event.turnItem.text);
          }
        }
        assert.deepEqual(
          Array.from(wakeAssistantById.values()),
          ["First reply.", "Second reply."],
          "both inferred reply boundaries must stay distinct instead of collapsing into one message",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not shift subsequent prompt ownership when a dispatched steer is rejected before SQLite insertion",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-pre-insertion-reject-count-",
        );
        const turn2Reached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Effect.fail(
                  EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
                );
              }
              return Deferred.succeed(turn2Reached, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-pre-insertion-rejected-steer"),
            text: "Steer rejected before insertion",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "failed");
        // Turn 2 runs on the same reusable session and finishes silently in SQLite;
        // because the rejected steer wrote no USER_INPUT row, Turn 2 must recognize its own input
        // and recover as completed at the inactivity timeout instead of skipping its own input.
        yield* opened.startTurn(2, false, "Turn 2 prompt");
        yield* Deferred.await(turn2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Turn 2 prompt")],
          [15, 3, Buffer.from("Turn 2 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "completed",
          "confirmed pre-insertion steer rejection must not shift Turn 2's USER_INPUT offset",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves inherited Turn 1 prompt counts when a continuation steer rejects before SQLite insertion",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-continuation-steer-reject-anchor-",
        );
        const turn3Reached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Effect.fail(
                  EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
                );
              }
              return Deferred.succeed(turn3Reached, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt 1");
        yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Turn 1 completes cleanly BEFORE SQLite commits Prompt 1's USER_INPUT.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        // Detached wake starts Continuation Turn 2 inheriting Turn 1's uncommitted prompt count.
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background wake update." },
        });
        yield* opened.startTurn(2, true);
        const turn2Started = yield* opened.until((event) => event.type === "provider_turn.updated");
        const turn2Id = turn2Started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread: opened.providerThread,
          providerTurnId: turn2Id,
          message: {
            messageId: MessageId.make("message-antigravity-continuation-rejected-steer"),
            text: "Rejected continuation steer",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "failed");
        // Turn 3 starts unanswered; Prompt 1's delayed rows must NOT falsely complete Turn 3.
        yield* opened.startTurn(3, false, "Turn 3 unanswered");
        yield* Deferred.await(turn3Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt 1")],
          [15, 3, Buffer.from("Prompt 1 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn3Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn3Terminal = turn3Done.at(-1);
        assert.equal(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status,
          "failed",
          "rolling back a rejected continuation steer must retain Turn 1's inherited prompt count",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reconciles prompt counts before publishing post-settle anchor when rejection lands during soft-interrupt finalize",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-soft-interrupt-mid-finalize-reject-",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const finalizeGate = {
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const turn2Reached = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            finalizeGate,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              if (attempt === 2) {
                return Effect.succeed({ stopReason: "end_turn" as const });
              }
              return Deferred.succeed(turn2Reached, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-soft-interrupt-reject-steer-b"),
            text: "Steer B rejected mid-finalize",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        // Admit and settle Steer C while Steer B is still unresolved so the turn is
        // prompt-settled (count = 3) with Steer B still able to reject during finalizeTurn.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-soft-interrupt-reject-steer-c"),
            text: "Steer C settled",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Start soft-interrupt finalization while Steer B is still counted (count = 3) and
        // pause before anchor publication.
        const stopFiber = yield* opened.session
          .interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn1Id,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(finalizeGate.reached);
        // Reject Steer B before SQLite insertion while finalizeTurn is still mid-flight.
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        // Now Steer C's own row commits (still no row for Steer B).
        appendStatusSteps([
          [14, 3, Buffer.from("Steer C settled")],
          [15, 3, Buffer.from("Steer C finished.")],
        ]);
        // Resume finalizeTurn; it must reconcile and publish count = 2, not the stale count = 3.
        yield* Deferred.succeed(finalizeGate.release, undefined);
        yield* Fiber.join(stopFiber);
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Turn 2 finishes silently in SQLite and must recognize its own input at offset 0.
        yield* opened.startTurn(2, false, "Turn 2 prompt");
        yield* Deferred.await(turn2Reached);
        appendStatusSteps([
          [14, 3, Buffer.from("Turn 2 prompt")],
          [15, 3, Buffer.from("Turn 2 finished.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "completed",
          "soft-interrupt finalize must reconcile rejected prompt counts before publishing the anchor",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "adjusts a concurrent steer's watcher offsets when an earlier uncommitted steer rejects before SQLite insertion",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-concurrent-steer-reject-offset-",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              return Deferred.succeed(steerCStarted, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Dispatch Steer B without writing a SQLite USER_INPUT row.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-concurrent-reject-steer-b"),
            text: "Steer B uncommitted",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        // Admit Steer C while Steer B is dispatched but uncommitted, so C's watcher starts with offset 1.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-concurrent-reject-steer-c"),
            text: "Steer C silent completion",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        // Steer C dispatches and commits its USER_INPUT + silent reply to SQLite BEFORE Steer B's
        // rejection probe runs; B's probe must not claim C's row as B's own input.
        yield* Deferred.await(steerCStarted);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer C silent completion")],
          [15, 3, Buffer.from("Steer C finished.")],
        ]);
        // Reject Steer B before SQLite insertion; rollback must decrement Steer C's watcher offsets.
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        // Finish the background command so Steer C's inactivity watchdog can fire.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* TestClock.adjust("15 minutes");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "rolling back rejected Steer B must decrement Steer C's watcher offsets so Steer C recovers silently",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "marks a superseded refusal steer as maybeRejected so the next steer still recovers silently",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-concurrent-steer-refusal-offset-",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRefusalHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        let settledCallbacks = 0;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptCallback: () => {
              settledCallbacks += 1;
              return settledCallbacks >= 2
                ? Deferred.succeed(steerBRefusalHandled, undefined).pipe(Effect.asVoid)
                : Effect.void;
            },
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              return Deferred.succeed(steerCStarted, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-concurrent-refusal-steer-b"),
            text: "Steer B refused without insertion",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-concurrent-refusal-steer-c"),
            text: "Steer C after refused steer",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer C after refused steer")],
          [15, 3, Buffer.from("Steer C finished cleanly.")],
        ]);
        yield* Deferred.succeed(steerBGate, { stopReason: "refusal" });
        yield* Deferred.await(steerBRefusalHandled);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* TestClock.adjust("15 minutes");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "marking superseded refusal Steer B as maybeRejected must let Steer C complete on the inactivity watchdog",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves a bounded pre-intervening-turn wake failure when a detached usage_update runs before continuation attach",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-detached-bounded-usage-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const turnCReached = yield* Deferred.make<void>();
        const turnCRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const postSettleUsageChecks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPostSettleUsageOutcomeCheck: () =>
              Queue.offer(postSettleUsageChecks, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt, send }) =>
              attempt === 1
                ? Effect.succeed({ stopReason: "end_turn" as const })
                : Effect.gen(function* () {
                    yield* Deferred.succeed(turnCReached, undefined);
                    const result = yield* Deferred.await(turnCRelease);
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Turn C answered." },
                    });
                    yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                    return result;
                  }),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-detached-bounded-steer-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Detached wake queues a continuation.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(postSettleUsageChecks);
        assert.lengthOf(opened.offers, 1);
        // Ordinary Turn C settles on the wire, bounding B's tentative watcher before Turn C.
        yield* opened.startTurn(2, false, "Ordinary Turn C");
        yield* Deferred.await(turnCReached);
        yield* Deferred.succeed(turnCRelease, { stopReason: "end_turn" });
        const turnCDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnCTerminal = turnCDone.at(-1);
        assert.equal(turnCTerminal?.type === "turn.terminal" && turnCTerminal.status, "completed");
        // BEFORE Continuation D attaches, B's USER_INPUT + 503 commit while Turn C's input is
        // still uncommitted, and a detached usage_update runs on Turn C's post-settle watcher.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [17, 3, serviceUnavailable],
        ]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Detached pre-C wake chunk." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(postSettleUsageChecks);
        // Now Turn C's USER_INPUT and reply commit, then Continuation D attaches.
        appendStatusSteps([
          [14, 3, Buffer.from("Ordinary Turn C")],
          [15, 3, Buffer.from("Turn C reply.")],
        ]);
        yield* opened.startTurn(3, true);
        yield* TestClock.adjust("3 seconds");
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(
          turnDTerminal?.type === "turn.terminal" && turnDTerminal.status,
          "failed",
          "a detached pre-ownership usage_update before continuation attach must not overwrite B's bounded failure watcher",
        );
        if (turnDTerminal?.type === "turn.terminal") {
          assert.equal(turnDTerminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not drop an inserted cancelled steer when an earlier uncommitted steer's rejection is delayed",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-delayed-earlier-reject-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerDStarted = yield* Deferred.make<void>();
        const steerDGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const promptCallbacks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              if (attempt === 2) {
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              }
              return Deferred.succeed(steerDStarted, undefined).pipe(
                Effect.andThen(Deferred.await(steerDGate)),
              );
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        yield* Queue.take(promptCallbacks);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer B never inserts; its rejection callback is delayed until after Steer C cancels.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-delayed-reject-b"),
            text: "Steer B delayed reject",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-delayed-reject-c"),
            text: "Steer C inserted then cancelled",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-delayed-reject-d"),
            text: "Steer D clean reply",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerDStarted);
        // SQLite records C's input + C's 502 + D's input + D's clean reply (no row for B).
        appendStatusSteps([
          [14, 3, Buffer.from("Steer C inserted then cancelled")],
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer D clean reply")],
          [15, 3, Buffer.from("Steer D finished.")],
        ]);
        // C settles as cancelled BEFORE B's delayed rejection arrives.
        yield* Deferred.succeed(steerCGate, { stopReason: "cancelled" });
        yield* Queue.take(promptCallbacks);
        // Now B's delayed rejection arrives.
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        // Finish the background command and settle D cleanly; D must not inherit C's 502.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* Deferred.succeed(steerDGate, { stopReason: "end_turn" });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "Steer D must align to its own USER_INPUT after C's 502 instead of rolling back inserted C",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "disambiguates identical consecutive prompts when an earlier rejection never inserted and a later distinct prompt commits",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-identical-consecutive-reject-",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerDStarted = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              if (attempt === 2) {
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              }
              return Deferred.succeed(steerDStarted, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // B and C both send identical "continue"; only C inserts, followed by distinct D.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-identical-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-identical-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        // Only C's "continue" is written before B rejects (so a point-in-time probe would falsely claim C's row).
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Steer C finished.")],
        ]);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Distinct Steer D hangs on the wire while SQLite commits D's input + reply.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-identical-d"),
            text: "Distinct prompt D",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerDStarted);
        appendStatusSteps([
          [14, 3, Buffer.from("Distinct prompt D")],
          [15, 3, Buffer.from("Steer D finished.")],
        ]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* TestClock.adjust("15 minutes");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "distinct prompt D must disambiguate identical consecutive prompts B (rejected) and C (inserted)",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "ignores a predecessor 502 on a clean steer when an earlier uncommitted steer rejects after settlement",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-reject-after-settle-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerDStarted = yield* Deferred.make<void>();
        const steerDGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const promptCallbacks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              if (attempt === 2) {
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              }
              return Deferred.succeed(steerDStarted, undefined).pipe(
                Effect.andThen(Deferred.await(steerDGate)),
              );
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        yield* Queue.take(promptCallbacks);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-late-reject-b"),
            text: "Steer B never inserts",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-late-reject-c"),
            text: "Steer C hits 502",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-late-reject-d"),
            text: "Steer D answers cleanly",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerDStarted);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer C hits 502")],
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer D answers cleanly")],
          [15, 3, Buffer.from("Steer D finished.")],
        ]);
        yield* Deferred.succeed(steerCGate, { stopReason: "cancelled" });
        yield* Queue.take(promptCallbacks);
        // Settle D while B's rejection callback is still delayed in flight.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* Deferred.succeed(steerDGate, { stopReason: "end_turn" });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Late rejection after D settled"),
        );
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "Steer D must align past C's 502 even when uncommitted Steer B rejects only after D settles",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves multiple bounded wake failure watchers across two intervening ordinary turns before continuation attach",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-two-intervening-bounded-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const turnCReached = yield* Deferred.make<void>();
        const turnCRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turnDReached = yield* Deferred.make<void>();
        const turnDRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const postSettleUsageChecks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPostSettleUsageOutcomeCheck: () =>
              Queue.offer(postSettleUsageChecks, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt, send }) => {
              if (attempt === 1) {
                return Effect.succeed({ stopReason: "end_turn" as const });
              }
              if (attempt === 2) {
                return Effect.gen(function* () {
                  yield* Deferred.succeed(turnCReached, undefined);
                  const result = yield* Deferred.await(turnCRelease);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Turn C answered." },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                  return result;
                });
              }
              return Effect.gen(function* () {
                yield* Deferred.succeed(turnDReached, undefined);
                const result = yield* Deferred.await(turnDRelease);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Turn D answered." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9500, size: 1048576 });
                return result;
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-two-intervening-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Detached wake records a tentative failure on B.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(postSettleUsageChecks);
        assert.lengthOf(opened.offers, 1);
        // First intervening Ordinary Turn C completes before SQLite commits B or C.
        yield* opened.startTurn(2, false, "Ordinary Turn C");
        yield* Deferred.await(turnCReached);
        yield* Deferred.succeed(turnCRelease, { stopReason: "end_turn" });
        const turnCDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnCTerminal = turnCDone.at(-1);
        assert.equal(turnCTerminal?.type === "turn.terminal" && turnCTerminal.status, "completed");
        // Detached usage_update observes a second pre-ownership error on Turn C while SQLite still
        // has not committed B or C's USER_INPUT rows.
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Detached Turn C wake chunk." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(postSettleUsageChecks);
        // Second intervening Ordinary Turn D completes cleanly before SQLite commits B, C, and D.
        yield* opened.startTurn(3, false, "Ordinary Turn D");
        yield* Deferred.await(turnDReached);
        yield* Deferred.succeed(turnDRelease, { stopReason: "end_turn" });
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(turnDTerminal?.type === "turn.terminal" && turnDTerminal.status, "completed");
        // SQLite commits clean B, 503 for C, and clean D; Continuation E must fail with C's 503.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [15, 3, Buffer.from("Steer B clean reply.")],
          [14, 3, Buffer.from("Ordinary Turn C")],
          [17, 3, serviceUnavailable],
          [14, 3, Buffer.from("Ordinary Turn D")],
          [15, 3, Buffer.from("Turn D clean reply.")],
        ]);
        yield* opened.startTurn(4, true);
        yield* TestClock.adjust("3 seconds");
        const turnEDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnETerminal = turnEDone.at(-1);
        assert.equal(
          turnETerminal?.type === "turn.terminal" && turnETerminal.status,
          "failed",
          "a second intervening ordinary turn must preserve both B's and C's bounded watchers so C's 503 fails Continuation E",
        );
        if (turnETerminal?.type === "turn.terminal") {
          assert.equal(turnETerminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "ignores a predecessor 502 on a clean identical consecutive prompt when the earlier duplicate rejected without inserting",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-identical-dup-502-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  )
                : Deferred.succeed(steerCStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerCGate)),
                  ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-dup-502-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-dup-502-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        // Predecessor 502 lands before C's single "continue" + clean reply; B never inserts and rejects.
        appendStatusSteps([
          [17, 3, badGateway],
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Steer C finished cleanly.")],
        ]);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "identical duplicate prompt C must retain its error exclusion boundary past a predecessor 502 even when earlier duplicate B rejected without inserting",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "compacts settled prompt sequences so alignment still ignores predecessor errors past 64 steers",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-sequence-compact-66-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steer1Started = yield* Deferred.make<void>();
        const steer1Gate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steer1RejectionHandled = yield* Deferred.make<void>();
        const promptCallbacks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            onPromptErrorCallback: () =>
              Deferred.succeed(steer1RejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steer1Started, undefined).pipe(
                  Effect.andThen(Deferred.await(steer1Gate)),
                );
              }
              return Effect.succeed({ stopReason: "end_turn" as const });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        yield* Queue.take(promptCallbacks);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer #1 dispatches without inserting into SQLite; Steer #2 supersedes it before #1 rejects.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-compact-reject-1"),
            text: "Steer 1 rejected",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steer1Started);
        // Send 66 successive successful steers (past the old 64-entry cap), failing Steer #1 once
        // Steer #2 has taken over and writing a predecessor 502 before final Steer #67's USER_INPUT.
        for (let i = 2; i <= 67; i += 1) {
          const text = `Steer ${i}`;
          yield* opened.session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread: opened.providerThread,
            providerTurnId: turn1Id,
            message: {
              messageId: MessageId.make(`message-antigravity-compact-${i}`),
              text,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
          if (i === 2) {
            yield* Deferred.fail(
              steer1Gate,
              EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
            );
            yield* Deferred.await(steer1RejectionHandled);
          }
          if (i === 67) {
            appendStatusSteps([
              [17, 3, badGateway],
              [14, 3, Buffer.from(text)],
              [15, 3, Buffer.from(`Reply ${i}`)],
            ]);
          } else {
            appendStatusSteps([
              [14, 3, Buffer.from(text)],
              [15, 3, Buffer.from(`Reply ${i}`)],
            ]);
          }
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          yield* Queue.take(promptCallbacks);
        }
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply 67" },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "settled prefix compaction must keep sequence alignment active past 64 steers",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "clears a tentative 502 on a deferred duplicate prompt once its error exclusion boundary commits",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-deferred-dup-tentative-502-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  )
                : Deferred.succeed(steerCStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerCGate)),
                  ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steers B and C both send "continue"; B rejects without inserting.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-defdup-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-defdup-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        // Predecessor 502 lands before C's USER_INPUT; C settles while the command is still running,
        // so followPrompt captures the 502 as tentative on the active watcher.
        appendStatusSteps([[17, 3, badGateway]]);
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Now SQLite commits C's "continue" and clean reply, and the background command completes.
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Steer C finished cleanly.")],
        ]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer C finished cleanly." },
        });
        yield* opened.send(opened.usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "completed",
          "deferred finalization must clear a same-watcher tentative 502 once errorExclusionIndex commits past it",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "advances a bounded wake watcher past a rejected intervening turn to the next inserted turn",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-rejected-intervening-bound-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const turnDReached = yield* Deferred.make<void>();
        const turnDRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const postSettleUsageChecks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPostSettleUsageOutcomeCheck: () =>
              Queue.offer(postSettleUsageChecks, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt, send }) => {
              if (attempt === 1) {
                return Effect.succeed({ stopReason: "end_turn" as const });
              }
              if (attempt === 2) {
                return Effect.fail(
                  EffectAcpErrors.AcpRequestError.internalError("Turn C rejected before insertion"),
                );
              }
              return Effect.gen(function* () {
                yield* Deferred.succeed(turnDReached, undefined);
                const result = yield* Deferred.await(turnDRelease);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Turn D answered." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9500, size: 1048576 });
                return result;
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-rej-intervening-b"),
            text: "Steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        appendStatusSteps([[17, 3, badGateway]]);
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Detached wake records a tentative failure on B.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);
        yield* Queue.take(postSettleUsageChecks);
        assert.lengthOf(opened.offers, 1);
        // Ordinary Turn C attaches (becoming B's initial upper bound) and rejects without inserting.
        yield* opened.startTurn(2, false, "Ordinary Turn C rejected");
        const turnCDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnCTerminal = turnCDone.at(-1);
        assert.equal(turnCTerminal?.type === "turn.terminal" && turnCTerminal.status, "failed");
        // Ordinary Turn D attaches (appending D as fallback upper bound) and completes cleanly.
        yield* opened.startTurn(3, false, "Ordinary Turn D");
        yield* Deferred.await(turnDReached);
        yield* Deferred.succeed(turnDRelease, { stopReason: "end_turn" });
        const turnDDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnDTerminal = turnDDone.at(-1);
        assert.equal(turnDTerminal?.type === "turn.terminal" && turnDTerminal.status, "completed");
        // SQLite commits clean B and clean D with no row for rejected C.
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B")],
          [15, 3, Buffer.from("Steer B clean reply.")],
          [14, 3, Buffer.from("Ordinary Turn D")],
          [15, 3, Buffer.from("Turn D clean reply.")],
        ]);
        yield* opened.startTurn(4, true);
        yield* TestClock.adjust("3 seconds");
        const turnEDone = yield* opened.until((event) => event.type === "turn.terminal");
        const turnETerminal = turnEDone.at(-1);
        assert.equal(
          turnETerminal?.type === "turn.terminal" && turnETerminal.status,
          "completed",
          "B's bounded watcher must advance past proven-absent Turn C to Turn D and clear B's stale 502",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    {
      label: "updates past 16 confirmed-absent reanchored fallbacks to bound at the 17th",
      definiteFallbackIndex: 17,
      targetRefusal: false,
    },
    {
      label: "preserves the earliest definite fallback when 16 more turns follow",
      definiteFallbackIndex: 1,
      targetRefusal: false,
    },
    {
      label:
        "pins an inserted maybeRejected fallback to definite across 16 subsequent refusal turns",
      definiteFallbackIndex: 1,
      targetRefusal: true,
    },
  ])("bounded wake fallback upper bounds: $label", ({ definiteFallbackIndex, targetRefusal }) =>
    Effect.gen(function* () {
      const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
        `t3-agy-fallback-cap-${definiteFallbackIndex}-${targetRefusal ? "refusal" : "end"}-`,
      );
      const badGateway = Buffer.from(
        "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
      );
      const targetTurnOrdinal = 2 + definiteFallbackIndex;
      const targetTurnAttempt = targetTurnOrdinal;
      const targetTurnReached = yield* Deferred.make<void>();
      const targetTurnRelease = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const postSettleUsageChecks = yield* Queue.unbounded<void>();
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
        {
          profileDirectory,
          onPostSettleUsageOutcomeCheck: () =>
            Queue.offer(postSettleUsageChecks, undefined).pipe(Effect.asVoid),
          onBeforeSteerDispatch: ({ attempt, promptOptions }) => {
            if (attempt >= 2 && attempt < targetTurnAttempt) {
              return (
                promptOptions?.abortedBeforeSend === undefined
                  ? Effect.void
                  : Deferred.succeed(promptOptions.abortedBeforeSend, undefined)
              ).pipe(Effect.as({ stopReason: "refusal" as const }));
            }
            return Effect.undefined;
          },
          onSteerPrompt: ({ attempt, send }) => {
            if (attempt === 1) {
              return Effect.succeed({ stopReason: "end_turn" as const });
            }
            if (attempt === targetTurnAttempt) {
              return Effect.gen(function* () {
                yield* Deferred.succeed(targetTurnReached, undefined);
                const result = yield* Deferred.await(targetTurnRelease);
                if (!targetRefusal) {
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `Turn ${targetTurnOrdinal} answered.` },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9500, size: 1048576 });
                }
                return result;
              });
            }
            if (targetRefusal) {
              return Effect.succeed({ stopReason: "refusal" as const });
            }
            return Effect.gen(function* () {
              yield* send({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `Later turn ${attempt} answered.` },
              });
              yield* send({ sessionUpdate: "usage_update", used: 9600, size: 1048576 });
              return { stopReason: "end_turn" as const };
            });
          },
        },
      );
      yield* opened.startTurn(1, false, "Prompt A");
      const settled1 = yield* opened.throughPromptSettled;
      yield* Queue.take(opened.promptSettledWithBackgroundWork);
      const turn1Id = settled1.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      appendStatusSteps([
        [14, 3, Buffer.from("Prompt A")],
        [15, 3, Buffer.from("Started command.")],
      ]);
      yield* opened.session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread: opened.providerThread,
        providerTurnId: turn1Id,
        message: {
          messageId: MessageId.make(
            `message-antigravity-cap-${definiteFallbackIndex}-${targetRefusal ? "refusal" : "end"}-b`,
          ),
          text: "Steer B",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* Queue.take(opened.promptSettledWithBackgroundWork);
      appendStatusSteps([[17, 3, badGateway]]);
      yield* opened.session.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: turn1Id,
      });
      const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn1Terminal = turn1Done.at(-1);
      assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "interrupted");
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Command finished.", exit_code: 0 },
      });
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Wake reply." },
      });
      yield* opened.send(opened.usage);
      yield* Queue.take(postSettleUsageChecks);
      assert.lengthOf(opened.offers, 1);

      // Commit Steer B cleanly before intervening turns so each intervening turn reanchors its
      // own sequence chain and only fallbackUpperBoundChecks can reach the target boundary.
      appendStatusSteps([
        [14, 3, Buffer.from("Steer B")],
        [15, 3, Buffer.from("Steer B clean reply.")],
      ]);
      for (let turnOrdinal = 2; turnOrdinal < targetTurnOrdinal; turnOrdinal += 1) {
        yield* opened.startTurn(turnOrdinal, false, `Absent Turn ${turnOrdinal}`);
        const done = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = done.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");
      }
      // The target fallback inserts its own USER_INPUT + 502 before settling.
      yield* opened.startTurn(targetTurnOrdinal, false, `Target Turn ${targetTurnOrdinal}`);
      yield* Deferred.await(targetTurnReached);
      appendStatusSteps([
        [14, 3, Buffer.from(`Target Turn ${targetTurnOrdinal}`)],
        [17, 3, badGateway],
      ]);
      yield* Deferred.succeed(targetTurnRelease, {
        stopReason: targetRefusal ? "refusal" : "end_turn",
      });
      const targetDone = yield* opened.until((event) => event.type === "turn.terminal");
      const targetTerminal = targetDone.at(-1);
      assert.equal(targetTerminal?.type === "turn.terminal" && targetTerminal.status, "failed");
      // If target was fallback #1, run 16 more ordinary turns to verify target is not evicted.
      for (let turnOrdinal = targetTurnOrdinal + 1; turnOrdinal <= 19; turnOrdinal += 1) {
        appendStatusSteps([
          [14, 3, Buffer.from(`Later Turn ${turnOrdinal}`)],
          [15, 3, Buffer.from(`Later Turn ${turnOrdinal} reply.`)],
        ]);
        yield* opened.startTurn(turnOrdinal, false, `Later Turn ${turnOrdinal}`);
        const done = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = done.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          targetRefusal ? "failed" : "completed",
        );
      }
      yield* opened.startTurn(20, true);
      yield* TestClock.adjust("3 seconds");
      const turn20Done = yield* opened.until((event) => event.type === "turn.terminal");
      const turn20Terminal = turn20Done.at(-1);
      assert.equal(
        turn20Terminal?.type === "turn.terminal" && turn20Terminal.status,
        "completed",
        "bounded wake watcher must retain the earliest usable fallback boundary and ignore later turns' 502",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not prematurely roll back a cancelled prompt whose delayed SQLite writes arrive while the next prompt is unanswered",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-delayed-cancelled-write-",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerCStarted = yield* Deferred.make<void>();
        const promptCallbacks = yield* Queue.unbounded<void>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) => {
              if (attempt === 1) {
                return Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                );
              }
              return Deferred.succeed(steerCStarted, undefined).pipe(Effect.andThen(Effect.never));
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        yield* Queue.take(promptCallbacks);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer B dispatches and settles as cancelled BEFORE its SQLite rows commit.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-delayed-cancel-b"),
            text: "Steer B delayed write",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* Deferred.succeed(steerBGate, { stopReason: "cancelled" });
        yield* Queue.take(promptCallbacks);
        // Steer C dispatches and remains unanswered while B's delayed rows commit to SQLite.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-delayed-cancel-c"),
            text: "Steer C unanswered",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        appendStatusSteps([
          [14, 3, Buffer.from("Steer B delayed write")],
          [15, 3, Buffer.from("Steer B delayed reply.")],
        ]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* TestClock.adjust("15 minutes");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "failed",
          "delayed SQLite writes from a cancelled prompt must not falsely complete an unanswered subsequent prompt",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves QUOTA_EXHAUSTED classification on a replacement prompt refusal while background work runs",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-steer-quota-refusal-",
        );
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Effect.succeed({ stopReason: "refusal" as const }),
          },
        );
        yield* opened.startTurn(1, false);
        const settled = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const providerTurnId = settled.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("initial prompt")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-quota-refusal-steer"),
            text: "Steer that hits quota refusal",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const refused = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = refused.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.failure?.class, "usage_limit");
          assert.equal(terminal.failure?.code, "QUOTA_EXHAUSTED");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "ignores a predecessor's delayed 502 on a failure-only steer fallback once the steer's USER_INPUT commits",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-fallback-offset-502-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        appendStatusSteps([]);
        const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onSteerPrompt: () => Deferred.await(steerPromptGate),
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Prompt A running." },
        });
        const beforeSteer = yield* opened.until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        // Lock SQLite during steer baseline capture so steer B falls back to Prompt A's watcher.
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread: opened.providerThread,
            providerTurnId,
            message: {
              messageId: MessageId.make("message-antigravity-fallback-offset-steer"),
              text: "Steer B while SQLite locked",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        // Prompt A's delayed USER_INPUT + 502 precede Steer B's own USER_INPUT + reply.
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer B while SQLite locked")],
          [15, 3, Buffer.from("Steer B succeeded.")],
        ]);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer B succeeded." },
        });
        yield* opened.send(opened.usage);
        yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const finishedTerminal = finished.at(-1);
        assert.equal(
          finishedTerminal?.type === "turn.terminal" && finishedTerminal.status,
          "completed",
          "failure-only steer fallback must shift its USER_INPUT offset so Prompt A's delayed 502 is ignored once Steer B's USER_INPUT commits",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "attaches the fresh continuation watcher on a locked anchored steer fallback so Prompt A's delayed 502 does not fail Steer B",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, dbPath, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-cont-fresh-fallback-502-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: HTTP 502 Bad Gateway",
        );
        appendStatusSteps([]);
        const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onSteerPrompt: () => Deferred.await(steerPromptGate),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Prompt A reply.")],
        ]);
        // Soft-interrupt Prompt A while background work continues so a freshPostSettle watcher is captured.
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const interrupted1 = yield* opened.until((event) => event.type === "turn.terminal");
        const interruptedTerminal = interrupted1.at(-1);
        assert.equal(
          interruptedTerminal?.type === "turn.terminal" && interruptedTerminal.status,
          "interrupted",
        );
        // Background work triggers a continuation carrying the freshPostSettle watcher.
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        assert.lengthOf(opened.offers, 1);
        yield* opened.offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* opened.startTurn(2, true);
        const followUp = {
          toolCallId: "call_cont_fresh_fallback",
          kind: "execute",
          title: "vp run check",
        };
        yield* opened.send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
        const contStarted = yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
        );
        const contTurnId = contStarted.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        const lockConn = new NodeSqlite.DatabaseSync(dbPath);
        try {
          lockConn.exec("BEGIN EXCLUSIVE");
          yield* opened.session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-2"),
            providerThread: opened.providerThread,
            providerTurnId: contTurnId,
            message: {
              messageId: MessageId.make("message-antigravity-cont-fresh-fallback-b"),
              text: "Steer B on continuation while SQLite locked",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          });
        } finally {
          try {
            lockConn.exec("ROLLBACK");
          } finally {
            lockConn.close();
          }
        }
        // Prompt A's delayed 502 lands before Steer B's own USER_INPUT + successful reply.
        appendStatusSteps([
          [17, 3, badGateway],
          [14, 3, Buffer.from("Steer B on continuation while SQLite locked")],
          [15, 3, Buffer.from("Steer B succeeded on continuation.")],
        ]);
        yield* opened.send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer B succeeded on continuation." },
        });
        yield* opened.send(opened.usage);
        yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const finishedTerminal = finished.at(-1);
        assert.equal(
          finishedTerminal?.type === "turn.terminal" && finishedTerminal.status,
          "completed",
          "reused fresh continuation watcher must attach to Steer B so Prompt A's delayed 502 is ignored once B's USER_INPUT commits",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "revalidates immediate post-probe settlement when a duplicate prompt commits its error exclusion boundary",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-immediate-dup-exclusion-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        let turnCStarted = false;
        let turnCRowsCommitted = false;
        let ownUserInputLookups = 0;
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            initialToolCalls: [],
            hasPendingReply: () =>
              Effect.sync(() => {
                if (turnCStarted && !turnCRowsCommitted) {
                  // A delayed predecessor 502 lands just before the post-probe SQLite read.
                  appendStatusSteps([[17, 3, badGateway]]);
                }
                return false;
              }),
            onOwnUserInputIndexLookup: () =>
              Effect.sync(() => {
                if (!turnCStarted || turnCRowsCommitted) return;
                ownUserInputLookups += 1;
                turnCRowsCommitted = true;
                // Turn C's duplicate "continue" + clean reply commit right before ownership
                // revalidation; ownUserInputIndex() still returns undefined (B & C are both
                // "continue"), while errorExclusionIndex advances past the stale 502.
                appendStatusSteps([
                  [14, 3, Buffer.from("continue")],
                  [15, 3, Buffer.from("Turn C clean reply.")],
                ]);
              }),
            onSteerPrompt: ({ attempt, send }) => {
              if (attempt === 1) {
                return Effect.fail(
                  EffectAcpErrors.AcpRequestError.internalError("Turn B rejected before insertion"),
                );
              }
              return Effect.gen(function* () {
                turnCStarted = true;
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Turn C clean reply." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                return { stopReason: "end_turn" as const };
              });
            },
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Prompt A reply.")],
        ]);
        // Turn B sends "continue" and rejects before insertion.
        yield* opened.startTurn(2, false, "continue");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "failed");
        // Turn C retries "continue" and settles immediately with no background work.
        yield* opened.startTurn(3, false, "continue");
        const turn3Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn3Terminal = turn3Done.at(-1);
        assert.isAtLeast(
          ownUserInputLookups,
          1,
          "immediate post-probe settlement must invoke ownership revalidation after seeing the stale 502",
        );
        assert.equal(
          turn3Terminal?.type === "turn.terminal" && turn3Terminal.status,
          "completed",
          "immediate post-probe revalidation must recheck when ownUserInputIndex() is undefined so a newly committed duplicate errorExclusionIndex clears the predecessor 502",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "rechecks deferred finalization with no pending usage checks when a duplicate prompt commits its error exclusion boundary",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-deferred-nodrain-dup-excl-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let steerCSettled = false;
        let steerCRowsCommitted = false;
        let ownUserInputLookups = 0;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onOwnUserInputIndexLookup: () =>
              Effect.sync(() => {
                if (!steerCSettled || steerCRowsCommitted) return;
                ownUserInputLookups += 1;
                steerCRowsCommitted = true;
                // Steer C's duplicate "continue" + clean reply commit right before deferred
                // finalization's ownership lookup, with zero pending usage checks to drain.
                appendStatusSteps([
                  [14, 3, Buffer.from("continue")],
                  [15, 3, Buffer.from("Steer C clean reply.")],
                ]);
              }),
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  )
                : Deferred.succeed(steerCStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerCGate)),
                  ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer B sends "continue", then Steer C repeats "continue" before B rejects without inserting.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-deferred-nodrain-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-deferred-nodrain-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Steer B rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer C clean reply." },
        });
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Predecessor 502 lands before Steer C's SQLite rows commit; command finishes with no
        // usage_update so deferred finalization runs with entriesToDrain.length === 0.
        appendStatusSteps([[17, 3, badGateway]]);
        steerCSettled = true;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        const finalizeDebounce = yield* Queue.take(opened.scheduledFinalizes);
        yield* TestClock.adjust(finalizeDebounce);
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = finished.at(-1);
        assert.isAtLeast(ownUserInputLookups, 1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "completed",
          "deferred finalization with zero pending checks must recheck when exact ownership is still unresolved so a duplicate errorExclusionIndex clears the predecessor 502",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "rereads deferred finalization when ownership advances past an older duplicate exclusion boundary and uncovers a real 503",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-deferred-advancing-excl-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let readyForHoldExpiry = false;
        let steerCCommitted = false;
        let ownUserInputLookups = 0;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onOwnUserInputIndexLookup: () =>
              Effect.sync(() => {
                if (!readyForHoldExpiry || steerCCommitted) return;
                ownUserInputLookups += 1;
                steerCCommitted = true;
                // Steer C's own "continue" and real 503 commit right between the initial read
                // (which saw B's "continue" exclusion boundary + B's 502) and ownUserInputIndex().
                appendStatusSteps([
                  [14, 3, Buffer.from("continue")],
                  [17, 3, serviceUnavailable],
                ]);
              }),
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  )
                : Deferred.succeed(steerCStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerCGate)),
                  ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer B sends "continue", inserts its input + 502, and rejects after Steer C starts.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-advancing-excl-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-advancing-excl-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        appendStatusSteps([
          [14, 3, Buffer.from("continue")],
          [17, 3, badGateway],
        ]);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Steer B rejected after inserting"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer C started." },
        });
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        readyForHoldExpiry = true;
        // Command hold timeout triggers finalization without another pending-reply probe.
        yield* TestClock.adjust("20 minutes");
        yield* TestClock.adjust("10 minutes");
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = finished.at(-1);
        assert.isAtLeast(ownUserInputLookups, 1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "advancing ownership past an earlier exclusion boundary must trigger a reread so C's real 503 is not hidden",
        );
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "rereads deferred finalization after a clean initial read when ownership advances past an older duplicate exclusion boundary and uncovers a real 503",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-deferred-clean-advancing-excl-",
        );
        const serviceUnavailable = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let readyForHoldExpiry = false;
        let steerCCommitted = false;
        let ownUserInputLookups = 0;
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onOwnUserInputIndexLookup: () =>
              Effect.sync(() => {
                if (!readyForHoldExpiry || steerCCommitted) return;
                ownUserInputLookups += 1;
                steerCCommitted = true;
                // Steer C's own "continue" and real 503 commit right after a clean initial read
                // that only observed B's older "continue" exclusion boundary.
                appendStatusSteps([
                  [14, 3, Buffer.from("continue")],
                  [17, 3, serviceUnavailable],
                ]);
              }),
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  )
                : Deferred.succeed(steerCStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerCGate)),
                  ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer B sends "continue", inserts only its input (no 502), and rejects after Steer C starts.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-clean-adv-excl-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-clean-adv-excl-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        appendStatusSteps([[14, 3, Buffer.from("continue")]]);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Steer B rejected after inserting"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer C started." },
        });
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        readyForHoldExpiry = true;
        // Command hold timeout triggers finalization without another pending-reply probe.
        yield* TestClock.adjust("20 minutes");
        yield* TestClock.adjust("10 minutes");
        const finished = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = finished.at(-1);
        assert.isAtLeast(ownUserInputLookups, 1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "advancing ownership past an earlier exclusion boundary after a clean initial read must trigger a reread so C's real 503 is not hidden",
        );
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.failure?.code, "503 Service Unavailable");
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "preserves a duplicate prompt's error exclusion boundary across a soft-interrupt continuation",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-soft-interrupt-dup-excl-",
        );
        const badGateway = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad gateway, Status: 502 Bad Gateway",
        );
        const steerBStarted = yield* Deferred.make<void>();
        const steerBGate = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const steerBRejectionHandled = yield* Deferred.make<void>();
        const steerCStarted = yield* Deferred.make<void>();
        const steerCGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const opened = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: false },
          {
            profileDirectory,
            onPromptErrorCallback: () =>
              Deferred.succeed(steerBRejectionHandled, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ attempt }) =>
              attempt === 1
                ? Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  )
                : Deferred.succeed(steerCStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerCGate)),
                  ),
          },
        );
        yield* opened.startTurn(1, false, "Prompt A");
        const settled1 = yield* opened.throughPromptSettled;
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        const turn1Id = settled1.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Started command.")],
        ]);
        // Steer B sends "continue", then Steer C repeats "continue" before B rejects without inserting.
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-soft-int-dup-b"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerBStarted);
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
          message: {
            messageId: MessageId.make("message-antigravity-soft-int-dup-c"),
            text: "continue",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.await(steerCStarted);
        yield* Deferred.fail(
          steerBGate,
          EffectAcpErrors.AcpRequestError.internalError("Steer B rejected before insertion"),
        );
        yield* Deferred.await(steerBRejectionHandled);
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steer C settled." },
        });
        yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        // Soft-interrupt Turn 1 before Steer C's SQLite rows commit.
        yield* opened.session.interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId: turn1Id,
        });
        const turn1Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Done.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" && turn1Terminal.status,
          "interrupted",
        );
        // Delayed predecessor 502 lands before Steer C's duplicate "continue" + clean reply.
        appendStatusSteps([
          [17, 3, badGateway],
          [14, 3, Buffer.from("continue")],
          [15, 3, Buffer.from("Steer C clean reply.")],
        ]);
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command finished.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Wake reply." },
        });
        yield* opened.send(opened.usage);
        assert.lengthOf(opened.offers, 1);
        yield* opened.startTurn(2, true);
        yield* TestClock.adjust("3 seconds");
        const turn2Done = yield* opened.until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Done.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" && turn2Terminal.status,
          "completed",
          "soft-interrupt post-settle wrapper must preserve the prior duplicate prompt's errorExclusionIndex so the predecessor 502 does not fail the continuation",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not complete an unanswered steer from a predecessor prompt's delayed USER_INPUT",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
          "t3-agy-steer-uncommitted-pred-",
        );
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            profileDirectory,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking about prompt A." },
        });
        const beforeSteer = yield* opened.until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        const steerId = MessageId.make("message-antigravity-steer-uncommitted-pred");
        yield* opened.session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId,
          message: {
            messageId: steerId,
            text: "Unanswered steer B",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        appendStatusSteps([
          [14, 3, Buffer.from("Prompt A")],
          [15, 3, Buffer.from("Prompt A finished while steer B was never processed.")],
        ]);
        yield* TestClock.adjust("15 minutes");
        const silent = yield* opened.until((event) => event.type === "turn.terminal");
        const terminal = silent.at(-1);
        assert.equal(
          terminal?.type === "turn.terminal" && terminal.status,
          "failed",
          "Prompt A's delayed USER_INPUT and PLANNER_RESPONSE(DONE) must not complete an unanswered steer",
        );
        const steerStatuses = silent.flatMap((event) =>
          event.type === "steer.updated" && event.messageId === steerId ? [event.status] : [],
        );
        assert.notInclude(steerStatuses, "completed");
        assert.equal(steerStatuses.at(-1), "pending");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("does not complete a silent automatic retry from a pre-retry planner response", () =>
    Effect.gen(function* () {
      const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
        "t3-agy-retry-unanswered-",
      );
      const notFoundError = Buffer.from(
        'NOT_FOUND (code 404): Requested entity was not found.\u001aHTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
      );
      const retryEntered = yield* Deferred.make<void>();
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
        {
          profileDirectory,
          onSteerPrompt: () =>
            Deferred.succeed(retryEntered, undefined).pipe(Effect.andThen(Effect.never)),
        },
      );
      yield* opened.startTurn(1, false);
      yield* opened.throughPromptSettled;
      appendStatusSteps([
        [14, 3, Buffer.from("initial prompt")],
        [15, 3, Buffer.from("I'll render once the fetch finishes.")],
      ]);
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      appendStatusSteps([[17, 3, notFoundError]]);
      yield* opened.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "NOT_FOUND (code 404): Requested entity was not found." },
      });
      yield* opened.send(opened.usage);
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(retryEntered);
      yield* opened.until(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      // Let the forked retry fiber complete promptDispatched and arm the watchdog before advancing.
      yield* TestClock.adjust("1 second");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [{ type: "text", text: "continue" }]);
      appendStatusSteps([
        [15, 3, Buffer.from("Late pre-retry planner reply without retry USER_INPUT.")],
      ]);
      yield* TestClock.adjust("15 minutes");
      const silent = yield* opened.until((event) => event.type === "turn.terminal");
      const terminal = silent.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "failed",
        "an unanswered automatic retry must not complete from a late planner response without retry USER_INPUT",
      );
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

    it.effect.each([
      {
        label: "settles an absorbed steer in place",
        pendingReplyAfterSettle: false,
        keepBackgroundWork: false,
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

    it.effect.each(["refusal", "error"] as const)(
      "keeps a superseded deferred steer pending when it settles with stopReason %s",
      (stopReason) =>
        Effect.gen(function* () {
          const { profileDirectory, appendStatusSteps } = yield* makeStatusStepAppender(
            `t3-agy-superseded-deferred-${stopReason}-`,
          );
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const promptCallbacks = yield* Queue.unbounded<void>();
          const steerCStarted = yield* Deferred.make<void>();
          const steerBId = MessageId.make(`message-antigravity-deferred-${stopReason}-b`);
          const steerCId = MessageId.make(`message-antigravity-deferred-${stopReason}-c`);
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              profileDirectory,
              skipInitialReply: true,
              skipInitialUsage: true,
              onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Prompt A thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;
          appendStatusSteps([
            [14, 3, Buffer.from("Prompt A")],
            [15, 3, Buffer.from("Prompt A open reply.")],
          ]);

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B ${stopReason}`),
          });
          yield* Deferred.await(steerBStarted);
          // Drain Prompt A's callback once holdsFirstPrompt releases on steer B.
          yield* Queue.take(promptCallbacks);
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C succeeds silently"),
          });
          yield* Deferred.await(steerCStarted);
          appendStatusSteps([
            [14, 3, Buffer.from("Steer C succeeds silently")],
            [15, 3, Buffer.from("Steer C finished cleanly.")],
          ]);
          assert.equal(yield* Queue.size(promptCallbacks), 0);
          yield* Deferred.succeed(steerBGate, { stopReason });
          yield* Queue.take(promptCallbacks);
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* TestClock.adjust("15 minutes");
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const allSteerEvents = steerEvents([...started, ...finished]);
          const steerBStatuses = allSteerEvents
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          const steerCStatuses = allSteerEvents
            .filter(([id]) => id === steerCId)
            .map(([, status]) => status);
          assert.notInclude(
            steerBStatuses,
            "completed",
            `superseded deferred steer with stopReason ${stopReason} must never be reported as completed`,
          );
          assert.equal(steerBStatuses.at(-1), "pending");
          assert.equal(steerCStatuses.at(-1), "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["refusal", "error", "cancelled"] as const)(
      "does not mark a deferred steer completed when it settles with stopReason %s while a newer steer holds the callback permit in hasPendingReply",
      (stopReason) =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const probeEntered = yield* Deferred.make<void>();
          const probeRelease = yield* Deferred.make<boolean>();
          const wireSettled = yield* Queue.unbounded<void>();
          const steerBId = MessageId.make(`message-antigravity-permit-race-${stopReason}-b`);
          const steerCId = MessageId.make(`message-antigravity-permit-race-${stopReason}-c`);
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              hasPendingReply: () =>
                Deferred.succeed(probeEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(probeRelease)),
                ),
              onPromptWireSettled: () => Queue.offer(wireSettled, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Prompt A thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B ${stopReason}`),
          });
          yield* Deferred.await(steerBStarted);
          // Drain Prompt A's wire settlement once holdsFirstPrompt releases on steer B.
          yield* Queue.take(wireSettled);
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C completes"),
          });
          yield* Deferred.await(steerCStarted);
          // C finishes first and pauses inside hasPendingReply while holding runtimeCallbackPermit.
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          yield* Deferred.await(probeEntered);
          yield* Queue.take(wireSettled);
          assert.equal(yield* Queue.size(wireSettled), 0);
          // While C holds the permit, B settles on the wire with refusal/error/cancelled.
          yield* Deferred.succeed(steerBGate, { stopReason });
          yield* Queue.take(wireSettled);
          // Now release C's probe to finalize the turn.
          yield* Deferred.succeed(probeRelease, false);
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const allSteerEvents = steerEvents([...started, ...finished]);
          const steerBStatuses = allSteerEvents
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          const steerCStatuses = allSteerEvents
            .filter(([id]) => id === steerCId)
            .map(([, status]) => status);
          assert.notInclude(
            steerBStatuses,
            "completed",
            `deferred steer rejected with ${stopReason} while C held runtimeCallbackPermit must never be marked completed`,
          );
          assert.equal(steerBStatuses.at(-1), "pending");
          assert.equal(steerCStatuses.at(-1), "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["refusal", "error", "cancelled"] as const)(
      "keeps an unsettled superseded deferred steer pending across turn completion when its RPC later resolves with %s",
      (stopReason) =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const promptCallbacks = yield* Queue.unbounded<void>();
          const steerBId = MessageId.make(`message-antigravity-open-superseded-${stopReason}-b`);
          const steerCId = MessageId.make(`message-antigravity-open-superseded-${stopReason}-c`);
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Prompt A thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B open then ${stopReason}`),
          });
          yield* Deferred.await(steerBStarted);
          yield* Queue.take(promptCallbacks);
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C finalizes first"),
          });
          yield* Deferred.await(steerCStarted);
          // C finishes and publishes turn.terminal("completed") while B's RPC is still open.
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          const finished = yield* until((event) => event.type === "turn.terminal");
          yield* Queue.take(promptCallbacks);
          assert.equal(yield* Queue.size(promptCallbacks), 0);
          // B rejects only after turn.terminal was published.
          yield* Deferred.succeed(steerBGate, { stopReason });
          yield* Queue.take(promptCallbacks);
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const allSteerEvents = steerEvents([...started, ...finished]);
          const steerBStatuses = allSteerEvents
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          const steerCStatuses = allSteerEvents
            .filter(([id]) => id === steerCId)
            .map(([, status]) => status);
          assert.notInclude(
            steerBStatuses,
            "completed",
            `unsettled superseded deferred steer that later returns ${stopReason} must never emit completed`,
          );
          assert.equal(steerBStatuses.at(-1), "pending");
          assert.equal(steerCStatuses.at(-1), "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["end_turn", "max_tokens", "cancelled"] as const)(
      "marks an unsettled superseded deferred steer completed when it settles cleanly while finalizeTurn awaits executedModel after C returns %s",
      (steerCStopReason) =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const finalizeReached = yield* Deferred.make<void>();
          const finalizeRelease = yield* Deferred.make<void>();
          const wireSettled = yield* Queue.unbounded<void>();
          const steerBId = MessageId.make(
            `message-antigravity-execmodel-clean-${steerCStopReason}-b`,
          );
          const steerCId = MessageId.make(
            `message-antigravity-execmodel-clean-${steerCStopReason}-c`,
          );
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              finalizeGate: { reached: finalizeReached, release: finalizeRelease },
              onPromptWireSettled: () => Queue.offer(wireSettled, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Prompt A thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, "Steer B finishes during executedModel"),
          });
          yield* Deferred.await(steerBStarted);
          yield* Queue.take(wireSettled);
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, `Steer C ends with ${steerCStopReason}`),
          });
          yield* Deferred.await(steerCStarted);

          // C settles and pauses finalizeTurn inside executedModel after draining pending steers.
          yield* Deferred.succeed(steerCGate, { stopReason: steerCStopReason });
          if (steerCStopReason === "cancelled") {
            yield* TestClock.adjust("5 seconds");
          }
          yield* Deferred.await(finalizeReached);
          yield* Queue.take(wireSettled);
          assert.equal(yield* Queue.size(wireSettled), 0);

          // B returns cleanly on the wire before terminal publication.
          yield* Deferred.succeed(steerBGate, { stopReason: "end_turn" });
          yield* Queue.take(wireSettled);

          yield* Deferred.succeed(finalizeRelease, undefined);
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          const expectedTerminalStatus =
            steerCStopReason === "end_turn"
              ? "completed"
              : steerCStopReason === "max_tokens"
                ? "failed"
                : "cancelled";
          assert.equal(
            terminal?.type === "turn.terminal" && terminal.status,
            expectedTerminalStatus,
          );
          const allSteerEvents = steerEvents([...started, ...finished]);
          const steerBStatuses = allSteerEvents
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          const steerCStatuses = allSteerEvents
            .filter(([id]) => id === steerCId)
            .map(([, status]) => status);
          assert.equal(
            steerBStatuses.at(-1),
            "completed",
            `superseded deferred steer that settles cleanly before turn.terminal (${expectedTerminalStatus}) must end completed so it is not re-dispatched`,
          );
          assert.equal(
            steerCStatuses.at(-1),
            steerCStopReason === "end_turn" ? "completed" : "pending",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "restores pending status when a superseded deferred steer refuses after background settlement drained pending steers",
      () =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const promptCallbacks = yield* Queue.unbounded<void>();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerBId = MessageId.make("message-antigravity-bg-drain-refusal-b");
          const steerCId = MessageId.make("message-antigravity-bg-drain-refusal-c");
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              skipInitialReply: true,
              skipInitialUsage: true,
              onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Prompt A thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, "Steer B refuses late"),
          });
          yield* Deferred.await(steerBStarted);
          yield* Queue.take(promptCallbacks);
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C settles first"),
          });
          yield* Deferred.await(steerCStarted);
          // C settles first while background work keeps the turn open, draining pending steers.
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          yield* Queue.take(promptCallbacks);
          assert.equal(yield* Queue.size(promptCallbacks), 0);
          // Now B refuses while the turn is still open.
          yield* Deferred.succeed(steerBGate, { stopReason: "refusal" });
          yield* Queue.take(promptCallbacks);
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* send(opened.usage);
          yield* TestClock.adjust("5 seconds");
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const allSteerEvents = steerEvents([...started, ...finished]);
          const steerBStatuses = allSteerEvents
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          const steerCStatuses = allSteerEvents
            .filter(([id]) => id === steerCId)
            .map(([, status]) => status);
          assert.equal(
            steerBStatuses.at(-1),
            "pending",
            "refusing after background settlement drained pending steers must restore B to pending",
          );
          assert.equal(steerCStatuses.at(-1), "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["refusal", "error", "cancelled", "rpc_error"] as const)(
      "restores pending status before finalize when an already-released deferred steer settles with %s while a newer steer holds hasPendingReply",
      (outcomeKind) =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const probeEntered = yield* Deferred.make<void>();
          const probeRelease = yield* Deferred.make<boolean>();
          const steerBWireSettled = yield* Deferred.make<void>();
          const steerBId = MessageId.make(`message-antigravity-released-permit-${outcomeKind}-b`);
          const steerCId = MessageId.make(`message-antigravity-released-permit-${outcomeKind}-c`);
          let waitForSteerBWireSettle = false;
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              hasPendingReply: () =>
                Deferred.succeed(probeEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(probeRelease)),
                ),
              onPromptWireSettled: () =>
                waitForSteerBWireSettle
                  ? Deferred.succeed(steerBWireSettled, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt A reply." },
          });
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B ${outcomeKind}`),
          });
          yield* Deferred.await(steerBStarted);
          // Close Prompt A's reply while deferred steer B is pending, then start the next reply so B
          // emits pending -> completed and leaves pendingPromptSteers.
          yield* send(opened.usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Boundary chunk releases B." },
          });
          const released = yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerBId &&
              event.status === "completed",
          );

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C completes"),
          });
          yield* Deferred.await(steerCStarted);
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          yield* Deferred.await(probeEntered);

          // While C holds runtimeCallbackPermit in hasPendingReply, already-released B rejects on the wire.
          waitForSteerBWireSettle = true;
          if (outcomeKind === "rpc_error") {
            yield* Deferred.fail(
              steerBGate,
              EffectAcpErrors.AcpRequestError.internalError("Steer B rejected after release"),
            );
          } else {
            yield* Deferred.succeed(steerBGate, { stopReason: outcomeKind });
          }
          yield* Deferred.await(steerBWireSettled);

          // Releasing C's probe finalizes the turn before B's callback acquires runtimeCallbackPermit.
          yield* Deferred.succeed(probeRelease, false);
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const allSteerEvents = steerEvents([...started, ...released, ...finished]);
          const steerBStatuses = allSteerEvents
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          const steerCStatuses = allSteerEvents
            .filter(([id]) => id === steerCId)
            .map(([, status]) => status);
          assert.include(steerBStatuses, "completed");
          assert.equal(
            steerBStatuses.at(-1),
            "pending",
            `already-released deferred steer rejected with ${outcomeKind} while C held hasPendingReply must revert to pending before turn.terminal`,
          );
          assert.equal(steerCStatuses.at(-1), "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["before_finalize", "after_finalize"] as const)(
      "emits pending when a non-deferred steer hits an RPC error before a later steer supersedes it and B's error callback arrives %s",
      (callbackTiming) =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerBWireSettledReached = yield* Deferred.make<void>();
          const steerBWireSettledRelease = yield* Deferred.make<void>();
          const steerBErrorHandled = yield* Deferred.make<void>();
          const steerBId = MessageId.make(
            `message-antigravity-nondeferred-rpc-race-${callbackTiming}-b`,
          );
          const steerCId = MessageId.make(
            `message-antigravity-nondeferred-rpc-race-${callbackTiming}-c`,
          );
          let pauseNextWireSettle = false;
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: false },
            {
              onPromptWireSettled: () =>
                Effect.suspend(() => {
                  if (!pauseNextWireSettle) return Effect.void;
                  pauseNextWireSettle = false;
                  return Deferred.succeed(steerBWireSettledReached, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBWireSettledRelease)),
                  );
                }),
              onPromptErrorCallback: () =>
                Deferred.succeed(steerBErrorHandled, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          const settled = yield* throughPromptSettled;
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          const providerTurnId = settled.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // Prompt A already settled and closed its reply, so Steer B is non-deferred.
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, "Non-deferred steer B"),
          });
          yield* Deferred.await(steerBStarted);

          // Fail B with an RPC error while B is still current (superseded() === false), pausing
          // right after wire settlement before B's error callback acquires runtimeCallbackPermit.
          pauseNextWireSettle = true;
          yield* Deferred.fail(
            steerBGate,
            EffectAcpErrors.AcpRequestError.internalError("Steer B rejected before C committed"),
          );
          yield* Deferred.await(steerBWireSettledReached);

          // Steer C commits while B's error callback is still waiting for runtimeCallbackPermit.
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Superseding steer C"),
          });
          yield* Deferred.await(steerCStarted);

          if (callbackTiming === "before_finalize") {
            yield* Deferred.succeed(steerBWireSettledRelease, undefined);
            yield* Deferred.await(steerBErrorHandled);
          }

          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* send(opened.usage);
          yield* TestClock.adjust("5 seconds");
          const finished = yield* until((event) => event.type === "turn.terminal");
          if (callbackTiming === "after_finalize") {
            yield* Deferred.succeed(steerBWireSettledRelease, undefined);
            yield* Deferred.await(steerBErrorHandled);
          }
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const steerBStatuses = steerEvents([...settled, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          assert.deepEqual(
            steerBStatuses,
            ["pending"],
            `non-deferred steer B rejected before C superseded it (callback ${callbackTiming}) must emit pending exactly once`,
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["direct", "released_deferred"] as const)(
      "restores pending status when a %s steer rejects while finalizeTurn awaits executedModel",
      (steerKind) =>
        Effect.gen(function* () {
          const isDeferred = steerKind === "released_deferred";
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const finalizeReached = yield* Deferred.make<void>();
          const finalizeRelease = yield* Deferred.make<void>();
          const steerBWireSettled = yield* Deferred.make<void>();
          const steerBId = MessageId.make(`message-antigravity-finalize-execmodel-${steerKind}-b`);
          const steerCId = MessageId.make(`message-antigravity-finalize-execmodel-${steerKind}-c`);
          let waitForSteerBWireSettle = false;
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: isDeferred },
            {
              skipInitialReply: isDeferred,
              skipInitialUsage: isDeferred,
              finalizeGate: { reached: finalizeReached, release: finalizeRelease },
              onPromptWireSettled: () =>
                waitForSteerBWireSettle
                  ? Deferred.succeed(steerBWireSettled, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          let preEvents: Array<ProviderAdapter.ProviderAdapterV2Event>;
          if (isDeferred) {
            preEvents = [
              ...(yield* until(
                (event) =>
                  event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
              )),
            ];
            yield* send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Prompt A reply." },
            });
            preEvents.push(
              ...(yield* until(
                (event) =>
                  event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
              )),
            );
          } else {
            preEvents = [...(yield* throughPromptSettled)];
            yield* Queue.take(opened.promptSettledWithBackgroundWork);
          }
          const providerTurnId = preEvents.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B ${steerKind}`),
          });
          yield* Deferred.await(steerBStarted);
          if (isDeferred) {
            yield* send(opened.usage);
            yield* send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Boundary chunk releases B." },
            });
            preEvents.push(
              ...(yield* until(
                (event) =>
                  event.type === "steer.updated" &&
                  event.messageId === steerBId &&
                  event.status === "completed",
              )),
            );
            yield* send(opened.usage);
          }

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C finishes"),
          });
          yield* Deferred.await(steerCStarted);
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          // finalizeTurn has already set finalized=true and run settlePendingPromptSteers,
          // and is now paused inside flavor.executedModel before publishing turn.terminal.
          yield* Deferred.await(finalizeReached);

          waitForSteerBWireSettle = true;
          yield* Deferred.succeed(steerBGate, { stopReason: "refusal" });
          yield* Deferred.await(steerBWireSettled);

          yield* Deferred.succeed(finalizeRelease, undefined);
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const steerBStatuses = steerEvents([...preEvents, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          if (isDeferred) {
            assert.include(steerBStatuses, "completed");
          }
          assert.equal(
            steerBStatuses.at(-1),
            "pending",
            `${steerKind} steer B rejected while finalizeTurn awaited executedModel must emit pending before turn.terminal`,
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["direct", "released_deferred"] as const)(
      "restores pending status before turn.terminal when a superseded %s steer stays open and rejects after terminal",
      (steerKind) =>
        Effect.gen(function* () {
          const isDeferred = steerKind === "released_deferred";
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const promptCallbacks = yield* Queue.unbounded<void>();
          const steerBId = MessageId.make(`message-antigravity-open-late-reject-${steerKind}-b`);
          const steerCId = MessageId.make(`message-antigravity-open-late-reject-${steerKind}-c`);
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: isDeferred },
            {
              skipInitialReply: isDeferred,
              skipInitialUsage: isDeferred,
              onPromptCallback: () => Queue.offer(promptCallbacks, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          let preEvents: Array<ProviderAdapter.ProviderAdapterV2Event>;
          if (isDeferred) {
            preEvents = [
              ...(yield* until(
                (event) =>
                  event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
              )),
            ];
            yield* send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Prompt A reply." },
            });
            preEvents.push(
              ...(yield* until(
                (event) =>
                  event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
              )),
            );
          } else {
            preEvents = [...(yield* throughPromptSettled)];
            yield* Queue.take(opened.promptSettledWithBackgroundWork);
            yield* Queue.take(promptCallbacks);
          }
          const providerTurnId = preEvents.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B open ${steerKind}`),
          });
          yield* Deferred.await(steerBStarted);
          if (isDeferred) {
            yield* Queue.take(promptCallbacks);
            yield* send(opened.usage);
            yield* send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Boundary chunk releases B." },
            });
            preEvents.push(
              ...(yield* until(
                (event) =>
                  event.type === "steer.updated" &&
                  event.messageId === steerBId &&
                  event.status === "completed",
              )),
            );
            yield* send(opened.usage);
          }

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C completes while B stays open"),
          });
          yield* Deferred.await(steerCStarted);
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          const finished = yield* until((event) => event.type === "turn.terminal");
          yield* Queue.take(promptCallbacks);
          assert.equal(yield* Queue.size(promptCallbacks), 0);

          // B rejects only after turn.terminal has already been published.
          yield* Deferred.succeed(steerBGate, { stopReason: "refusal" });
          yield* Queue.take(promptCallbacks);
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const steerBStatuses = steerEvents([...preEvents, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          if (isDeferred) {
            assert.include(steerBStatuses, "completed");
          }
          assert.equal(
            steerBStatuses.at(-1),
            "pending",
            `superseded ${steerKind} steer B still open at turn.terminal must restore pending before terminal so late refusal cannot lose it`,
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "emits pending when a cancelled direct steer is superseded after its callback finishes",
      () =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerBCallbackDone = yield* Deferred.make<void>();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerBId = MessageId.make("message-antigravity-cancelled-direct-then-superseded-b");
          const steerCId = MessageId.make("message-antigravity-cancelled-direct-then-superseded-c");
          let waitForSteerBCallback = false;
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: false },
            {
              onPromptCallback: () =>
                waitForSteerBCallback
                  ? Deferred.succeed(steerBCallbackDone, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          const settled = yield* throughPromptSettled;
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          const providerTurnId = settled.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, "Cancelled direct steer B"),
          });
          yield* Deferred.await(steerBStarted);

          waitForSteerBCallback = true;
          yield* Deferred.succeed(steerBGate, { stopReason: "cancelled" });
          yield* Deferred.await(steerBCallbackDone);
          yield* Queue.take(opened.promptSettledWithBackgroundWork);

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Superseding steer C"),
          });
          yield* Deferred.await(steerCStarted);
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const steerBStatuses = steerEvents([...settled, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          assert.deepEqual(
            steerBStatuses,
            ["pending"],
            "cancelled direct steer B whose callback finished before superseding steer C arrived must emit pending",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "emits pending when a direct steer in busy-RPC retry backoff is superseded and finalized before retry",
      () =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const busyRetryEntered = yield* Deferred.make<void>();
          const steerBId = MessageId.make("message-antigravity-direct-busy-backoff-b");
          const steerCId = MessageId.make("message-antigravity-direct-busy-backoff-c");
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: false },
            {
              onBusyPromptRetrySleep: () =>
                Deferred.succeed(busyRetryEntered, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          const settled = yield* throughPromptSettled;
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          const providerTurnId = settled.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, "Direct steer B hits busy RPC"),
          });
          yield* Deferred.await(steerBStarted);

          // Fail B with the retryable busy RPC error so B enters its 1-second retry backoff.
          yield* Deferred.fail(
            steerBGate,
            EffectAcpErrors.AcpRequestError.internalError("Agent is already processing a prompt"),
          );
          yield* Deferred.await(busyRetryEntered);

          // Admit and finish C before the 1-second retry interval elapses.
          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Superseding steer C completes before retry"),
          });
          yield* Deferred.await(steerCStarted);
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "Done.", exit_code: 0 },
          });
          yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" });
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          const steerBStatuses = steerEvents([...settled, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          assert.deepEqual(
            steerBStatuses,
            ["pending"],
            "direct steer B superseded and finalized during busy-RPC retry backoff must emit pending before turn.terminal",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["cancelled", "stop"] as const)(
      "keeps an already-released deferred steer queued for terminal drain when its rejection callback finishes during %s finalizeTurn",
      (finalizeCause) =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const steerCStarted = yield* Deferred.make<void>();
          const steerCGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const finalizeReached = yield* Deferred.make<void>();
          const finalizeRelease = yield* Deferred.make<void>();
          const steerBCallbackDone = yield* Deferred.make<void>();
          const steerBId = MessageId.make(
            `message-antigravity-release-cb-in-finalize-${finalizeCause}-b`,
          );
          const steerCId = MessageId.make(
            `message-antigravity-release-cb-in-finalize-${finalizeCause}-c`,
          );
          let waitForSteerBCallback = false;
          const opened = yield* openSessionWithRunningCommand(
            finalizeCause === "stop" ? { WaitMsBeforeAsync: 10000 } : {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              ...(finalizeCause === "stop" ? {} : { initialToolCalls: [] }),
              skipInitialReply: true,
              skipInitialUsage: true,
              finalizeGate: { reached: finalizeReached, release: finalizeRelease },
              onPromptCallback: () =>
                waitForSteerBCallback
                  ? Deferred.succeed(steerBCallbackDone, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              onSteerPrompt: ({ attempt }) => {
                if (attempt === 1) {
                  return Deferred.succeed(steerBStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(steerBGate)),
                  );
                }
                return Deferred.succeed(steerCStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerCGate)),
                );
              },
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          const preEvents: Array<ProviderAdapter.ProviderAdapterV2Event> =
            finalizeCause === "stop"
              ? [
                  ...(yield* until(
                    (event) =>
                      event.type === "turn_item.updated" &&
                      event.turnItem.type === "command_execution",
                  )),
                ]
              : [];
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt A reply." },
          });
          preEvents.push(
            ...(yield* until(
              (event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
            )),
          );
          const providerTurnId = preEvents.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Steer B ${finalizeCause}`),
          });
          yield* Deferred.await(steerBStarted);
          yield* send(opened.usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Boundary chunk releases B." },
          });
          preEvents.push(
            ...(yield* until(
              (event) =>
                event.type === "steer.updated" &&
                event.messageId === steerBId &&
                event.status === "completed",
            )),
          );
          yield* send(opened.usage);

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerCId, "Steer C"),
          });
          yield* Deferred.await(steerCStarted);

          const stopFiber =
            finalizeCause === "cancelled"
              ? yield* Deferred.succeed(steerCGate, { stopReason: "cancelled" }).pipe(
                  Effect.andThen(TestClock.adjust("5 seconds")),
                  Effect.as(undefined),
                )
              : yield* Deferred.succeed(steerCGate, { stopReason: "end_turn" }).pipe(
                  Effect.andThen(Queue.take(opened.promptSettledWithBackgroundWork)),
                  Effect.andThen(
                    session
                      .interruptTurn({
                        providerThread,
                        providerTurnId,
                      })
                      .pipe(Effect.forkScoped),
                  ),
                );
          // finalizeTurn is now running outside runtimeCallbackPermit and paused in executedModel.
          yield* Deferred.await(finalizeReached);

          // B returns refusal and its serialized callback runs to completion while finalized=true.
          waitForSteerBCallback = true;
          yield* Deferred.succeed(steerBGate, { stopReason: "refusal" });
          yield* Deferred.await(steerBCallbackDone);

          yield* Deferred.succeed(finalizeRelease, undefined);
          if (stopFiber !== undefined) {
            yield* Fiber.join(stopFiber);
          }
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(
            terminal?.type === "turn.terminal" && terminal.status,
            finalizeCause === "cancelled" ? "cancelled" : "interrupted",
          );
          const steerBStatuses = steerEvents([...preEvents, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          assert.include(steerBStatuses, "completed");
          assert.equal(
            steerBStatuses.at(-1),
            "pending",
            `already-released deferred steer B whose callback ran during ${finalizeCause} finalizeTurn must still revert to pending before turn.terminal`,
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "emits pending when Stop interrupts a direct steer waiting in busy-RPC retry backoff",
      () =>
        Effect.gen(function* () {
          const steerBStarted = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const busyRetryEntered = yield* Deferred.make<void>();
          const steerBId = MessageId.make("message-antigravity-direct-busy-stop-b");
          const opened = yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: false },
            {
              onBusyPromptRetrySleep: () =>
                Deferred.succeed(busyRetryEntered, undefined).pipe(Effect.asVoid),
              onSteerPrompt: () =>
                Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                ),
            },
          );
          const { session, providerThread, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          const settled = yield* throughPromptSettled;
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          const providerTurnId = settled.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, "Direct steer B busy then Stop"),
          });
          yield* Deferred.await(steerBStarted);

          yield* Deferred.fail(
            steerBGate,
            EffectAcpErrors.AcpRequestError.internalError("Agent is already processing a prompt"),
          );
          yield* Deferred.await(busyRetryEntered);

          const stopFiber = yield* session
            .interruptTurn({
              providerThread,
              providerTurnId,
            })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(stopFiber);
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
          const steerBStatuses = steerEvents([...settled, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          assert.deepEqual(
            steerBStatuses,
            ["pending"],
            "Stop during busy-RPC retry backoff on a direct steer must emit pending before turn.terminal",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each(["busy", "invalid_params", "refusal", "cancelled"] as const)(
      "handles a direct steer settling with %s after Stop",
      (rejectionKind) =>
        Effect.gen(function* () {
          const steerBId = MessageId.make(
            `message-antigravity-direct-steer-stop-then-${rejectionKind}-b`,
          );
          const steerBStarted = yield* Deferred.make<void>();
          const cancelReached = yield* Deferred.make<void>();
          const steerBGate = yield* Deferred.make<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: false },
            {
              onCancel: () => Deferred.succeed(cancelReached, undefined).pipe(Effect.asVoid),
              onSteerPrompt: () =>
                Deferred.succeed(steerBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(steerBGate)),
                ),
            },
          );
          const { session, providerThread, startTurn, until, throughPromptSettled } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");

          yield* startTurn(1, false, "Prompt A");
          const settled = yield* throughPromptSettled;
          yield* Queue.take(opened.promptSettledWithBackgroundWork);
          const providerTurnId = settled.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerBId, `Direct steer B Stop then ${rejectionKind}`),
          });
          yield* Deferred.await(steerBStarted);

          const stopFiber = yield* session
            .interruptTurn({
              providerThread,
              providerTurnId,
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(cancelReached);

          if (rejectionKind === "cancelled" || rejectionKind === "refusal") {
            yield* Deferred.succeed(steerBGate, { stopReason: rejectionKind });
          } else if (rejectionKind === "invalid_params") {
            yield* Deferred.fail(
              steerBGate,
              EffectAcpErrors.AcpRequestError.invalidParams("Invalid prompt parameters"),
            );
          } else {
            yield* Deferred.fail(
              steerBGate,
              EffectAcpErrors.AcpRequestError.internalError("Agent is already processing a prompt"),
            );
          }
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(stopFiber);
          const finished = yield* until((event) => event.type === "turn.terminal");
          const terminal = finished.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
          const steerBStatuses = steerEvents([...settled, ...finished])
            .filter(([id]) => id === steerBId)
            .map(([, status]) => status);
          assert.deepEqual(
            steerBStatuses,
            rejectionKind === "cancelled" ? [] : ["pending"],
            rejectionKind === "cancelled"
              ? "normal cancelled stopReason after Stop on an accepted direct steer must not emit pending"
              : `a ${rejectionKind} rejection arriving after Stop on a direct steer must emit pending before turn.terminal`,
          );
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
  const makeSessionStepAppender = Effect.fn("makeSessionStepAppender")(function* (prefix: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix });
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fileSystem.makeDirectory(conversations, { recursive: true });
    let nextIdx = 0;
    const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
      const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
      try {
        database.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
        );
        const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
        for (const [type, payload] of steps) insert.run(nextIdx++, type, payload);
      } finally {
        database.close();
      }
    };
    return { profileDirectory, appendSteps };
  });

  it.effect(
    "fails a deferred post-settle wake when the session log ends in a non-resumable error",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, appendSteps } =
          yield* makeSessionStepAppender("t3-agy-deferred-error-");
        const quotaError = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[reason:QUOTA_EXHAUSTED]]",
        );

        const { command, send, startTurn, throughPromptSettled, throughTerminal } =
          yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, undefined, {
            profileDirectory,
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;
        appendSteps([
          [14, Buffer.from("chart")],
          [15, Buffer.from("I'll render once the fetch finishes.")],
          [8, Buffer.from("fetch")],
        ]);

        // Background command completes, wake hits a 429, streams the notice without usage_update.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        appendSteps([[17, quotaError]]);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "RESOURCE_EXHAUSTED (code 429)" },
        });

        yield* TestClock.adjust("2 minutes");
        const terminal = (yield* throughTerminal).at(-1);
        if (terminal?.type !== "turn.terminal") {
          return assert.fail("expected turn.terminal");
        }
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.class, "usage_limit");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "resumes a transient 404 once during a deferred post-settle wake and fails if it recurs",
    () =>
      Effect.gen(function* () {
        const notFoundError = Buffer.from(
          'NOT_FOUND (code 404): Requested entity was not found.\u001aHTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
        );
        const runScenario = (retrySucceeds: boolean) =>
          Effect.gen(function* () {
            const { profileDirectory, appendSteps } =
              yield* makeSessionStepAppender("t3-agy-deferred-404-");

            const opened = yield* openSessionWithRunningCommand(
              { WaitMsBeforeAsync: 10000 },
              undefined,
              { agentVersion: "1.5.11", holdsFirstPrompt: false },
              {
                profileDirectory,
                onSteerPrompt: ({ send }) =>
                  Effect.gen(function* () {
                    if (retrySucceeds) {
                      appendSteps([
                        [14, Buffer.from("continue")],
                        [15, Buffer.from("Recovered answer")],
                      ]);
                      yield* send({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Recovered answer" },
                      });
                    } else {
                      appendSteps([
                        [14, Buffer.from("continue")],
                        [17, notFoundError],
                      ]);
                      yield* send({
                        sessionUpdate: "agent_message_chunk",
                        content: {
                          type: "text",
                          text: "NOT_FOUND (code 404): Requested entity was not found.",
                        },
                      });
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              },
            );
            yield* opened.startTurn(1, false);
            yield* opened.throughPromptSettled;
            appendSteps([
              [14, Buffer.from("chart")],
              [15, Buffer.from("I'll render once the fetch finishes.")],
              [8, Buffer.from("fetch")],
            ]);

            yield* opened.send({
              sessionUpdate: "tool_call_update",
              ...opened.command,
              status: "completed",
              rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
            });
            appendSteps([[17, notFoundError]]);
            yield* opened.send({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "NOT_FOUND (code 404): Requested entity was not found.",
              },
            });

            yield* TestClock.adjust("2 minutes");
            // Wait for the one-time automatic "continue" retry (or fail fast if the turn finalized).
            const retryEvents = yield* opened.until(
              (event) =>
                event.type === "turn.terminal" ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.type === "error" &&
                  event.turnItem.title === "Provider retry"),
            );
            assert.notEqual(
              retryEvents.at(-1)?.type,
              "turn.terminal",
              "deferred 404 should auto-retry instead of finalizing immediately",
            );
            const tailEvents = yield* opened.throughTerminal;
            return {
              prompts: opened.prompts,
              events: [...retryEvents, ...tailEvents],
              terminal: tailEvents.at(-1),
            };
          });

        const recovered = yield* runScenario(true);
        assert.equal(
          recovered.terminal?.type === "turn.terminal" && recovered.terminal.status,
          "completed",
        );
        assert.lengthOf(recovered.prompts, 2);
        assert.deepEqual(recovered.prompts[1]?.prompt, [{ type: "text", text: "continue" }]);
        const recoveredReply = recovered.events.findLast(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        );
        assert.equal(
          recoveredReply?.type === "message.updated" ? recoveredReply.message.text : null,
          "Recovered answer",
          "recovered reply must start in a fresh text segment without the prior 404 error text",
        );
        assert.isTrue(
          recovered.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.title === "Provider recovered",
          ),
        );

        const failed = yield* runScenario(false);
        if (failed.terminal?.type !== "turn.terminal" || failed.terminal.status !== "failed") {
          return assert.fail("expected failed turn.terminal");
        }
        assert.equal(failed.terminal.failure?.code, "NOT_FOUND");
        assert.equal(failed.terminal.retry?.attempt, 1);
        assert.isFalse(
          failed.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.title === "Provider recovered",
          ),
          "a repeated error chunk must not report Provider recovered before the retry outcome is checked",
        );
        assert.lengthOf(failed.prompts, 2, "must not auto-resume more than once");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    "direct",
    "after intervening user turn",
    "after intervening user turn before SQLite USER_INPUT",
    "after intervening user turn with post-end_turn SQLite USER_INPUT",
    "after intervening user turn with post-USER_INPUT error",
    "after soft interrupt",
  ] as const)(
    "fails a continuation run when a post-finalize daemon wake ends in an upstream error (%s)",
    (mode) =>
      Effect.gen(function* () {
        const isPostUserInputError =
          mode === "after intervening user turn with post-USER_INPUT error";
        const isInterveningUserTurn =
          mode === "after intervening user turn" ||
          mode === "after intervening user turn before SQLite USER_INPUT" ||
          mode === "after intervening user turn with post-end_turn SQLite USER_INPUT" ||
          isPostUserInputError;
        const isPostEndTurnSqliteCommit =
          mode === "after intervening user turn with post-end_turn SQLite USER_INPUT" ||
          isPostUserInputError;
        let postEndTurnSettled = false;
        const postEndTurnNegativeProbe = yield* Deferred.make<void>();
        const { profileDirectory, appendSteps } = yield* makeSessionStepAppender(
          "t3-agy-continuation-error-",
        );
        const badGatewayError = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
        );
        const serviceUnavailableError = Buffer.from(
          "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service Unavailable, Status: 503 Service Unavailable, Details: []",
        );

        const {
          command,
          offers,
          providerThread,
          send,
          session,
          startTurn,
          throughPromptSettled,
          throughTerminal,
        } = yield* openSessionWithRunningCommand(
          mode === "after soft interrupt"
            ? { WaitMsBeforeAsync: 10000 }
            : { IsDaemon: true, WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            profileDirectory,
            ...(isPostEndTurnSqliteCommit
              ? {
                  onPromptWireSettled: () =>
                    Effect.sync(() => {
                      postEndTurnSettled = true;
                    }),
                  onUserInputProbe: (found) =>
                    postEndTurnSettled && !found
                      ? Deferred.succeed(postEndTurnNegativeProbe, undefined).pipe(Effect.asVoid)
                      : Effect.void,
                }
              : {}),
            ...(isInterveningUserTurn
              ? {
                  onSteerPrompt: ({ send: sendUpdate }) =>
                    Effect.gen(function* () {
                      if (
                        mode === "after intervening user turn before SQLite USER_INPUT" ||
                        isPostEndTurnSqliteCommit
                      ) {
                        // Both the unnamed reply and its usage_update arrive before SQLite commits USER_INPUT.
                        yield* sendUpdate({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "User reply ok." },
                        });
                        yield* sendUpdate({
                          sessionUpdate: "usage_update",
                          size: 100,
                          used: 20,
                        });
                        if (!isPostEndTurnSqliteCommit) {
                          appendSteps([
                            [14, Buffer.from("user follow-up")],
                            [15, Buffer.from("User reply ok.")],
                          ]);
                        }
                      } else {
                        appendSteps([
                          [14, Buffer.from("user follow-up")],
                          [15, Buffer.from("User reply ok.")],
                        ]);
                        yield* sendUpdate({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "User reply ok." },
                        });
                        yield* sendUpdate({
                          sessionUpdate: "usage_update",
                          size: 100,
                          used: 20,
                        });
                      }
                      return { stopReason: "end_turn" as const };
                    }),
                }
              : {}),
          },
        );
        yield* startTurn(1, false);
        if (mode === "after soft interrupt") {
          const started = yield* throughPromptSettled;
          const turn = started.find((event) => event.type === "provider_turn.updated");
          if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
          appendSteps([
            [14, Buffer.from("start command")],
            [15, Buffer.from("Command running.")],
            [8, Buffer.from("command")],
          ]);
          yield* session.interruptTurn({
            providerThread,
            providerTurnId: turn.providerTurn.id,
          });
          const firstTerminal = (yield* throughTerminal).at(-1);
          assert.equal(
            firstTerminal?.type === "turn.terminal" && firstTerminal.status,
            "interrupted",
          );
        } else {
          appendSteps([
            [14, Buffer.from("start daemon")],
            [15, Buffer.from("Daemon running.")],
            [8, Buffer.from("daemon")],
          ]);
          const firstTerminal = (yield* throughTerminal).at(-1);
          assert.equal(
            firstTerminal?.type === "turn.terminal" && firstTerminal.status,
            "completed",
          );
        }

        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        assert.lengthOf(offers, 1);
        // Error recorded before continuation run attaches (e.g. fast wake failure).
        // In post-USER_INPUT error mode, write it after Turn 2 captures its baseline so Turn 2's
        // watcher sees BOTH the wake's 502 before USER_INPUT and Turn 2's distinct 503 after it.
        if (!isPostUserInputError) {
          appendSteps([[17, badGatewayError]]);
        }
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "502 Bad Gateway" },
        });
        if (isInterveningUserTurn) {
          postEndTurnSettled = false;
          yield* startTurn(2, false);
          if (isPostEndTurnSqliteCommit) {
            // Wait until followPrompt's real post-end_turn SQLite probe completes with false.
            yield* Deferred.await(postEndTurnNegativeProbe);
            appendSteps(
              isPostUserInputError
                ? [
                    [17, badGatewayError],
                    [14, Buffer.from("user follow-up")],
                    [17, serviceUnavailableError],
                  ]
                : [
                    [14, Buffer.from("user follow-up")],
                    [15, Buffer.from("User reply ok.")],
                  ],
            );
            yield* TestClock.adjust("25 millis");
          }
          const userEvents = yield* throughTerminal;
          const userTerminal = userEvents.at(-1);
          if (isPostUserInputError) {
            if (userTerminal?.type !== "turn.terminal") {
              return assert.fail("expected turn.terminal for user turn");
            }
            assert.equal(
              userTerminal.status,
              "failed",
              "a distinct error after USER_INPUT must remain on the user turn instead of being filtered as a wake error",
            );
            assert.equal(userTerminal.failure?.message, "Service Unavailable");
            return;
          }
          assert.equal(userTerminal?.type === "turn.terminal" && userTerminal.status, "completed");
          const userAssistant = userEvents
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.include(
            userAssistant,
            "User reply ok.",
            "unnamed user reply after USER_INPUT must route to the user turn instead of the prior wake",
          );
          assert.notInclude(userAssistant, "502 Bad Gateway");
        }
        assert.isTrue(Option.isSome(yield* offers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* startTurn(isInterveningUserTurn ? 3 : 2, true);
        yield* TestClock.adjust(isInterveningUserTurn ? "3 seconds" : "2 minutes");

        const continuedEvents = yield* throughTerminal;
        const continuedTerminal = continuedEvents.at(-1);
        if (continuedTerminal?.type !== "turn.terminal") {
          return assert.fail("expected turn.terminal");
        }
        assert.equal(continuedTerminal.status, "failed");
        assert.equal(continuedTerminal.failure?.message, "Bad Gateway");
        if (isInterveningUserTurn) {
          const continuedAssistant = continuedEvents
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.include(continuedAssistant, "502 Bad Gateway");
          assert.notInclude(continuedAssistant, "User reply");
        }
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

// regression: #39917 a runtime that replaced a dead agent loaded the session, lost the model list,
// and every later send failed on the rejected model.
describe("AntigravityAdapterV2 runtime restart", () => {
  const threadAfterAgentExit = (env: Record<string, string>) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const activations: Array<"load" | "resume"> = [];
      let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
      const instanceId = ProviderInstanceId.make("antigravity-restart-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          terminate = input.onTermination;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", ...env },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              loadSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("load")).pipe(
                  Effect.andThen(runtime.loadSession(sessionId, options)),
                ),
              resumeSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("resume")).pipe(
                  Effect.andThen(runtime.resumeSession(sessionId, options)),
                ),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-restart");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-restart"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const send = (ordinal: number) =>
        Effect.gen(function* () {
          yield* session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          const terminal = yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          return Option.map(terminal, (event) => event.status);
        });
      assert.deepEqual(yield* send(1), Option.some("completed"));
      yield* terminate!(
        new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
      );
      return { send, activations };
    });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ T3_ACP_LOAD_OMITS_CONFIG_OPTIONS: "1" });
      assert.deepEqual(yield* thread.send(2), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ T3_ACP_RESUMES_OMITTING_CONFIG_OPTIONS: "1" });
      const rejected = yield* Effect.flip(thread.send(2));
      assert.instanceOf(rejected, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.deepEqual(yield* thread.send(3), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume", "resume"]);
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
