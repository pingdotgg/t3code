import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { makeAcpContractDriver, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { ACP_REGISTRY_PROVIDER, makeAcpRegistryAdapter } from "./adapter.ts";

const FIXTURE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  enabled: true,
  agentId: "fixture-agent",
});

const stubHttpLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ version: "1.0.0", agents: [] })),
    ),
  ),
);

const acpRegistryLayer = AcpRegistrySupport.layerFromHost.pipe(Layer.provide(stubHttpLayer));

AdapterContract.suite("AcpRegistryAdapter", {
  ...makeAcpContractDriver({
    driver: ACP_REGISTRY_PROVIDER,
    defaultModel: "default",
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        return yield* makeAcpRegistryAdapter({
          instanceId: ProviderInstanceId.make("acp-registry-contract"),
          settings: FIXTURE_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime: (input) => Effect.succeed(attach(input)),
        });
      }),
  }),
  layer: acpRegistryLayer,
});

it.effect("reports a turn a restart cut off before the agent kept its prompt as not kept", () =>
  Effect.gen(function* () {
    const fake = yield* makeFakeAcpRuntime({
      // Like Command Code: the in-flight prompt is not in the session history its load replays.
      onPrompt: (payload, _options, controller) =>
        payload.prompt.some((block) => block.type === "text" && block.text.includes("NEW REQUEST"))
          ? Effect.never
          : controller.emitText("FIRST-OK").pipe(Effect.as({ stopReason: "end_turn" as const })),
    });
    const selfInvocation = yield* resolveSelfInvocation();
    const adapter = yield* makeAcpRegistryAdapter({
      instanceId: ProviderInstanceId.make("acp-registry-restart"),
      settings: FIXTURE_SETTINGS,
      environment: {},
      selfInvocation,
      makeRuntime: (input) => Effect.succeed(fake.attach(input)),
    });
    const harness = yield* AdapterHarness.open(adapter, { model: "default" });
    const thread = yield* harness.ensureThread();
    yield* thread.turn("Remember the codeword PELICAN.");
    const cut = yield* thread.startTurn("NEW REQUEST: create pelican.txt.");
    const started = yield* cut.awaitStarted();
    const nativeTurnId = started.nativeTurnRef?.nativeId;
    assert.isDefined(nativeTurnId);

    // Without this answer a restart continuation assumes the agent kept the request and sends
    // only its generic continue prompt, so the user's request is never delivered.
    assert.isDefined(
      harness.session.nativeTurnKept,
      "acpRegistry sessions must say whether a cut turn's prompt reached the agent",
    );
    const kept = yield* harness.session.nativeTurnKept!({
      providerThread: thread.currentProviderThread(),
      nativeTurnId: nativeTurnId!,
    });
    assert.isFalse(kept);
  }).pipe(
    Effect.scoped,
    Effect.provide(acpRegistryLayer.pipe(Layer.provideMerge(AdapterHarness.testLayer()))),
  ),
);

it.effect(
  "keeps a Stop the agent answered, and drops an unknown turn only when a restart cut it",
  () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const selfInvocation = yield* resolveSelfInvocation();
      const openAdapter = Effect.fn("openAdapter")(function* (
        options: Parameters<typeof makeFakeAcpRuntime>[0],
      ) {
        const fake = yield* makeFakeAcpRuntime(options);
        const adapter = yield* makeAcpRegistryAdapter({
          instanceId: ProviderInstanceId.make("acp-registry-stop"),
          settings: FIXTURE_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime: (input) => Effect.succeed(fake.attach(input)),
        });
        return yield* AdapterHarness.open(adapter, { model: "default" });
      });
      const harness = yield* openAdapter({
        onPrompt: (payload, _options, controller) =>
          payload.prompt.some((block) => block.type === "text" && block.text.includes("STOP ME"))
            ? controller
                .emitText("Working...")
                .pipe(
                  Effect.andThen(Deferred.await(cancelled)),
                  Effect.as({ stopReason: "cancelled" as const }),
                )
            : controller.emitText("OK").pipe(Effect.as({ stopReason: "end_turn" as const })),
        onCancel: () => Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
      });
      const thread = yield* harness.ensureThread();
      yield* thread.turn("First request.");
      const stopped = yield* thread.startTurn("STOP ME: a request the agent saves.");
      const nativeTurnId = (yield* stopped.awaitStarted()).nativeTurnRef?.nativeId;
      assert.isDefined(nativeTurnId);
      yield* stopped.interrupt();
      yield* stopped.awaitTerminal();
      const providerThread = thread.currentProviderThread();
      assert.isTrue(
        yield* harness.session.nativeTurnKept!({ providerThread, nativeTurnId: nativeTurnId! }),
      );

      // A reopened session never saw the turn: an ordinary send keeps it, a restart continuation does not.
      const reopened = yield* openAdapter({});
      const keptAfterReopen = (cutByRestart?: { readonly userTexts: ReadonlyArray<string> }) =>
        reopened.session.nativeTurnKept!({
          providerThread,
          nativeTurnId: nativeTurnId!,
          ...(cutByRestart === undefined ? {} : { cutByRestart }),
        });
      assert.isTrue(yield* keptAfterReopen());
      assert.isFalse(
        yield* keptAfterReopen({ userTexts: ["STOP ME: a request the agent saves."] }),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(acpRegistryLayer.pipe(Layer.provideMerge(AdapterHarness.testLayer()))),
    ),
);
