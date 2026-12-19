import {
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
} from "@t3tools/provider-acp/server/adapter";
import { AcpScript, makeAcpContractDriver } from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { makeAntigravityAdapter } from "./AntigravityAdapter.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import {
  claudeRunnerError,
  makeFakeClaudeQueryRunner,
  type FakeClaudeQueryOptions,
} from "./ClaudeQueryFake.ts";
import { CODEX_DEFAULT_INSTANCE_ID, CODEX_DRIVER_KIND } from "./CodexAdapterSupport.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import {
  codexTransportError,
  makeFakeCodexClient,
  type FakeCodexClientOptions,
} from "./CodexFakeClient.ts";

const GENERIC_ACP_DRIVER = ProviderDriverKind.make("acpRegistry");

AdapterContract.suite(
  "Generic ACP adapter",
  makeAcpContractDriver({
    driver: GENERIC_ACP_DRIVER,
    defaultModel: "acp-test-model",
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        const flavor: AcpAdapterFlavor = {
          driver: GENERIC_ACP_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: (input) => Effect.succeed(attach(input)),
        };
        return yield* makeAcpAdapter({
          instanceId: ProviderInstanceId.make("acp-contract"),
          flavor,
          selfInvocation,
        });
      }),
  }),
);

AdapterContract.suite(
  "AntigravityAdapter",
  makeAcpContractDriver({
    driver: ProviderDriverKind.make("antigravity"),
    defaultModel: "gemini-3.1-pro",
    runtimeDefaults: {
      configOptions: [
        AcpScript.selectOption("model", "model", "gemini-3.1-pro", ["gemini-3.1-pro"]),
      ],
    },
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        return yield* makeAntigravityAdapter({
          instanceId: ProviderInstanceId.make("antigravity-contract"),
          selfInvocation,
          makeRuntime: (input) => Effect.succeed(attach(input)),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed("gemini-3.1-pro"),
        });
      }),
  }),
);

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});

const makeTestClaudeAdapter = (queryOptions: FakeClaudeQueryOptions = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-claude-contract-att-",
    });
    const stateDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-claude-contract-state-",
    });
    const fake = yield* makeFakeClaudeQueryRunner(queryOptions);
    const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
      instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CLAUDE_SETTINGS,
      environment: {},
      attachmentsDir,
      stateDir,
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner: fake.runner,
    });
    return { adapter, controller: fake.controller };
  });

AdapterContract.suite("ClaudeAdapter", {
  driver: CLAUDE_DRIVER,
  defaultModel: "claude-sonnet-4-6",
  idle: () => makeTestClaudeAdapter(),
  basicTurn: () => makeTestClaudeAdapter(),
  multiTurn: () => makeTestClaudeAdapter(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestClaudeAdapter({
        onOffer: (_message, controller) =>
          controller
            .emitAssistantText("Working...")
            .pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.asVoid),
        onInterrupt: (controller) =>
          controller.emitResult({ subtype: "error_during_execution", isError: false, result: "" }),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let behavior: string | undefined;
      const { adapter } = yield* makeTestClaudeAdapter({
        onOffer: (_message, controller) =>
          controller.schedule(
            Effect.gen(function* () {
              const reply = yield* controller.requestToolPermission({
                toolName: "Bash",
                toolInput: { command: "echo hi" },
              });
              behavior = reply?.behavior;
              yield* controller.emitAssistantText("Ran command");
              yield* controller.emitResult({ result: "Ran command" });
            }),
          ),
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (behavior !== "allow") {
              throw new Error(`expected Claude canUseTool allow, got ${String(behavior)}`);
            }
          }),
      };
    }),
  turnFailure: () =>
    makeTestClaudeAdapter({
      onOffer: (_message, controller) =>
        controller.emitResult({
          subtype: "error_during_execution",
          isError: true,
          errors: ["Model call failed"],
        }),
    }),
  usageLimitFailure: () =>
    makeTestClaudeAdapter({
      onOffer: (_message, controller) =>
        controller.emitResult({
          subtype: "success",
          isError: true,
          apiErrorStatus: 429,
          terminalReason: "api_error",
          result: "API Error: 429 rate limit exceeded",
        }),
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, controller } = yield* makeTestClaudeAdapter({
        onOffer: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: controller.failStream(claudeRunnerError("stream", "Claude CLI crashed")),
      };
    }),
  hungOpen: {
    unsupported: "Claude opens its SDK query lazily on startTurn rather than during openSession",
  },
});

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

const codexExtraLayer = Layer.mergeAll(
  PortScanner.layerTest,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-contract-" }),
);

