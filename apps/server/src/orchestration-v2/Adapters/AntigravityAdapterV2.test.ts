import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import {
  AUTHENTICATION_FAILED_FAILURE_CODE,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { linkDirectory, symlinksSupported } from "@t3tools/shared/testing/symlinks";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
  ANTIGRAVITY_PROMPT_STALL_FAILURE_CODE,
  ANTIGRAVITY_PROMPT_STALL_TIMEOUT,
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
      }).pipe(Effect.provide(layerSession)),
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
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" ? error.failure?.code : undefined,
        requiresSignIn ? AUTHENTICATION_FAILED_FAILURE_CODE : undefined,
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
      const capabilities = yield* adapter.getCapabilities();
      assert.isTrue(capabilities.runtimePolicy.readOnlySandbox);
      assert.isFalse(capabilities.runtimePolicy.readOnlyGuestAnalysis);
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
      const linkedOutsideDir = path.join(workspace, "linked-outside");
      yield* linkDirectory(outside, linkedOutsideDir);
      const linkedOutsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(linkedOutsideDir, "secret.txt") },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(
        Exit.isFailure(linkedOutsideRead),
        "a read through an escaping directory link is denied",
      );
      const linkedInsideDir = path.join(workspace, "linked-src");
      yield* linkDirectory(path.dirname(insidePath), linkedInsideDir);
      const viaInsideDirLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(linkedInsideDir, "inside.ts") },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideDirLink.content, "inside");
      if (symlinksSupported) {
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
      }
    }).pipe(Effect.provide(layerSession), Effect.scoped),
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
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8"]) {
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
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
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
              yield* send({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "I'll render once the fetch finishes." },
              });
              yield* send(usage);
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
  const adapter =
    options === undefined
      ? yield* makeAntigravityAdapterV2(adapterOptions)
      : yield* makeAcpAdapterV2({
          instanceId,
          flavor: makeAntigravityAcpAdapterFlavor({
            ...adapterOptions,
            random: crypto,
            fileSystem: yield* FileSystem.FileSystem,
            path,
            host: yield* ProviderHost.ProviderHost,
          }),
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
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
  const startTurn = (ordinal: number, continuation: boolean, messageId?: MessageId) =>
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
        messageId: messageId ?? MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    command,
    usage,
    offers,
    scheduledFinalizes,
    send,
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
      yield* startTurn(2, true, offers[0]!.messageId);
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
      yield* startTurn(2, true, offers[0]!.messageId);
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
      yield* startTurn(2, true, offers[0]!.messageId);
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

  it.effect(
    "reports a session's pin once when it differs from the stored one: new, rekeyed and replaced sessions, not reworded ones",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-pin-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-pin-test");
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
                  T3_ACP_ANTIGRAVITY_SYSTEM_PROMPT_APPEND: "1",
                  T3_ACP_AGENT_VERSION: "1.4.5",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto)),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-pin-ws-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const threadId = ThreadId.make("thread-antigravity-pin");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        let turnOrdinal = 0;
        // Runs one turn and returns the pins it reported, as the ingestor would store them.
        const runTurn = Effect.fnUntraced(function* (
          session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
          providerThread: OrchestrationV2ProviderThread,
        ) {
          turnOrdinal += 1;
          const now = yield* DateTime.now;
          yield* session.startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-antigravity-pin"),
              title: "Antigravity pin",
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
            runId: RunId.make(`run-antigravity-pin-${turnOrdinal}`),
            runOrdinal: turnOrdinal,
            providerTurnOrdinal: turnOrdinal,
            attemptId: RunAttemptId.make(`attempt-antigravity-pin-${turnOrdinal}`),
            rootNodeId: NodeId.make(`node-antigravity-pin-${turnOrdinal}`),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message-antigravity-pin-${turnOrdinal}`),
              text: `turn ${turnOrdinal}`,
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          return Array.from(events).flatMap((event) =>
            event.type === "provider_thread.updated" && event.pinnedSystemInstructions !== undefined
              ? [event.pinnedSystemInstructions]
              : [],
          );
        });

        // A new thread has no stored pin, so its first turn stores the current binary's pin.
        const session1 = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-pin-1"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread1 = yield* session1.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(yield* runTurn(session1, providerThread1), [
          ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
        ]);
        assert.isNull(providerThread1.pinnedSystemInstructions ?? null);
        const storedThread1 = {
          ...providerThread1,
          pinnedSystemInstructions: ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
        };
        assert.deepEqual(yield* runTurn(session1, storedThread1), []);

        // A release that only changed wording keeps the key: the stored text is replayed verbatim
        // and nothing is stored again.
        const legacyPinned = {
          key: ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS.key,
          text: "<pull_request_linking>Old binary Antigravity wording</pull_request_linking>",
        };
        const session2 = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-pin-2"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: providerThread1.nativeThreadRef!.nativeId!,
          initialPinnedSystemInstructions: legacyPinned,
        });
        const resumedThread = yield* session2.resumeThread({
          providerThread: { ...storedThread1, pinnedSystemInstructions: legacyPinned },
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(resumedThread.pinnedSystemInstructions, legacyPinned);
        assert.deepEqual(yield* runTurn(session2, resumedThread), []);

        // A pin stored under another key (an epoch bump, say) is rebuilt on resume and stored.
        const staleKeyPinned = {
          key: "key-from-an-older-epoch",
          text: "<pull_request_linking>Before the epoch bump</pull_request_linking>",
        };
        const session3 = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-pin-3"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: providerThread1.nativeThreadRef!.nativeId!,
          initialPinnedSystemInstructions: staleKeyPinned,
        });
        const rekeyedThread = yield* session3.resumeThread({
          providerThread: { ...storedThread1, pinnedSystemInstructions: staleKeyPinned },
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(rekeyedThread.pinnedSystemInstructions, staleKeyPinned);
        assert.deepEqual(yield* runTurn(session3, rekeyedThread), [
          ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
        ]);

        // A replacement native session starts with the current prompt. It keeps the row's stored
        // pin, so an unchanged pin is not stored again and a stale one is.
        const replacedThread = yield* session3.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
          forceNewNativeThread: true,
          existingProviderThread: { ...storedThread1, nativeThreadRef: null },
        });
        assert.deepEqual(
          replacedThread.pinnedSystemInstructions,
          ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
        );
        assert.deepEqual(yield* runTurn(session3, replacedThread), []);
        const replacedStaleThread = yield* session3.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
          forceNewNativeThread: true,
          existingProviderThread: {
            ...storedThread1,
            nativeThreadRef: null,
            pinnedSystemInstructions: staleKeyPinned,
          },
        });
        assert.deepEqual(replacedStaleThread.pinnedSystemInstructions, staleKeyPinned);
        assert.deepEqual(yield* runTurn(session3, replacedStaleThread), [
          ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
        ]);

        const requests = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly method?: string;
                readonly params?: {
                  readonly _meta?: {
                    readonly antigravity?: {
                      readonly systemPrompt?: { readonly append?: string };
                    };
                  };
                };
              },
          );
        const appendOf = (request: (typeof requests)[number] | undefined) =>
          request?.params?._meta?.antigravity?.systemPrompt?.append;
        assert.deepEqual(
          requests.filter((request) => request.method === "session/new").map(appendOf),
          [
            PULL_REQUEST_LINKING_INSTRUCTIONS,
            PULL_REQUEST_LINKING_INSTRUCTIONS,
            PULL_REQUEST_LINKING_INSTRUCTIONS,
          ],
        );
        assert.deepEqual(
          requests
            .filter(
              (request) => request.method === "session/load" || request.method === "session/resume",
            )
            .map(appendOf),
          [legacyPinned.text, PULL_REQUEST_LINKING_INSTRUCTIONS],
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 stalled model requests", () => {
  it("keeps the default idle-progress stall limit well below the 55-minute backend 502 cutoff", () => {
    const minutes = Duration.toMillis(ANTIGRAVITY_PROMPT_STALL_TIMEOUT) / 60_000;
    assert.isAbove(minutes, 0);
    assert.isBelow(minutes, 55);
  });

  // CORTEX_STEP_TYPE_PLANNER_RESPONSE / CORTEX_STEP_STATUS_DONE rows as Antigravity writes them.
  const PLANNER_RESPONSE_STEP = 15;
  const STEP_DONE = 3;
  const protoVarint = (value: number) => {
    const bytes: Array<number> = [];
    while (value >= 0x80) {
      bytes.push((value & 0x7f) | 0x80);
      value = Math.floor(value / 0x80);
    }
    bytes.push(value);
    return Buffer.from(bytes);
  };
  const protoField = (field: number, body: Uint8Array) =>
    Buffer.concat([protoVarint(field * 8 + 2), protoVarint(body.length), body]);
  const plannerStep = (text: string, toolCall?: string) =>
    protoField(
      20,
      Buffer.concat([
        protoField(1, Buffer.from(text)),
        ...(toolCall === undefined
          ? []
          : [
              protoField(
                7,
                Buffer.concat([
                  protoField(1, Buffer.from("call-1")),
                  protoField(2, Buffer.from(toolCall)),
                ]),
              ),
            ]),
      ]),
    );

  // The session the mock agent opens; Antigravity names its log after it.
  const MOCK_SESSION_ID = "mock-session-1";

  const runFakeStallScenario = (scenario: {
    readonly id: string;
    readonly idleTimeout: Duration.Input;
    readonly retryOutcome: "stall" | "recover";
    /**
     * The first prompt streams text and records it in the session log, then never returns.
     * `answer` logs a finished reply and ignores cancel; `narration` logs a reply that still
     * calls a tool, the way the model narrates before acting.
     */
    readonly firstAttemptEnd?: "answer" | "narration";
    readonly openScheduleTool?: boolean;
    readonly followUpTurn?: boolean;
  }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: `t3-antigravity-stall-${scenario.id}-`,
      });
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let promptCalls = 0;
      let cancelCalls = 0;
      let activeCancelGate: Deferred.Deferred<void> | undefined;
      let runtimeCount = 0;
      let runtimesClosed = 0;
      let firstPromptInterrupted = false;
      let firstSend: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const profileDirectory =
        scenario.firstAttemptEnd === undefined
          ? undefined
          : yield* fileSystem.makeTempDirectoryScoped({
              prefix: `t3-antigravity-stall-profile-${scenario.id}-`,
            });
      const conversations =
        profileDirectory === undefined
          ? undefined
          : path.join(profileDirectory, "antigravity-acp", "conversations");
      if (conversations !== undefined) {
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
      }
      const logStep = (sessionId: string, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations!, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          database
            .prepare(
              "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
            )
            .run(PLANNER_RESPONSE_STEP, STEP_DONE, payload);
        } finally {
          database.close();
        }
      };
      const instanceId = ProviderInstanceId.make(`antigravity-stall-${scenario.id}`);
      const threadId = ThreadId.make(`thread-antigravity-stall-${scenario.id}`);

      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        promptIdleTimeout: scenario.idleTimeout,
        ...(profileDirectory === undefined ? {} : { profileDirectory }),
        makeRuntime: (input) =>
          Effect.sync(() => {
            runtimeCount += 1;
          }).pipe(
            Effect.andThen(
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
                Effect.tap(() =>
                  Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      runtimesClosed += 1;
                    }),
                  ),
                ),
                Effect.map((runtime): RuntimeService => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdate = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  cancel: Effect.gen(function* () {
                    cancelCalls += 1;
                    if (scenario.firstAttemptEnd === "answer") {
                      return yield* new EffectAcpErrors.AcpTransportError({
                        operation: "call-rpc",
                        method: "session/cancel",
                        detail:
                          "The ACP agent did not finish cancellation. Its process was stopped.",
                        cause: undefined,
                      });
                    }
                    if (activeCancelGate !== undefined) {
                      yield* Deferred.succeed(activeCancelGate, undefined).pipe(Effect.ignore);
                    }
                  }),
                  prompt: () =>
                    Effect.gen(function* () {
                      if (sessionUpdate === undefined) {
                        return yield* Effect.die("the adapter must handle session updates");
                      }
                      promptCalls += 1;
                      const attempt = promptCalls;
                      const send = sessionUpdate;
                      const emit = (update: EffectAcpSchema.SessionUpdate) =>
                        send(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );

                      if (attempt === 1) {
                        firstSend = send;
                        // Emit one completed tool call, then stall until cancelled (or a late 502).
                        yield* emit({
                          sessionUpdate: "tool_call",
                          toolCallId: "call-read-input",
                          title: "Running view_file",
                          kind: "read",
                          status: "in_progress",
                          rawInput: { absolute_path: path.join(workspace, "input.md") },
                        });
                        yield* emit({
                          sessionUpdate: "tool_call_update",
                          toolCallId: "call-read-input",
                          status: "completed",
                        });
                        if (scenario.openScheduleTool === true) {
                          yield* emit({
                            sessionUpdate: "tool_call",
                            toolCallId: "call-open-schedule",
                            title: "Run schedule",
                            kind: "other",
                            status: "in_progress",
                            rawInput: { CronExpression: "*/20 * * * *", Prompt: "watchdog" },
                          });
                        }
                        if (scenario.firstAttemptEnd !== undefined) {
                          const text =
                            scenario.firstAttemptEnd === "answer"
                              ? "Final answer before the stall."
                              : "I will edit the file next.";
                          yield* emit({
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text },
                          });
                          logStep(
                            MOCK_SESSION_ID,
                            plannerStep(
                              text,
                              scenario.firstAttemptEnd === "answer"
                                ? undefined
                                : "replace_file_content",
                            ),
                          );
                        }
                        if (scenario.firstAttemptEnd === "answer") {
                          return yield* Effect.never.pipe(
                            Effect.onInterrupt(() =>
                              Effect.sync(() => {
                                firstPromptInterrupted = true;
                              }),
                            ),
                          );
                        }
                      } else if (scenario.retryOutcome === "recover") {
                        yield* emit({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Recovered after stall retry." },
                        });
                        return {
                          stopReason: "end_turn" as const,
                          usage: { inputTokens: 200, outputTokens: 45, totalTokens: 245 },
                        };
                      }

                      const cancelGate = yield* Deferred.make<void>();
                      activeCancelGate = cancelGate;
                      yield* Deferred.await(cancelGate);
                      if (activeCancelGate === cancelGate) {
                        activeCancelGate = undefined;
                      }
                      return {
                        stopReason: "cancelled" as const,
                        usage:
                          attempt === 1
                            ? {
                                inputTokens: 120,
                                outputTokens: 15,
                                totalTokens: 135,
                                cachedReadTokens: 30,
                                thoughtTokens: 5,
                              }
                            : {
                                inputTokens: 40,
                                outputTokens: 10,
                                totalTokens: 50,
                              },
                      };
                    }),
                })),
              ),
            ),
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
        providerSessionId: ProviderSessionId.make(`provider-session-stall-${scenario.id}`),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const runTurn = (ordinal: number) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* session.startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make(`project-stall-${scenario.id}`),
              title: "Antigravity stall test",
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
            runId: RunId.make(`run-stall-${scenario.id}-${ordinal}`),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: RunAttemptId.make(`attempt-stall-${scenario.id}-${ordinal}`),
            rootNodeId: NodeId.make(`node-stall-${scenario.id}-${ordinal}`),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message-stall-${scenario.id}-${ordinal}`),
              text: "review the input file",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });
          return Array.from(
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
        });
      const events = yield* runTurn(1);
      const runtimesAfterFirstTurn = runtimeCount;
      const runtimesClosedAfterFirstTurn = runtimesClosed;
      // The first process reports more work after its turn ended.
      if (scenario.firstAttemptEnd === "answer" && firstSend !== undefined) {
        yield* firstSend(
          normalizeAntigravitySessionUpdate({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Late text after the stall." },
            },
          }),
        );
      }
      const followUpEvents = scenario.followUpTurn === true ? yield* runTurn(2) : [];
      return {
        events,
        followUpEvents,
        promptCalls,
        cancelCalls,
        runtimesAfterFirstTurn,
        runtimesClosedAfterFirstTurn,
        firstPromptInterrupted,
        runtimeCount,
      };
    }).pipe(Effect.provide(layerSession), Effect.scoped);

  it.live(
    "aborts after the idle limit, retries once within the same turn, and fails with a named stall reason and partial usage when the retry also stalls",
    () =>
      Effect.gen(function* () {
        const result = yield* runFakeStallScenario({
          id: "double-stall",
          idleTimeout: "120 millis",
          retryOutcome: "stall",
        });
        assert.equal(result.promptCalls, 2);
        assert.equal(result.cancelCalls, 2);

        const terminal = result.events.findLast((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        assert.equal(terminal?.type, "turn.terminal");
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.class, "transport_error");
          assert.equal(terminal.failure?.code, ANTIGRAVITY_PROMPT_STALL_FAILURE_CODE);
          assert.isTrue(terminal.failure?.retryable);
          assert.match(terminal.failure?.message ?? "", /stalled/i);
        }

        const finalTurnUpdate = result.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        assert.isDefined(finalTurnUpdate);
        if (finalTurnUpdate?.type === "provider_turn.updated") {
          assert.equal(finalTurnUpdate.providerTurn.status, "failed");
          assert.deepEqual(finalTurnUpdate.providerTurn.turnTokenUsage, {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 190,
            outputTokens: 25,
            cachedInputTokens: 30,
            reasoningTokens: 5,
          });
        }
      }),
  );

  it.live(
    "completes an answered turn whose prompt never returns and replaces the busy agent for the next turn",
    () =>
      Effect.gen(function* () {
        const result = yield* runFakeStallScenario({
          id: "stall-after-answer",
          idleTimeout: "120 millis",
          retryOutcome: "recover",
          firstAttemptEnd: "answer",
          followUpTurn: true,
        });
        assert.equal(result.promptCalls, 2);
        assert.equal(result.cancelCalls, 0);

        const terminal = result.events.findLast((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.status, "completed");
          assert.isNull(terminal.failure);
        }
        assert.include(JSON.stringify(result.events), "Final answer before the stall.");
        const finalTurnUpdate = result.events.findLast(
          (event) => event.type === "provider_turn.updated",
        );
        if (finalTurnUpdate?.type === "provider_turn.updated") {
          // The answered attempt never reported its usage.
          assert.notEqual(finalTurnUpdate.providerTurn.turnTokenUsage?.usageStatus, "complete");
        }

        // The busy process is stopped with the turn, not left until the thread's next use.
        assert.equal(result.runtimesAfterFirstTurn, 1);
        assert.equal(result.runtimesClosedAfterFirstTurn, 1);
        assert.isTrue(result.firstPromptInterrupted);
        assert.equal(result.runtimeCount, 2);
        assert.notInclude(JSON.stringify(result.followUpEvents), "Late text after the stall.");
        const followUpTerminal = result.followUpEvents.findLast(
          (event) => event.type === "turn.terminal",
        );
        assert.isDefined(followUpTerminal);
        if (followUpTerminal?.type === "turn.terminal") {
          assert.equal(followUpTerminal.status, "completed");
        }
        assert.include(JSON.stringify(result.followUpEvents), "Recovered after stall retry.");
      }),
  );

  it.live(
    "completes an answered turn immediately after retiring the runtime even when a Run schedule tool is still in_progress",
    () =>
      Effect.gen(function* () {
        const result = yield* runFakeStallScenario({
          id: "stall-after-answer-open-schedule",
          idleTimeout: "120 millis",
          retryOutcome: "recover",
          firstAttemptEnd: "answer",
          openScheduleTool: true,
          followUpTurn: true,
        });
        assert.equal(result.promptCalls, 2);
        assert.equal(result.cancelCalls, 0);

        const terminal = result.events.findLast((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.status, "completed");
          assert.isNull(terminal.failure);
        }
        const scheduleTerminal = result.events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call-open-schedule",
        );
        assert.equal(
          scheduleTerminal?.type === "turn_item.updated" ? scheduleTerminal.turnItem.status : null,
          "completed",
        );
        assert.equal(result.runtimesAfterFirstTurn, 1);
        assert.equal(result.runtimesClosedAfterFirstTurn, 1);
        assert.equal(result.runtimeCount, 2);
        const followUpTerminal = result.followUpEvents.findLast(
          (event) => event.type === "turn.terminal",
        );
        assert.equal(
          followUpTerminal?.type === "turn.terminal" ? followUpTerminal.status : null,
          "completed",
        );
      }),
  );

  it.live(
    "fails fast with AcpTransportError when prompt is called on a runtime retired after an answered stall",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const host = yield* ProviderHost.ProviderHost;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-retired-prompt-",
        });
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        let sessionUpdate:
          | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
          | undefined;
        let innerPromptCalls = 0;
        const retiredFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-retired-prompt"),
          selfInvocation: yield* resolveSelfInvocation(),
          promptIdleTimeout: "80 millis",
          profileDirectory,
          random,
          fileSystem,
          path,
          host,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: () =>
            Effect.succeed({
              start: () =>
                Effect.succeed({
                  sessionId: MOCK_SESSION_ID,
                  initializeResult: { protocolVersion: 1 },
                }),
              loadSession: () => Effect.die("unused"),
              resumeSession: () => Effect.die("unused"),
              forkSession: () => Effect.die("unused"),
              cancel: Effect.die("cancel must not be called for answered stall"),
              setMode: () => Effect.void,
              setModel: () => Effect.void,
              setConfigOption: () => Effect.void,
              handleRequestPermission: () => Effect.void,
              handleElicitation: () => Effect.void,
              handleMcpConnect: () => Effect.void,
              handleMcpMessage: () => Effect.void,
              handleMcpDisconnect: () => Effect.void,
              handleReadTextFile: () => Effect.void,
              handleWriteTextFile: () => Effect.void,
              handleSessionUpdate: (
                handler: Parameters<
                  AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
                >[0],
              ) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }),
              prompt: () =>
                Effect.gen(function* () {
                  innerPromptCalls += 1;
                  const database = new NodeSqlite.DatabaseSync(
                    path.join(conversations, `${MOCK_SESSION_ID}.db`),
                  );
                  try {
                    database.exec(
                      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
                    );
                    database
                      .prepare(
                        "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
                      )
                      .run(
                        PLANNER_RESPONSE_STEP,
                        STEP_DONE,
                        plannerStep("Final answer before retire."),
                      );
                  } finally {
                    database.close();
                  }
                  if (sessionUpdate !== undefined) {
                    yield* sessionUpdate(
                      normalizeAntigravitySessionUpdate({
                        sessionId: MOCK_SESSION_ID,
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Final answer before retire." },
                        },
                      }),
                    );
                  }
                  return yield* Effect.never;
                }),
            } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"]),
        });
        const runtime = yield* retiredFlavor.makeRuntime({
          cwd: profileDirectory,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: profileDirectory,
          }),
          mcpServers: [],
          clientCapabilities: {},
          clientInfo: { name: "t3-test", version: "0.0.0" },
          protocolLogging: {},
          onTermination: () => Effect.void,
          mcpCallActivity: Effect.succeed({ open: false, quietForMs: undefined }),
        });
        yield* runtime.handleSessionUpdate(() => Effect.void);
        yield* runtime.start();
        const first = yield* runtime.prompt({
          prompt: [{ type: "text", text: "first prompt" }],
        });
        assert.equal(first.stopReason, "end_turn");
        assert.equal(innerPromptCalls, 1);

        const secondExit = yield* runtime
          .prompt({ prompt: [{ type: "text", text: "late steer prompt" }] })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(secondExit));
        if (Exit.isFailure(secondExit)) {
          const failure = secondExit.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error)[0];
          assert.equal(failure?._tag, "AcpTransportError");
          if (failure?._tag === "AcpTransportError") {
            assert.match(failure.detail ?? "", /retired/i);
          }
        }
        assert.equal(innerPromptCalls, 1);
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.live("still aborts and retries a stall after text that announced a tool call", () =>
    Effect.gen(function* () {
      const result = yield* runFakeStallScenario({
        id: "stall-after-narration",
        idleTimeout: "120 millis",
        retryOutcome: "recover",
        firstAttemptEnd: "narration",
      });
      assert.equal(result.promptCalls, 2);
      assert.equal(result.cancelCalls, 1);
      assert.equal(result.runtimeCount, 1);
      assert.equal(result.runtimesClosedAfterFirstTurn, 0);
      const terminal = result.events.findLast((event) => event.type === "turn.terminal");
      assert.isDefined(terminal);
      if (terminal?.type === "turn.terminal") {
        assert.equal(terminal.status, "completed");
      }
      assert.include(JSON.stringify(result.events), "Recovered after stall retry.");
    }),
  );

  it.live("completes the same turn with combined usage when the in-turn stall retry succeeds", () =>
    Effect.gen(function* () {
      const result = yield* runFakeStallScenario({
        id: "retry-recovers",
        idleTimeout: "120 millis",
        retryOutcome: "recover",
      });
      assert.equal(result.promptCalls, 2);
      assert.equal(result.cancelCalls, 1);

      const terminal = result.events.findLast((event) => event.type === "turn.terminal");
      assert.isDefined(terminal);
      if (terminal?.type === "turn.terminal") {
        assert.equal(terminal.status, "completed");
        assert.isNull(terminal.failure);
      }

      const finalTurnUpdate = result.events.findLast(
        (event) => event.type === "provider_turn.updated",
      );
      assert.isDefined(finalTurnUpdate);
      if (finalTurnUpdate?.type === "provider_turn.updated") {
        assert.equal(finalTurnUpdate.providerTurn.status, "completed");
        assert.deepEqual(finalTurnUpdate.providerTurn.turnTokenUsage, {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 350,
          outputTokens: 60,
          cachedInputTokens: 30,
          reasoningTokens: 5,
        });
      }
    }),
  );

  it.effect("resets the idle timer whenever stream updates keep arriving", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-stall-progress-",
      });
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let promptCalls = 0;
      let cancelCalls = 0;
      const chunks = ["step 1 ", "step 2 ", "step 3 ", "done"] as const;
      const releaseGates = yield* Effect.forEach(chunks, () => Deferred.make<void>());
      const sentGates = yield* Effect.forEach(chunks, () => Deferred.make<void>());
      const promptStarted = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-stall-progress");
      const threadId = ThreadId.make("thread-antigravity-stall-progress");

      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        promptIdleTimeout: "160 millis",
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
              cancel: Effect.sync(() => {
                cancelCalls += 1;
              }),
              prompt: () =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  yield* Deferred.succeed(promptStarted, undefined).pipe(Effect.ignore);
                  const send = sessionUpdate!;
                  for (let i = 0; i < chunks.length; i += 1) {
                    yield* Deferred.await(releaseGates[i]!);
                    yield* send(
                      normalizeAntigravitySessionUpdate({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: chunks[i]! },
                        },
                      }),
                    );
                    yield* Deferred.succeed(sentGates[i]!, undefined).pipe(Effect.ignore);
                  }
                  return {
                    stopReason: "end_turn" as const,
                    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
                  };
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
        providerSessionId: ProviderSessionId.make("provider-session-stall-progress"),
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
          projectId: ProjectId.make("project-stall-progress"),
          title: "Antigravity progress test",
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
        runId: RunId.make("run-stall-progress"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-stall-progress"),
        rootNodeId: NodeId.make("node-stall-progress"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-stall-progress"),
          text: "stream updates",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const eventsFiber = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(promptStarted);
      // Total simulated time = 4 * 100ms = 400ms > 160ms idle limit, proving each update resets the watchdog.
      for (let i = 0; i < chunks.length; i += 1) {
        yield* TestClock.adjust("100 millis");
        yield* Deferred.succeed(releaseGates[i]!, undefined);
        yield* Deferred.await(sentGates[i]!);
      }
      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(promptCalls, 1);
      assert.equal(cancelCalls, 0);
      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.isDefined(terminal);
      if (terminal?.type === "turn.terminal") {
        assert.equal(terminal.status, "completed");
        assert.isNull(terminal.failure);
      }
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  // Antigravity's native `schedule` tool: a GENERIC step left RUNNING until its timer fires.
  const SCHEDULE_STEP = 132;
  const STEP_RUNNING = 6;
  const protoVarintField = (field: number, value: number) =>
    Buffer.concat([protoVarint(field * 8), protoVarint(value)]);
  const scheduleStep = (createdAtMs: number, args: number | Record<string, unknown>) =>
    protoField(
      5,
      Buffer.concat([
        protoField(
          1,
          Buffer.concat([
            protoVarintField(1, Math.floor(createdAtMs / 1_000)),
            protoVarintField(2, (createdAtMs % 1_000) * 1_000_000),
          ]),
        ),
        protoField(
          4,
          Buffer.concat([
            protoField(1, Buffer.from("call-schedule")),
            protoField(2, Buffer.from("schedule")),
            protoField(
              3,
              Buffer.from(
                JSON.stringify(
                  typeof args === "number"
                    ? { DurationSeconds: args, Prompt: "check the build" }
                    : args,
                ),
              ),
            ),
          ]),
        ),
      ]),
    );
  const WAITING_ON_TIMER_LOG = "orchestration-v2.antigravity-prompt-waiting-on-timer";

  /**
   * The prompt streams one chunk, logs a pending 15-minute `schedule` step and the finished
   * reply that follows it in real logs, and then sends nothing until `fireTimer` is completed.
   * `milestone` completes when the watchdog reports the wait or when anything cancels the
   * prompt; `waits` lists the waits it reported.
   */
  const runScheduledTimerScenario = (
    id: string,
    drive: (context: {
      readonly milestone: Deferred.Deferred<void>;
      readonly fireTimer: Deferred.Deferred<void>;
      readonly cancelled: Deferred.Deferred<void>;
      readonly counts: () => { readonly promptCalls: number; readonly cancelCalls: number };
      readonly waits: ReadonlyArray<unknown>;
    }) => Effect.Effect<void>,
  ) => {
    const milestone = Deferred.makeUnsafe<void>();
    const waits: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      const [name, fields] = Array.isArray(message) ? message : [message];
      if (name !== WAITING_ON_TIMER_LOG) return;
      waits.push((fields as { readonly remainingMs?: unknown } | undefined)?.remainingMs);
      Deferred.doneUnsafe(milestone, Effect.void);
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-30T13:38:12.500Z"));
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: `t3-antigravity-timer-${id}-`,
      });
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: `t3-antigravity-timer-profile-${id}-`,
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const logStep = (type: number, status: number, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(
          path.join(conversations, `${MOCK_SESSION_ID}.db`),
        );
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          database
            .prepare(
              "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
            )
            .run(type, status, payload);
        } finally {
          database.close();
        }
      };
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let promptCalls = 0;
      let cancelCalls = 0;
      const scheduled = yield* Deferred.make<void>();
      const fireTimer = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make(`antigravity-timer-${id}`);
      const threadId = ThreadId.make(`thread-antigravity-timer-${id}`);
      const sendText = (text: string) =>
        sessionUpdate!(
          normalizeAntigravitySessionUpdate({
            sessionId: MOCK_SESSION_ID,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          }),
        );

      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        promptIdleTimeout: ANTIGRAVITY_PROMPT_STALL_TIMEOUT,
        profileDirectory,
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
              cancel: Effect.sync(() => {
                cancelCalls += 1;
                Deferred.doneUnsafe(cancelled, Effect.void);
                Deferred.doneUnsafe(milestone, Effect.void);
              }),
              prompt: () =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  if (promptCalls > 1) {
                    yield* sendText("retried");
                    return { stopReason: "end_turn" as const };
                  }
                  yield* sendText("Timer set; waiting for it.");
                  const now = yield* Clock.currentTimeMillis;
                  logStep(SCHEDULE_STEP, STEP_RUNNING, scheduleStep(now, 15 * 60));
                  logStep(
                    PLANNER_RESPONSE_STEP,
                    STEP_DONE,
                    plannerStep("I'll check the build again in 15 minutes."),
                  );
                  yield* Deferred.succeed(scheduled, undefined);
                  const woke = yield* Effect.raceFirst(
                    Deferred.await(fireTimer).pipe(Effect.as("fired" as const)),
                    Deferred.await(cancelled).pipe(Effect.as("cancelled" as const)),
                  );
                  if (woke === "cancelled") return { stopReason: "cancelled" as const };
                  yield* sendText("TIMER-FIRED");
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
        providerSessionId: ProviderSessionId.make(`provider-session-timer-${id}`),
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
          projectId: ProjectId.make(`project-timer-${id}`),
          title: "Antigravity timer test",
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
        runId: RunId.make(`run-timer-${id}`),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make(`attempt-timer-${id}`),
        rootNodeId: NodeId.make(`node-timer-${id}`),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message-timer-${id}`),
          text: "check the build again in 15 minutes",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const eventsFiber = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(scheduled);
      yield* drive({
        milestone,
        fireTimer,
        cancelled,
        counts: () => ({ promptCalls, cancelCalls }),
        waits,
      });
      const events = Array.from(yield* Fiber.join(eventsFiber));
      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.isDefined(terminal);
      if (terminal?.type === "turn.terminal") {
        assert.equal(terminal.status, "completed");
        assert.isNull(terminal.failure);
      }
      return { promptCalls, cancelCalls };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerSession, Logger.layer([logger], { mergeWithExisting: false })),
      ),
      Effect.scoped,
    );
  };

  it.effect("does not count a pending native schedule timer as a stalled prompt", () =>
    runScheduledTimerScenario("pending", ({ milestone, fireTimer, counts, waits }) =>
      Effect.gen(function* () {
        // At the 10-minute idle limit, inside the 15-minute timer: wait out its last 5
        // minutes plus one more idle limit.
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(milestone);
        assert.equal(counts().cancelCalls, 0);
        assert.deepEqual(waits, [15 * 60_000]);
        yield* TestClock.adjust("5 minutes");
        yield* Deferred.succeed(fireTimer, undefined);
      }),
    ).pipe(Effect.map((counts) => assert.deepEqual(counts, { promptCalls: 1, cancelCalls: 0 }))),
  );

  it.effect("still stalls a prompt that stays silent past its timer plus the idle limit", () =>
    runScheduledTimerScenario("expired", ({ milestone, cancelled, counts, waits }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(milestone);
        assert.equal(counts().cancelCalls, 0);
        assert.deepEqual(waits, [15 * 60_000]);
        // The 15-minute timer plus the 10-minute idle limit ends 25 minutes in.
        yield* TestClock.adjust("14 minutes");
        assert.equal(counts().cancelCalls, 0);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(cancelled);
      }),
    ).pipe(
      // A timer that never fired is a stall even after a finished reply, so the prompt is
      // retried, and the retry, told to continue, finishes the turn.
      Effect.map((counts) => assert.deepEqual(counts, { promptCalls: 2, cancelCalls: 1 })),
    ),
  );

  const localNov30Ms = (hour: number, minute: number, second = 0) => {
    const pad = (value: number) => String(value).padStart(2, "0");
    return DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe(`2026-11-30T${pad(hour)}:${pad(minute)}:${pad(second)}`, {
        timeZone: DateTime.zoneMakeLocal(),
        adjustForTimeZone: true,
      }),
    );
  };

  const runCronOrToolStallScenario = (
    id: string,
    options: {
      readonly startTimeMs: number;
      readonly useProfile?: boolean;
      readonly runAttempt: (context: {
        readonly sendUpdate: (
          update: EffectAcpSchema.SessionNotification["update"],
        ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
        readonly sendText: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
        readonly logStep: (type: number, status: number, payload: Uint8Array) => void;
        readonly cancelled: Deferred.Deferred<void>;
        readonly ready: Deferred.Deferred<void>;
      }) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    },
    drive: (context: {
      readonly milestone: () => Deferred.Deferred<void>;
      readonly resetMilestone: () => void;
      readonly cancelled: Deferred.Deferred<void>;
      readonly counts: () => { readonly promptCalls: number; readonly cancelCalls: number };
      readonly waits: ReadonlyArray<unknown>;
      /** Runs `call` as a T3 MCP call of the turn's thread, as the HTTP MCP server does. */
      readonly trackMcpCall: <A>(call: Effect.Effect<A>) => Effect.Effect<A>;
    }) => Effect.Effect<void>,
  ) => {
    let currentMilestone = Deferred.makeUnsafe<void>();
    const waits: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      const [name, fields] = Array.isArray(message) ? message : [message];
      if (name !== WAITING_ON_TIMER_LOG) return;
      waits.push((fields as { readonly remainingMs?: unknown } | undefined)?.remainingMs);
      Deferred.doneUnsafe(currentMilestone, Effect.void);
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(options.startTimeMs);
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: `t3-antigravity-cron-${id}-`,
      });
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: `t3-antigravity-cron-profile-${id}-`,
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const logStep = (type: number, status: number, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(
          path.join(conversations, `${MOCK_SESSION_ID}.db`),
        );
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          database
            .prepare(
              "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
            )
            .run(type, status, payload);
        } finally {
          database.close();
        }
      };
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let promptCalls = 0;
      let cancelCalls = 0;
      const ready = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make(`antigravity-cron-${id}`);
      const threadId = ThreadId.make(`thread-antigravity-cron-${id}`);
      const sendUpdate = (update: EffectAcpSchema.SessionNotification["update"]) =>
        sessionUpdate!(normalizeAntigravitySessionUpdate({ sessionId: MOCK_SESSION_ID, update }));
      const sendText = (text: string) =>
        sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        promptIdleTimeout: ANTIGRAVITY_PROMPT_STALL_TIMEOUT,
        ...(options.useProfile === false ? {} : { profileDirectory }),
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
              cancel: Effect.sync(() => {
                cancelCalls += 1;
                Deferred.doneUnsafe(cancelled, Effect.void);
                Deferred.doneUnsafe(currentMilestone, Effect.void);
              }),
              prompt: () =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  if (promptCalls > 1) {
                    yield* sendText("retried");
                    return { stopReason: "end_turn" as const };
                  }
                  return yield* options.runAttempt({
                    sendUpdate,
                    sendText,
                    logStep,
                    cancelled,
                    ready,
                  });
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
        providerSessionId: ProviderSessionId.make(`provider-session-cron-${id}`),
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
          projectId: ProjectId.make(`project-cron-${id}`),
          title: "Antigravity cron and tool stall test",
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
        runId: RunId.make(`run-cron-${id}`),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make(`attempt-cron-${id}`),
        rootNodeId: NodeId.make(`node-cron-${id}`),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message-cron-${id}`),
          text: "monitor delivery",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const eventsFiber = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Deferred.await(ready);
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* drive({
        milestone: () => currentMilestone,
        resetMilestone: () => {
          currentMilestone = Deferred.makeUnsafe<void>();
        },
        cancelled,
        counts: () => ({ promptCalls, cancelCalls }),
        waits,
        trackMcpCall: (call) => mcpSessions.trackActiveCall(threadId, Duration.hours(1), call),
      });
      const events = Array.from(yield* Fiber.join(eventsFiber));
      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.isDefined(terminal);
      if (terminal?.type === "turn.terminal") {
        assert.equal(terminal.status, "completed");
        assert.isNull(terminal.failure);
      }
      return { promptCalls, cancelCalls, waits };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerSession, Logger.layer([logger], { mergeWithExisting: false })),
      ),
      Effect.scoped,
    );
  };

  it.effect(
    "waits past 10 minutes across recurring CronExpression ticks without firing model_request_stalled",
    () =>
      Effect.gen(function* () {
        const tick1 = yield* Deferred.make<void>();
        const tick1Ack = yield* Deferred.make<void>();
        const tick2 = yield* Deferred.make<void>();
        const startMs = localNov30Ms(13, 21, 0);
        const cronArgs = {
          CronExpression: "*/20 * * * *",
          MaxIterations: 24,
          Prompt: "check workers",
        };
        const result = yield* runCronOrToolStallScenario(
          "recurring",
          {
            startTimeMs: startMs,
            runAttempt: ({ sendUpdate, sendText, logStep, cancelled, ready }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "call_cron_1",
                  kind: "other",
                  title: "Run schedule",
                  status: "in_progress",
                  rawInput: cronArgs,
                });
                // Untitled follow-up update must still be recognized as schedule, not unbounded.
                yield* sendUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_cron_1",
                  status: "in_progress",
                });
                yield* sendText("Armed */20 cron; waiting.");
                const now = yield* Clock.currentTimeMillis;
                logStep(SCHEDULE_STEP, STEP_RUNNING, scheduleStep(now, cronArgs));
                logStep(
                  PLANNER_RESPONSE_STEP,
                  STEP_DONE,
                  plannerStep("Monitoring every 20 minutes."),
                );
                yield* Deferred.succeed(ready, undefined);
                const first = yield* Effect.raceFirst(
                  Deferred.await(tick1).pipe(Effect.as("tick" as const)),
                  Deferred.await(cancelled).pipe(Effect.as("cancelled" as const)),
                );
                if (first === "cancelled") return { stopReason: "cancelled" as const };
                yield* sendText("Tick 1: workers still running.");
                yield* Deferred.succeed(tick1Ack, undefined);
                const second = yield* Effect.raceFirst(
                  Deferred.await(tick2).pipe(Effect.as("tick" as const)),
                  Deferred.await(cancelled).pipe(Effect.as("cancelled" as const)),
                );
                if (second === "cancelled") return { stopReason: "cancelled" as const };
                yield* sendUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_cron_1",
                  status: "completed",
                });
                yield* sendText("Tick 2: all done.");
                return { stopReason: "end_turn" as const };
              }),
          },
          ({ milestone, resetMilestone, counts, waits }) =>
            Effect.gen(function* () {
              // At 13:31 (10m silence), deadline is 13:42 (13:40 + 2m jitter) -> remaining 21m.
              yield* TestClock.adjust("10 minutes");
              yield* Deferred.await(milestone());
              assert.equal(counts().cancelCalls, 0);
              assert.deepEqual(waits, [21 * 60_000]);

              // Tick 1 fires at 13:40 and emits progress, advancing the recurring anchor.
              resetMilestone();
              yield* TestClock.adjust("9 minutes");
              yield* Deferred.succeed(tick1, undefined);
              yield* Deferred.await(tick1Ack);

              // At 13:50 (10m after tick 1), next deadline is 14:02 (14:00 + 2m) -> remaining 22m.
              yield* TestClock.adjust("10 minutes");
              yield* Deferred.await(milestone());
              assert.equal(counts().cancelCalls, 0);
              assert.deepEqual(waits, [21 * 60_000, 22 * 60_000]);

              // Tick 2 fires at 14:00 and finishes the turn.
              yield* TestClock.adjust("10 minutes");
              yield* Deferred.succeed(tick2, undefined);
            }),
        );
        assert.deepEqual(
          { promptCalls: result.promptCalls, cancelCalls: result.cancelCalls },
          { promptCalls: 1, cancelCalls: 0 },
        );
      }),
  );

  it.effect(
    "still stalls when a CronExpression fails to fire past its deadline plus idle limit even with Run schedule in_progress",
    () =>
      Effect.gen(function* () {
        const startMs = localNov30Ms(13, 21, 0);
        const cronArgs = {
          CronExpression: "*/20 * * * *",
          MaxIterations: 24,
          Prompt: "check workers",
        };
        const result = yield* runCronOrToolStallScenario(
          "unfired",
          {
            startTimeMs: startMs,
            runAttempt: ({ sendUpdate, sendText, logStep, cancelled, ready }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "call_cron_unfired",
                  kind: "other",
                  title: "Run schedule",
                  status: "in_progress",
                  rawInput: cronArgs,
                });
                yield* sendUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_cron_unfired",
                  status: "in_progress",
                });
                yield* sendText("Armed */20 cron; waiting.");
                const now = yield* Clock.currentTimeMillis;
                logStep(SCHEDULE_STEP, STEP_RUNNING, scheduleStep(now, cronArgs));
                logStep(
                  PLANNER_RESPONSE_STEP,
                  STEP_DONE,
                  plannerStep("Monitoring every 20 minutes."),
                );
                yield* Deferred.succeed(ready, undefined);
                yield* Deferred.await(cancelled);
                yield* sendUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_cron_unfired",
                  status: "failed",
                });
                return { stopReason: "cancelled" as const };
              }),
          },
          ({ milestone, cancelled, counts, waits }) =>
            Effect.gen(function* () {
              // At 13:31 (10m silence), deadline is 13:42 -> waits 21m (until 13:52).
              yield* TestClock.adjust("10 minutes");
              yield* Deferred.await(milestone());
              assert.equal(counts().cancelCalls, 0);
              assert.deepEqual(waits, [21 * 60_000]);
              yield* TestClock.adjust("20 minutes");
              assert.equal(counts().cancelCalls, 0);
              yield* TestClock.adjust("1 minute");
              yield* Deferred.await(cancelled);
            }),
        );
        assert.deepEqual(
          { promptCalls: result.promptCalls, cancelCalls: result.cancelCalls },
          { promptCalls: 2, cancelCalls: 1 },
        );
      }),
  );

  it.effect(
    "pauses the idle stall watchdog while a non-schedule foreground tool call is active, and resumes stalling once it completes",
    () =>
      Effect.gen(function* () {
        const startMs = localNov30Ms(13, 0, 0);
        const finishTool = yield* Deferred.make<void>();
        const toolFinished = yield* Deferred.make<void>();
        const completedRun = yield* runCronOrToolStallScenario(
          "long-tool-ok",
          {
            startTimeMs: startMs,
            useProfile: false,
            runAttempt: ({ sendUpdate, sendText, cancelled, ready }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "call_thread_wait",
                  kind: "other",
                  title: "Run mcp_t3-code_t3_thread_wait",
                  status: "in_progress",
                  rawInput: { threadId: "child-1" },
                });
                yield* Deferred.succeed(ready, undefined);
                const woke = yield* Effect.raceFirst(
                  Deferred.await(finishTool).pipe(Effect.as("done" as const)),
                  Deferred.await(cancelled).pipe(Effect.as("cancelled" as const)),
                );
                if (woke === "cancelled") return { stopReason: "cancelled" as const };
                yield* sendUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_thread_wait",
                  status: "completed",
                });
                yield* sendText("Child thread completed.");
                return { stopReason: "end_turn" as const };
              }),
          },
          ({ counts }) =>
            Effect.gen(function* () {
              // 15 minutes of ACP silence while t3_thread_wait runs must not stall.
              yield* TestClock.adjust("15 minutes");
              assert.equal(counts().cancelCalls, 0);
              yield* Deferred.succeed(finishTool, undefined);
            }),
        );
        assert.deepEqual(
          { promptCalls: completedRun.promptCalls, cancelCalls: completedRun.cancelCalls },
          { promptCalls: 1, cancelCalls: 0 },
        );

        // Once the foreground tool completes, silence for 10 minutes must stall again.
        const releaseTool = yield* Deferred.make<void>();
        const stalledAfterTool = yield* runCronOrToolStallScenario(
          "long-tool-then-stall",
          {
            startTimeMs: startMs,
            useProfile: false,
            runAttempt: ({ sendUpdate, cancelled, ready }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "call_long_cmd",
                  kind: "execute",
                  title: "vp test run",
                  status: "in_progress",
                  rawInput: { CommandLine: "vp test run" },
                });
                yield* Deferred.succeed(ready, undefined);
                const woke = yield* Effect.raceFirst(
                  Deferred.await(releaseTool).pipe(Effect.as("release" as const)),
                  Deferred.await(cancelled).pipe(Effect.as("cancelled" as const)),
                );
                if (woke === "cancelled") return { stopReason: "cancelled" as const };
                yield* sendUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_long_cmd",
                  status: "completed",
                });
                yield* Deferred.succeed(toolFinished, undefined);
                yield* Deferred.await(cancelled);
                return { stopReason: "cancelled" as const };
              }),
          },
          ({ cancelled, counts }) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("14 minutes");
              assert.equal(counts().cancelCalls, 0);
              yield* Deferred.succeed(releaseTool, undefined);
              yield* Deferred.await(toolFinished);
              yield* TestClock.adjust("9 minutes");
              assert.equal(counts().cancelCalls, 0);
              yield* TestClock.adjust("1 minute");
              yield* Deferred.await(cancelled);
            }),
        );
        assert.deepEqual(
          { promptCalls: stalledAfterTool.promptCalls, cancelCalls: stalledAfterTool.cancelCalls },
          { promptCalls: 2, cancelCalls: 1 },
        );
      }),
  );

  it.effect(
    "holds both stall watchdogs while a T3 MCP call runs without an ACP tool call, and stalls one idle timeout after it ends",
    () =>
      Effect.gen(function* () {
        const result = yield* runCronOrToolStallScenario(
          "mcp-call",
          {
            startTimeMs: localNov30Ms(13, 0, 0),
            useProfile: false,
            runAttempt: ({ cancelled, ready }) =>
              Effect.gen(function* () {
                // Antigravity reports nothing while the agent waits on request_secret over HTTP MCP.
                yield* Deferred.succeed(ready, undefined);
                yield* Deferred.await(cancelled);
                return { stopReason: "cancelled" as const };
              }),
          },
          ({ cancelled, counts, trackMcpCall }) =>
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>();
              const answered = yield* Deferred.make<void>();
              const call = yield* trackMcpCall(
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answered))),
              ).pipe(Effect.forkChild);
              yield* Deferred.await(started);
              // Past both Antigravity's 10-minute stall and the 15-minute inactivity limit.
              yield* TestClock.adjust("16 minutes");
              assert.equal(counts().cancelCalls, 0);

              yield* Deferred.succeed(answered, undefined);
              yield* Fiber.join(call);
              yield* TestClock.adjust("9 minutes");
              assert.equal(counts().cancelCalls, 0);
              yield* TestClock.adjust("1 minute");
              yield* Deferred.await(cancelled);
            }),
        );
        assert.deepEqual(
          { promptCalls: result.promptCalls, cancelCalls: result.cancelCalls },
          { promptCalls: 2, cancelCalls: 1 },
        );
      }),
  );

  it.effect(
    "control: still aborts a genuinely stalled model request at 10 minutes with no timer or active foreground tool",
    () =>
      Effect.gen(function* () {
        const startMs = localNov30Ms(13, 0, 0);
        const result = yield* runCronOrToolStallScenario(
          "control-stall",
          {
            startTimeMs: startMs,
            useProfile: false,
            runAttempt: ({ sendUpdate, sendText, cancelled, ready }) =>
              Effect.gen(function* () {
                // A daemon command does not block the prompt and must not disable stall detection.
                yield* sendUpdate({
                  sessionUpdate: "tool_call",
                  toolCallId: "call_daemon",
                  kind: "execute",
                  title: "vp run dev",
                  status: "in_progress",
                  rawInput: { CommandLine: "vp run dev", IsDaemon: true },
                });
                yield* sendText("Dev server started; thinking...");
                yield* Deferred.succeed(ready, undefined);
                yield* Deferred.await(cancelled);
                return { stopReason: "cancelled" as const };
              }),
          },
          ({ cancelled, counts }) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("9 minutes");
              assert.equal(counts().cancelCalls, 0);
              yield* TestClock.adjust("1 minute");
              yield* Deferred.await(cancelled);
            }),
        );
        assert.deepEqual(
          { promptCalls: result.promptCalls, cancelCalls: result.cancelCalls },
          { promptCalls: 2, cancelCalls: 1 },
        );
      }),
  );

  it.effect(
    "does not let an untitled daemon update from an earlier turn or a refused client_view_file disable stall detection",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(localNov30Ms(13, 0, 0));
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-nonblocking-persist-",
        });
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
        let promptCalls = 0;
        let cancelCalls = 0;
        const turn2Ready = yield* Deferred.make<void>();
        const turn2Cancelled = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-nonblocking-persist");
        const threadId = ThreadId.make("thread-antigravity-nonblocking-persist");
        const sendUpdate = (update: EffectAcpSchema.SessionNotification["update"]) =>
          sessionUpdate!(normalizeAntigravitySessionUpdate({ sessionId: MOCK_SESSION_ID, update }));

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          promptIdleTimeout: ANTIGRAVITY_PROMPT_STALL_TIMEOUT,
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
                cancel: Effect.sync(() => {
                  cancelCalls += 1;
                  Deferred.doneUnsafe(turn2Cancelled, Effect.void);
                }),
                prompt: () =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptCalls === 1) {
                      // Turn 1 starts a daemon command that stays open across turns.
                      yield* sendUpdate({
                        sessionUpdate: "tool_call",
                        toolCallId: "call_daemon_persist",
                        kind: "execute",
                        title: "vp run dev",
                        status: "in_progress",
                        rawInput: { CommandLine: "vp run dev", IsDaemon: true },
                      });
                      yield* sendUpdate({
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Daemon running." },
                      });
                      return { stopReason: "end_turn" as const };
                    }
                    if (promptCalls === 2) {
                      // Turn 2 receives an untitled update for Turn 1's daemon plus both normal-order
                      // and early-order refused client_view_file reads, then stalls silently.
                      yield* sendUpdate({
                        sessionUpdate: "tool_call_update",
                        toolCallId: "call_daemon_persist",
                        status: "in_progress",
                      });
                      const missingNormal = path.join(workspace, "missing-normal.txt");
                      const missingEarly = path.join(workspace, "missing-early.txt");
                      yield* sendUpdate({
                        sessionUpdate: "tool_call",
                        toolCallId: "call_read_refused_normal",
                        kind: "read",
                        title: "Running client_view_file",
                        status: "in_progress",
                        locations: [{ path: missingNormal }],
                      });
                      yield* readTextFile!(
                        { sessionId: MOCK_SESSION_ID, path: missingNormal },
                        { requestId: "req-normal", method: "fs/read_text_file" },
                      ).pipe(Effect.exit);
                      yield* readTextFile!(
                        { sessionId: MOCK_SESSION_ID, path: missingEarly },
                        { requestId: "req-early", method: "fs/read_text_file" },
                      ).pipe(Effect.exit);
                      yield* sendUpdate({
                        sessionUpdate: "tool_call",
                        toolCallId: "call_read_refused_early",
                        kind: "read",
                        title: "Running client_view_file",
                        status: "in_progress",
                        locations: [{ path: missingEarly }],
                      });
                      yield* Deferred.succeed(turn2Ready, undefined);
                      yield* Deferred.await(turn2Cancelled);
                      return { stopReason: "cancelled" as const };
                    }
                    yield* sendUpdate({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Recovered after stall." },
                    });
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
          providerSessionId: ProviderSessionId.make("provider-session-nonblocking-persist"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const startTurn = (ordinal: number, text: string) =>
          session.startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-nonblocking-persist"),
              title: "Nonblocking persistence test",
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
            runId: RunId.make(`run-nonblocking-persist-${ordinal}`),
            runOrdinal: ordinal,
            providerTurnOrdinal: ordinal,
            attemptId: RunAttemptId.make(`attempt-nonblocking-persist-${ordinal}`),
            rootNodeId: NodeId.make(`node-nonblocking-persist-${ordinal}`),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`message-nonblocking-persist-${ordinal}`),
              text,
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          });

        const turn1Events = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* startTurn(1, "start dev server");
        yield* Fiber.join(turn1Events);

        const turn2Events = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* startTurn(2, "read missing files and think");
        yield* Deferred.await(turn2Ready);
        yield* TestClock.adjust("9 minutes");
        assert.equal(cancelCalls, 0);
        yield* TestClock.adjust("1 minute");
        yield* Deferred.await(turn2Cancelled);
        const events = Array.from(yield* Fiber.join(turn2Events));
        const terminal = events.findLast((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type === "turn.terminal") {
          assert.equal(terminal.status, "completed");
          assert.isNull(terminal.failure);
        }
        assert.deepEqual({ promptCalls, cancelCalls }, { promptCalls: 3, cancelCalls: 1 });
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "AB#7422: delivers <t3_auto_mode> on turn 1, preserves native slash commands, updates mid-thread, and re-delivers after session restore",
    () =>
      Effect.gen(function* () {
        const fsService = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspace = yield* fsService.makeTempDirectoryScoped({
          prefix: "t3-antigravity-auto-brief-",
        });
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const instanceId = ProviderInstanceId.make("antigravity_auto_brief");
        const threadId = ThreadId.make("thread-antigravity-auto-brief");
        const capturedPrompts: Array<
          ReadonlyArray<{ readonly type: string; readonly text?: string }>
        > = [];
        const selfInvocation = yield* resolveSelfInvocation();
        const makeTestAdapter = () =>
          makeAntigravityAdapterV2({
            instanceId,
            selfInvocation,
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
                  prompt: (request) =>
                    Effect.sync(() => {
                      capturedPrompts.push(
                        request.prompt.map((block) =>
                          block.type === "text"
                            ? { type: block.type, text: block.text }
                            : { type: block.type },
                        ),
                      );
                      return {
                        stopReason: "end_turn" as const,
                        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                      };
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
        const modelSelection = {
          instanceId,
          model: "gemini-test-low",
          quotaAwareAuto: true,
        } as const;
        const now = yield* DateTime.now;
        const makeTurnInput = (
          ordinal: number,
          text: string,
          autoModeInstructions: string | undefined,
          providerThread: Effect.Success<
            ReturnType<ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"]>
          >,
        ) => ({
          appThread: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            id: threadId,
            projectId: ProjectId.make("project-antigravity-auto-brief"),
            title: "Antigravity Auto brief test",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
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
          runId: RunId.make(`run-auto-brief-${ordinal}`),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(`attempt-auto-brief-${ordinal}`),
          rootNodeId: NodeId.make(`node-auto-brief-${ordinal}`),
          providerThread,
          message: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            messageId: MessageId.make(`message-auto-brief-${ordinal}`),
            text,
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
          ...(autoModeInstructions === undefined ? {} : { autoModeInstructions }),
        });

        const runAndAwait = (
          session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
          turnInput: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        ) =>
          Effect.gen(function* () {
            const eventsFiber = yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* session.startTurn(turnInput);
            const events = Array.from(yield* Fiber.join(eventsFiber));
            const terminal = events.findLast((event) => event.type === "turn.terminal");
            assert.isDefined(terminal);
            if (terminal?.type === "turn.terminal") {
              assert.equal(terminal.status, "completed");
            }
          });

        const adapter1 = yield* makeTestAdapter();
        const session1 = yield* adapter1.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-auto-brief-1"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread1 = yield* session1.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        // Turn 1: delivers <t3_code_instructions> and <t3_auto_mode>.
        yield* runAndAwait(
          session1,
          makeTurnInput(
            1,
            "Implement the feature",
            "Auto: coordinate as Gemini 4 Neon v1.",
            providerThread1,
          ),
        );
        // Turn 2: native slash command stays verbatim without instruction tags.
        // Not /compact: a completed compaction resends every instruction block next turn.
        yield* runAndAwait(
          session1,
          makeTurnInput(2, "/review", "Auto: coordinate as Gemini 4 Neon v1.", providerThread1),
        );
        // Turn 3: mid-thread Auto brief update delivers only the updated <t3_auto_mode> block.
        yield* runAndAwait(
          session1,
          makeTurnInput(
            3,
            "Now get a peer review",
            "Auto: coordinate as Gemini 4 Neon v2.",
            providerThread1,
          ),
        );

        // Turn 4: after session restore (fresh adapter/session), re-delivers both instruction blocks.
        const adapter2 = yield* makeTestAdapter();
        const session2 = yield* adapter2.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-auto-brief-2"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread2 = yield* session2.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runAndAwait(
          session2,
          makeTurnInput(
            4,
            "Continue after restore",
            "Auto: coordinate as Gemini 4 Neon v2.",
            providerThread2,
          ),
        );

        assert.equal(capturedPrompts.length, 4);
        const turn1Text = capturedPrompts[0]?.[0]?.text ?? "";
        assert.include(turn1Text, "<t3_code_instructions>");
        assert.include(turn1Text, "<t3_auto_mode>");
        assert.include(turn1Text, "Auto: coordinate as Gemini 4 Neon v1.");
        assert.include(turn1Text, "Implement the feature");

        const turn2Text = capturedPrompts[1]?.[0]?.text ?? "";
        assert.equal(turn2Text, "/review");
        assert.notInclude(turn2Text, "<t3_auto_mode>");
        assert.notInclude(turn2Text, "<t3_code_instructions>");

        const turn3Text = capturedPrompts[2]?.[0]?.text ?? "";
        assert.notInclude(turn3Text, "<t3_code_instructions>");
        assert.include(turn3Text, "<t3_auto_mode>");
        assert.include(turn3Text, "Auto: coordinate as Gemini 4 Neon v2.");
        assert.include(turn3Text, "Now get a peer review");

        const turn4Text = capturedPrompts[3]?.[0]?.text ?? "";
        assert.include(turn4Text, "<t3_code_instructions>");
        assert.include(turn4Text, "<t3_auto_mode>");
        assert.include(turn4Text, "Auto: coordinate as Gemini 4 Neon v2.");
        assert.include(turn4Text, "Continue after restore");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});
