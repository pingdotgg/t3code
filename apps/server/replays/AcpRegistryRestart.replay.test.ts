import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ChatAttachmentId, type ChatAttachment, ProviderDriverKind } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  ACP_REGISTRY_DEFAULT_INSTANCE_ID,
  makeAcpRegistryAdapter,
} from "@t3tools/provider-acp-registry/testing";
import { defaultAcpInitializeResult, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { provideDeterministicTestRuntime } from "../testkit/DeterministicRuntime.ts";
import {
  ACP_REGISTRY_MODEL_SELECTION,
  materializeFixtureInput,
} from "../testkit/fixtures/shared.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import { enabledInstanceSettings, layerWithRegistry } from "../testkit/ProviderReplayHarness.ts";

const SESSION_ID = "acp-restart-session";
const SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "restart-agent" });
const IMAGE_BYTES = new Uint8Array([137, 80, 78, 71]);
const IMAGE: ChatAttachment = {
  type: "image",
  id: ChatAttachmentId.make("acp-restart-image"),
  name: "sketch.png",
  mimeType: "image/png",
  sizeBytes: IMAGE_BYTES.length,
};

type FakeRuntime = Effect.Success<ReturnType<typeof makeFakeAcpRuntime>>;
type PromptBlocks = ReturnType<FakeRuntime["controller"]["prompts"]>[number]["prompt"];

const layerRegistry = (fake: FakeRuntime) => {
  const layerHost = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));
  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      yield* fileSystem
        .writeFile(host.resolveAttachmentPath(IMAGE)!, IMAGE_BYTES)
        .pipe(Effect.orDie);
      return [
        yield* makeAcpRegistryAdapter({
          instanceId: ACP_REGISTRY_DEFAULT_INSTANCE_ID,
          settings: SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) => Effect.succeed(fake.attach(input)),
        }),
      ];
    }),
  ).pipe(
    Layer.provide(
      AcpRegistrySupport.layerFromHost.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("The restart test must not make HTTP requests")),
          ),
        ),
        Layer.provideMerge(layerHost),
        Layer.provideMerge(IdAllocator.layer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
};

const layerSqlite = (file: string) =>
  SqlitePersistence.layerFromPath(file).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** Cuts the second request off with a restart and returns the prompt the resumed agent gets. */