const makeTestCodexAdapter = (clientOptions: FakeCodexClientOptions = {}) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeCodexClient(clientOptions);
    const adapter = yield* CodexAdapter.createCodexAdapter({
      instanceId: CODEX_DEFAULT_INSTANCE_ID,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: DEFAULT_CODEX_SETTINGS,
    }).pipe(Effect.provide(Layer.merge(fake.factoryLayer, ServerSettings.layerTest())));
    return { adapter, controller: fake.controller };
  });

AdapterContract.suite("CodexAdapter", {
  driver: CODEX_DRIVER_KIND,
  defaultModel: "gpt-5.4",
  layer: codexExtraLayer,
  idle: () => makeTestCodexAdapter(),
  basicTurn: () => makeTestCodexAdapter(),
  multiTurn: () => makeTestCodexAdapter(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestCodexAdapter({
        onTurnStart: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
        onTurnInterrupt: ({ threadId, turnId, controller }) =>
          controller.completeTurn({ threadId, turnId, status: "interrupted" }),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let approvalReply: unknown;
      const { adapter } = yield* makeTestCodexAdapter({
        onTurnStart: ({ threadId, turnId, controller }) =>
          Effect.gen(function* () {
            approvalReply = yield* controller.sendServerRequest(
              "item/commandExecution/requestApproval",
              {
                threadId,
                turnId,
                itemId: "cmd-item-1",
                command: "echo hello",
                cwd: process.cwd(),
              },
            );
            yield* controller.emitTextTurn({ threadId, turnId, text: "Command approved" });
          }),
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            const decision = (approvalReply as { readonly decision?: unknown } | undefined)
              ?.decision;
            if (decision !== "accept") {
              throw new Error(`expected Codex accept approval reply, got ${String(decision)}`);
            }
          }),
      };
    }),
  turnFailure: () =>
    makeTestCodexAdapter({
      onTurnStart: ({ threadId, turnId, controller }) =>
        controller.completeTurn({
          threadId,
          turnId,
          status: "failed",
          error: { message: "Upstream model failure", codexErrorInfo: "other" },
        }),
    }),
  usageLimitFailure: () =>
    makeTestCodexAdapter({
      onTurnStart: ({ threadId, turnId, controller }) =>
        controller.completeTurn({
          threadId,
          turnId,
          status: "failed",
          error: { message: "Usage limit exceeded", codexErrorInfo: "usageLimitExceeded" },
        }),
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, controller } = yield* makeTestCodexAdapter({
        onTurnStart: () => Deferred.succeed(started, undefined).pipe(Effect.asVoid),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: controller.crash(codexTransportError("codex app-server exited")),
      };
    }),
  hungOpen: () =>
    Effect.gen(function* () {
      const hanging = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestCodexAdapter({
        onRequest: (method, _params, _controller, fallback) =>
          method === "initialize"
            ? Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never))
            : fallback(),
      });
      return {
        adapter,
        phase: "ensureThread" as const,
        awaitHanging: Deferred.await(hanging),
        timeoutAdvance: "31 seconds",
      };
    }),
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let active: { readonly threadId: string; readonly turnId: string } | undefined;
      const { adapter, controller } = yield* makeTestCodexAdapter({
        onTurnStart: ({ threadId, turnId }) => {
          active = { threadId, turnId };
          return Deferred.succeed(started, undefined).pipe(Effect.asVoid);
        },
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        afterSteer: Effect.suspend(() => {
          if (active === undefined) return Effect.void;
          const steerReq = controller.requests().find((req) => req.method === "turn/steer");
          const params = steerReq?.params as
            | {
                readonly threadId?: unknown;
                readonly expectedTurnId?: unknown;
                readonly input?: ReadonlyArray<{
                  readonly type?: unknown;
                  readonly text?: unknown;
                }>;
              }
            | undefined;
          const steerText = (params?.input ?? [])
            .filter((part) => part.type === "text" && typeof part.text === "string")
            .map((part) => part.text as string)
            .join("\n");
          if (
            params?.threadId !== active.threadId ||
            params?.expectedTurnId !== active.turnId ||
            !steerText.includes("Follow-up steer")
          ) {
            return Effect.die(
              `expected turn/steer for ${active.threadId}/${active.turnId} containing "Follow-up steer", got ${JSON.stringify(params)}`,
            );
          }
          return controller.emitTextTurn({
            threadId: active.threadId,
            turnId: active.turnId,
            text: "Steered reply",
          });
        }).pipe(Effect.orDie),
      };
    }),
});
