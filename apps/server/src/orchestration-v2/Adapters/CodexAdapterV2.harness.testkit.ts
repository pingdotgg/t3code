import * as Effect from "effect/Effect";
import * as CodexAdapter from "./CodexAdapterV2.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../../serverSettings.ts";
import { type FakeCodexClientOptions, makeFakeCodexClient } from "./CodexFakeClient.testkit.ts";
import {
  CodexSettings,
  ThreadId,
  ProviderSessionId,
  type ModelSelection,
} from "@t3tools/contracts";

export const layerAdapterTest = Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest());

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

export const CODEX_TEST_MODEL_SELECTION = {
  instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
} satisfies ModelSelection;

export const CODEX_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

export const openCodexHarness = Effect.fn("CodexAdapter.test.openCodexHarness")(
  function* (options: {
    readonly scenario: string;
    readonly client?: FakeCodexClientOptions;
    readonly models?: CodexAdapter.CodexAdapterV2Options["models"];
    readonly attachmentsDir?: string;
    readonly promptSuggestions?: Effect.Effect<boolean>;
  }) {
    const { scenario } = options;
    const baseServerConfig = yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
      Effect.orDie,
    );
    const fake = yield* makeFakeCodexClient(options.client);
    const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
      [];
    const adapter = yield* CodexAdapter.makeCodexAdapterV2({
      instanceId: CodexAdapter.CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_CODEX_SETTINGS,
      environment: {},
      clientFactory: {
        open: () => Effect.succeed(fake.client),
      },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig:
        options.attachmentsDir === undefined
          ? baseServerConfig
          : { ...baseServerConfig, attachmentsDir: options.attachmentsDir },
      ...(options.models === undefined ? {} : { models: options.models }),
      continuationRequests: {
        offer: (request) =>
          Effect.sync(() => {
            continuationRequests.push(request);
          }),
      },
    });
    const harness = yield* AdapterHarness.open(adapter, {
      threadId: ThreadId.make(`thread-${scenario}`),
      providerSessionId: ProviderSessionId.make(`provider-session-${scenario}`),
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
      promptSuggestions: options.promptSuggestions ?? Effect.succeed(false),
    });
    const thread = yield* harness.ensureThread({
      threadId: harness.defaultThreadId,
      modelSelection: CODEX_TEST_MODEL_SELECTION,
      runtimePolicy: CODEX_TEST_RUNTIME_POLICY,
    });
    const hasPendingBackgroundWork =
      harness.session.hasPendingBackgroundWork ?? Effect.succeed(false);
    return {
      harness,
      thread,
      controller: fake.controller,
      continuationRequests,
      hasPendingBackgroundWork,
    };
  },
);

export const childThreadId = "native-child-thread";

export const deriveCodexTurnId = (nativeTurnId: string) =>
  Effect.map(IdAllocator.IdAllocatorV2, (allocator) =>
    allocator.derive.providerTurn({ driver: CodexAdapter.CODEX_DRIVER_KIND, nativeTurnId }),
  );