const promptAfterRestart = Effect.fn("promptAfterRestart")(function* (input: {
  readonly requests: readonly [string, string];
  readonly agentKeptCutPrompt: boolean;
}) {
  const scenario = "acp_registry_restart";
  const workspace = yield* checkpointWorkspace(scenario);
  const path = yield* Path.Path;
  const tempDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "t3-acp-registry-restart-",
  });
  const cutDatabase = path.join(tempDir, "cut.sqlite");
  const materialized = yield* materializeFixtureInput({
    scenario,
    fixtureInput: {
      steps: [
        { type: "message", text: input.requests[0] },
        { type: "message", text: input.requests[1], attachments: [IMAGE] },
        {
          type: "await_run_status",
          targetRunIndex: 2,
          status: "running",
          waitForTurnItemType: "command_execution",
        },
      ],
    },
    driver: ProviderDriverKind.make("acpRegistry"),
    modelSelection: ACP_REGISTRY_MODEL_SELECTION,
  });
  const threadId = materialized.projectionThreadIds[0]!;
  const firstIdle = materialized.steps.findIndex((step) => step.type === "await_thread_idle");
  const run = (name: string, steps: typeof materialized.steps) =>
    runOrchestratorV2Scenario({
      name: `${scenario}:${name}`,
      commands: steps.flatMap((step) => (step.type === "dispatch" ? [step.command] : [])),
      steps,
      projectionThreadIds: materialized.projectionThreadIds,
    });
  const replayScenario = { name: scenario, runtimePolicyOverride: { cwd: workspace } };

  const before = yield* makeFakeAcpRuntime({
    sessionId: SESSION_ID,
    onPrompt: (_payload, _options, controller) =>
      controller.prompts().length === 1
        ? controller.emitText("First done.").pipe(Effect.as({ stopReason: "end_turn" as const }))
        : controller
            .emitSessionUpdate({
              sessionUpdate: "tool_call",
              toolCallId: "cut-command",
              title: "ls",
              kind: "execute",
              status: "in_progress",
              rawInput: { command: "ls" },
            })
            .pipe(Effect.andThen(Effect.never)),
  });
  const databaseLayer = layerSqlite(path.join(tempDir, "state.sqlite"));
  yield* Effect.gen(function* () {
    yield* run("before", [
      ...materialized.steps.slice(0, firstIdle + 1),
      ...materialized.steps
        .slice(firstIdle + 1)
        .filter((step) => step.type !== "await_thread_idle"),
    ]);
    // The crash image: closing this runtime settles the turn in its own database only.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`VACUUM INTO ${cutDatabase}`;
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerWithRegistry(replayScenario, layerRegistry(before), { databaseLayer }),
        databaseLayer,
      ),
    ),
    Effect.scoped,
  );
  const [firstPrompt, cutPrompt] = before.controller.prompts();

  const continued = yield* Deferred.make<PromptBlocks>();
  const after = yield* makeFakeAcpRuntime({
    sessionId: SESSION_ID,
    onStart: Effect.fnUntraced(function* (controller) {
      const replayUser = (blocks: PromptBlocks) =>
        Effect.forEach(blocks, (content) =>
          controller.emitSessionUpdate({ sessionUpdate: "user_message_chunk", content }),
        );
      if (controller.attachedInput().resumeSessionId !== undefined) {
        yield* replayUser(firstPrompt!.prompt);
        yield* controller.emitSessionUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First done." },
        });
        if (input.agentKeptCutPrompt) yield* replayUser(cutPrompt!.prompt);
      }
      return {
        sessionId: SESSION_ID,
        initializeResult: defaultAcpInitializeResult(),
        sessionSetupResult: { sessionId: SESSION_ID },
        modelConfigId: undefined,
      };
    }),
    onPrompt: (payload, _options, controller) =>
      Deferred.succeed(continued, payload.prompt).pipe(
        Effect.andThen(controller.emitText("Continued.")),
        Effect.as({ stopReason: "end_turn" as const }),
      ),
  });
  return yield* Effect.gen(function* () {
    const prompt = yield* Deferred.await(continued);
    yield* run("after", [{ type: "await_thread_idle", threadId }]);
    assert.lengthOf(after.controller.prompts(), 1);
    return {
      text: prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
      images: prompt.filter((block) => block.type === "image").length,
    };
  }).pipe(
    Effect.provide(
      layerWithRegistry(replayScenario, layerRegistry(after), {
        databaseLayer: layerSqlite(cutDatabase),
        recoverOnStartup: true,
        continueThreadsAfterServerUpdate: true,
        settings: enabledInstanceSettings({
          driver: ProviderDriverKind.make("acpRegistry"),
          modelSelection: ACP_REGISTRY_MODEL_SELECTION,
        }),
      }),
    ),
    Effect.scoped,
  );
});

describe("ACP registry restart continuation", () => {
  const FIRST = "Remember the codeword PELICAN.";
  const CUT = "Draw what is in this sketch.";

  it.effect.each([
    { name: "only continues when", requests: [FIRST, CUT], kept: true },
    { name: "resends the request when", requests: [FIRST, CUT], kept: false },
    { name: "only continues a repeated request when", requests: [CUT, CUT], kept: true },
    { name: "resends a repeated request when", requests: [CUT, CUT], kept: false },
  ] as const)("$name session/load shows the cut prompt kept: $kept", ({ requests, kept }) =>
    Effect.gen(function* () {
      const prompt = yield* promptAfterRestart({ requests, agentKeptCutPrompt: kept });
      assert.include(prompt.text, "Continue where you left off.");
      assert.equal(prompt.text.includes(CUT), !kept);
      assert.equal(prompt.images, kept ? 0 : 1);
    }).pipe(
      Effect.scoped,
      provideDeterministicTestRuntime,
      Effect.provide(
        IdAllocator.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );
});
